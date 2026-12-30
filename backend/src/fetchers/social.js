// PG Social: organic Facebook Page, Instagram and YouTube numbers for the social dashboard. Read-only.
//
// Meta token: META_SOCIAL_TOKEN when set, else the ads token (META_ACCESS_TOKEN). It needs
// pages_show_list, pages_read_engagement, read_insights, instagram_basic and
// instagram_manage_insights, and the brand's Page (with its Instagram account) assigned to the
// system user in Business Settings. Page insights are asked with the Page's own token, which the
// system user token hands out. YouTube uses YOUTUBE_API_KEY (public channel and video stats).
// No token or key ever leaves this server or reaches a log: Graph and YouTube URLs carry them, so
// URLs are never logged, and errors are reduced to Meta's or Google's own message.
//
// Days: Meta reports Page and Instagram insights by its own day (Pacific time); a row's date is
// the day Meta gives it. YouTube has no per-day public numbers, so each sync stores a snapshot
// (subscribers, total views) under today's date and the dashboard reads days from the differences.
//
// Stored per client in the packed 'social' collection: { clientId, name, updatedAt, fb, ig, yt }.

import { config } from '../config.js';
import { addDays, todayStr, nowIso, log } from '../util.js';
import { ytAnalytics } from '../ytConnect.js';

const BASE = () => `https://graph.facebook.com/${config.meta.apiVersion}`;
export const socialToken = () => config.meta.socialToken || config.meta.token;

export const DAILY_DAYS = 400;   // per-day account numbers kept (a year and a month, for month on month)
export const POST_DAYS = 200;    // posts, reels and videos kept, with their numbers
const RESTATE_DAYS = 7;          // days re-pulled on every sync (Meta keeps adjusting recent days)
const REFRESH_POST_DAYS = 35;    // posts whose numbers are re-pulled on every sync

// ---------- Graph helpers ----------
// One Graph GET. Never throws: a failure comes back as { error: 'code: message' }.
async function gget(path, params = {}, tok = socialToken()) {
  const q = new URLSearchParams({ ...params, access_token: tok });
  return gurl(`${BASE()}/${path}?${q}`);
}
async function gurl(url) {
  let r, body;
  try { r = await fetch(url); body = await r.json().catch(() => ({})); }
  catch (e) { return { error: `network: ${String(e.message || e).slice(0, 120)}` }; }
  if (!r.ok || body.error) {
    const e = body.error || {};
    return { error: `${e.code || r.status}${e.error_subcode ? '/' + e.error_subcode : ''}: ${String(e.message || 'failed').slice(0, 200)}` };
  }
  return body;
}
// A list edge, following Meta's paging (the next links carry the token, so they stay in here).
// stop(item) ends the walk early, for edges that list newest first.
async function gall(path, params = {}, tok = socialToken(), maxPages = 6, stop = null) {
  const first = await gget(path, { limit: '100', ...params }, tok);
  if (first.error) return first;
  const data = [...(first.data || [])];
  let next = first.paging?.next, n = 1;
  while (next && n < maxPages && !(stop && data.length && stop(data[data.length - 1]))) {
    const b = await gurl(next); if (b.error) break;
    data.push(...(b.data || [])); next = b.paging?.next; n++;
  }
  return { data };
}
// Up to 50 GETs per request (Graph batch). Answers line up with the asks; a failed one is { error }.
async function gbatch(rel, tok) {
  const out = [];
  for (let i = 0; i < rel.length; i += 50) {
    const chunk = rel.slice(i, i + 50);
    const body = new URLSearchParams({ access_token: tok, include_headers: 'false', batch: JSON.stringify(chunk.map((u) => ({ method: 'GET', relative_url: u }))) });
    let arr = null, fail = 'batch failed';
    try { const r = await fetch(`${BASE()}/`, { method: 'POST', body }); arr = await r.json(); if (arr && arr.error) { fail = `${arr.error.code}: ${String(arr.error.message || '').slice(0, 160)}`; arr = null; } }
    catch (e) { fail = `network: ${String(e.message || e).slice(0, 120)}`; }
    if (!Array.isArray(arr)) { for (let k = 0; k < chunk.length; k++) out.push({ error: fail }); continue; }
    for (const x of arr) {
      let b = {}; try { b = JSON.parse((x && x.body) || '{}'); } catch { b = {}; }
      out.push(x && x.code === 200 && !b.error ? b : { error: `${b.error?.code || x?.code || '?'}: ${String(b.error?.message || 'failed').slice(0, 160)}` });
    }
  }
  return out;
}

// Meta's day for a value: insights stamp a day with the moment it ends (midnight Pacific).
const dayOf = (endTime) => { const t = Date.parse(endTime); return Number.isFinite(t) ? new Date(t - 86400000).toISOString().slice(0, 10) : ''; };
// Midnight Pacific at the start of day d, as unix seconds (07:00 or 08:00 UTC with daylight saving).
const PT_HOUR = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23' });
export function ptStart(d) {
  for (const h of ['08', '07']) { const t = Date.parse(`${d}T${h}:00:00Z`); if (Number(PT_HOUR.format(t)) === 0) return Math.floor(t / 1000); }
  return Math.floor(Date.parse(`${d}T08:00:00Z`) / 1000);
}
// Last second of Pacific day d. Meta counts the whole next day too when 'until' is the next midnight,
// so a one-day question must stop a second short of it.
export const ptEnd = (d) => ptStart(addDays(d, 1)) - 1;
const ptToday = () => new Date(Date.now() - 8 * 3600000).toISOString().slice(0, 10);
const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const n0 = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
const errText = (e) => String((e && e.message) || e).slice(0, 220);

// ---------- Facebook Page ----------
const FB_DAY = {
  page_follows: 'followers', page_daily_follows_unique: 'follows', page_daily_unfollows_unique: 'unfollows',
  page_media_view: 'views', page_total_media_view_unique: 'viewers', page_post_engagements: 'engagements',
  page_video_views: 'videoViews', page_views_total: 'visits',
};
const FB_POST = { post_media_view: 'views', post_total_media_view_unique: 'viewers', post_clicks: 'clicks', post_video_views: 'videoViews' };

async function pageToken(pageId) {
  const r = await gget(pageId, { fields: 'access_token' });
  if (r.error || !r.access_token) throw new Error(`no access to the Facebook Page (${r.error || 'no page token'}). Assign the Page to the system user.`);
  return r.access_token;
}

async function fbDaily(pageId, ptok, since, until) {
  const rows = {};
  for (let a = since; a <= until; a = addDays(a, 89)) {
    let b = addDays(a, 90); if (b > addDays(until, 1)) b = addDays(until, 1);
    const r = await gget(`${pageId}/insights`, { metric: Object.keys(FB_DAY).join(','), period: 'day', since: a, until: b }, ptok);
    if (r.error) throw new Error(`Facebook insights: ${r.error}`);
    for (const m of r.data || []) {
      const key = FB_DAY[m.name]; if (!key) continue;
      for (const v of m.values || []) { const d = dayOf(v.end_time); if (d && d >= since) (rows[d] = rows[d] || {})[key] = n0(v.value); }
    }
    // The same numbers split into organic and ads, as Business Suite shows them. Meta gives the
    // split per day only (not for a range), and not for every metric, so each is tried on its own.
    for (const [metric, key] of [['page_media_view', 'views'], ['page_post_engagements', 'engagements'], ['page_video_views', 'videoViews']]) {
      const x = await gget(`${pageId}/insights`, { metric, period: 'day', since: a, until: b, breakdown: 'is_from_ads' }, ptok);
      if (x.error) continue;
      for (const v of x.data?.[0]?.values || []) {
        const d = dayOf(v.end_time); if (!d || d < since || v.is_from_ads === undefined) continue;
        (rows[d] = rows[d] || {})[key + (String(v.is_from_ads) === '1' ? 'Ads' : 'Organic')] = n0(v.value);
      }
    }
  }
  return rows;
}

function fbType(p) {
  const st = String(p.status_type || ''), link = String(p.permalink_url || '');
  if (/\/reel\//.test(link)) return 'Reel';
  if (st === 'added_video' || /\/videos\//.test(link)) return 'Video';
  if (st === 'added_photos') return 'Photo';
  if (st === 'shared_story') return 'Link';
  return 'Post';
}

async function fbPosts(pageId, ptok, sinceDay) {
  const fields = 'id,created_time,message,permalink_url,full_picture,status_type,shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)';
  const lim = Date.parse(`${sinceDay}T00:00:00Z`);
  const list = await gall(`${pageId}/posts`, { fields, since: String(Math.floor(lim / 1000)) }, ptok, 30, (x) => Date.parse(x.created_time) < lim);
  if (list.error) throw new Error(`Facebook posts: ${list.error}`);
  const posts = list.data.filter((p) => Date.parse(p.created_time) >= lim);
  const ins = await gbatch(posts.map((p) => `${p.id}/insights?metric=${Object.keys(FB_POST).join(',')}`), ptok);
  const split = await gbatch(posts.map((p) => `${p.id}/insights?metric=post_media_view&breakdown=is_from_ads`), ptok);
  const reelId = (p) => (/\/reel\/(\d+)/.exec(p.permalink_url || '') || [])[1];
  const reels = posts.map(reelId);
  const watch = await gbatch(reels.filter(Boolean).map((id) => `${id}/video_insights?metric=post_video_avg_time_watched,fb_reels_total_plays`), ptok);
  const watchBy = {}; reels.filter(Boolean).forEach((id, k) => { watchBy[id] = watch[k]; });
  return posts.map((p, i) => {
    const row = { id: p.id, at: p.created_time, type: fbType(p), text: clip(p.message, 180), link: p.permalink_url || '', img: p.full_picture || '',
      reactions: n0(p.reactions?.summary?.total_count), comments: n0(p.comments?.summary?.total_count), shares: n0(p.shares?.count) };
    const b = ins[i] || {};
    if (b.error) row.noInsights = true;
    for (const m of b.data || []) { const k = FB_POST[m.name]; if (k) row[k] = n0(m.values?.[0]?.value); }
    for (const v of split[i]?.data?.[0]?.values || []) { if (v.is_from_ads !== undefined) row[String(v.is_from_ads) === '1' ? 'viewsAds' : 'viewsOrganic'] = n0(v.value); }
    const w = reels[i] && watchBy[reels[i]];
    if (w && !w.error) for (const m of w.data || []) { if (m.name === 'post_video_avg_time_watched') row.avgWatchMs = n0(m.values?.[0]?.value); if (m.name === 'fb_reels_total_plays') row.plays = n0(m.values?.[0]?.value); }
    row.interactions = row.reactions + row.comments + row.shares;
    return row;
  });
}

async function syncFb(pageId, prev, full) {
  const ptok = await pageToken(pageId);
  const info = await gget(pageId, { fields: 'name,link,username,followers_count,fan_count,picture.type(large){url}' }, ptok);
  if (info.error) throw new Error(`Facebook Page: ${info.error}`);
  const today = ptToday();
  const hasHistory = prev && prev.daily && Object.keys(prev.daily).length > 30;
  const since = full || !hasHistory ? addDays(today, -DAILY_DAYS) : addDays(today, -RESTATE_DAYS);
  const daily = { ...(full ? {} : (prev?.daily || {})), ...(await fbDaily(pageId, ptok, since, today)) };
  const postSince = full || !prev?.posts?.length ? addDays(today, -POST_DAYS) : addDays(today, -REFRESH_POST_DAYS);
  const fresh = await fbPosts(pageId, ptok, postSince);
  const keepFrom = Date.parse(`${addDays(today, -POST_DAYS)}T00:00:00Z`);
  const byId = new Map((full ? [] : prev?.posts || []).filter((p) => Date.parse(p.at) >= keepFrom).map((p) => [p.id, p]));
  for (const p of fresh) byId.set(p.id, p);
  const cut = addDays(today, -DAILY_DAYS);
  for (const d of Object.keys(daily)) if (d < cut) delete daily[d];
  return {
    id: pageId, name: info.name || '', link: info.link || (info.username ? `https://www.facebook.com/${info.username}` : `https://www.facebook.com/${pageId}`),
    picture: info.picture?.data?.url || '', followers: n0(info.followers_count) || n0(info.fan_count),
    daily, posts: [...byId.values()].sort((a, b) => (a.at < b.at ? 1 : -1)), updatedAt: nowIso(),
  };
}

// ---------- Instagram ----------
// Meta changes which insights metrics exist (impressions and plays went, views came), and one
// unknown metric fails a whole call. So the lists below are candidates: the first sync tries them
// together, and on an error tries each one and keeps the ones Meta answers, per kind of item.
const IG_TOTALS = ['reach', 'views', 'accounts_engaged', 'total_interactions', 'likes', 'comments', 'shares', 'saves', 'replies', 'profile_links_taps', 'website_clicks', 'profile_views'];
const IG_MEDIA = {
  REELS: ['reach', 'views', 'likes', 'comments', 'shares', 'saved', 'total_interactions', 'ig_reels_avg_watch_time', 'ig_reels_video_view_total_time'],
  FEED: ['reach', 'views', 'likes', 'comments', 'shares', 'saved', 'total_interactions', 'profile_visits', 'follows'],
  STORY: ['reach', 'views', 'replies', 'shares', 'total_interactions', 'navigation'],
};
const IG_KEY = { saved: 'saves', ig_reels_avg_watch_time: 'avgWatchMs', ig_reels_video_view_total_time: 'watchMs', profile_visits: 'profileVisits', total_interactions: 'interactions', accounts_engaged: 'engaged', website_clicks: 'websiteClicks', profile_views: 'profileViews', profile_links_taps: 'linkTaps' };
const igOk = new Map();   // kind -> metric names Meta answered, for this process

async function workingMetrics(kind, candidates, ask) {
  if (igOk.has(kind)) return igOk.get(kind);
  const all = await ask(candidates);
  if (!all.error) { igOk.set(kind, candidates); return candidates; }
  const ok = [];
  for (const m of candidates) { const r = await ask([m]); if (!r.error) ok.push(m); }
  if (ok.length) igOk.set(kind, ok);
  return ok;
}
const tv = (b) => { const out = {}; for (const m of b.data || []) out[m.name] = m.total_value ? m.total_value : null; return out; };

async function igDaily(igId, tok, since, until) {
  const rows = {};
  const ask = (ms, d = until) => gget(`${igId}/insights`, { metric: ms.join(','), period: 'day', metric_type: 'total_value', since: String(ptStart(d)), until: String(ptEnd(d)) }, tok);
  const metrics = await workingMetrics('account', IG_TOTALS, (ms) => ask(ms, addDays(until, -1)));
  if (!metrics.length) throw new Error('Instagram insights: Meta answered none of the account metrics (check instagram_manage_insights on the token)');
  const days = []; for (let d = since; d <= until; d = addDays(d, 1)) days.push(d);
  const q = (d, extra) => `${igId}/insights?${new URLSearchParams({ period: 'day', metric_type: 'total_value', since: String(ptStart(d)), until: String(ptEnd(d)), ...extra })}`;
  const [tot, fol] = await Promise.all([
    gbatch(days.map((d) => q(d, { metric: metrics.join(',') })), tok),
    gbatch(days.map((d) => q(d, { metric: 'follows_and_unfollows', breakdown: 'follow_type' })), tok),
  ]);
  days.forEach((d, i) => {
    const t = tot[i]; if (!t || t.error) return;
    const row = (rows[d] = rows[d] || {});
    for (const [name, v] of Object.entries(tv(t))) row[IG_KEY[name] || name] = n0(v?.value);
    const f = fol[i];
    if (f && !f.error) {
      const br = (f.data?.[0]?.total_value?.breakdowns?.[0]?.results) || [];
      for (const x of br) { const k = x.dimension_values?.[0]; if (k === 'FOLLOWER') row.follows = n0(x.value); else if (k === 'NON_FOLLOWER') row.unfollows = n0(x.value); }
    }
  });
  // Views and interactions split by where they happened. Meta counts ads as one more place ("AD"),
  // so organic is the total less that part, the same split Business Suite shows as from ads.
  const split = await Promise.all(['views', 'total_interactions'].map((m) => gbatch(days.map((d) => q(d, { metric: m, breakdown: 'media_product_type' })), tok)));
  days.forEach((d, i) => {
    ['views', 'interactions'].forEach((key, k) => {
      const x = split[k][i]; const t = x && !x.error ? x.data?.[0]?.total_value : null; if (!t) return;
      const ad = (t.breakdowns?.[0]?.results || []).filter((r) => r.dimension_values?.[0] === 'AD').reduce((s2, r) => s2 + n0(r.value), 0);
      const row = (rows[d] = rows[d] || {});
      row[key + 'Ads'] = ad; row[key + 'Organic'] = Math.max(0, n0(t.value) - ad);
    });
  });
  // New followers per day, as Meta's own chart shows them (last 30 days only).
  // Meta keeps it for the last 30 days, today excluded.
  const fc = await gget(`${igId}/insights`, { metric: 'follower_count', period: 'day', since: String(ptStart(addDays(until, -29))), until: String(ptStart(until)) }, tok);
  for (const v of fc.data?.[0]?.values || []) { const d = dayOf(v.end_time); if (d && d >= since) (rows[d] = rows[d] || {}).newFollowers = n0(v.value); }
  return rows;
}

function igKind(m) { return m.media_product_type === 'REELS' ? 'REELS' : m.media_product_type === 'STORY' ? 'STORY' : 'FEED'; }
function igType(m) {
  if (m.media_product_type === 'REELS') return 'Reel';
  if (m.media_product_type === 'STORY') return 'Story';
  return m.media_type === 'CAROUSEL_ALBUM' ? 'Carousel' : m.media_type === 'VIDEO' ? 'Video' : 'Image';
}

async function igMedia(igId, tok, sinceDay) {
  const fields = 'id,caption,media_type,media_product_type,timestamp,permalink,thumbnail_url,media_url,like_count,comments_count';
  const lim = Date.parse(`${sinceDay}T00:00:00Z`);
  const list = await gall(`${igId}/media`, { fields }, tok, 30, (x) => Date.parse(x.timestamp) < lim);
  if (list.error) throw new Error(`Instagram posts: ${list.error}`);
  const stories = await gget(`${igId}/stories`, { fields });
  const items = [...list.data.filter((m) => Date.parse(m.timestamp) >= lim), ...((!stories.error && stories.data) || [])];
  const lists = {};
  for (const kind of Object.keys(IG_MEDIA)) {
    const first = items.find((m) => igKind(m) === kind);
    if (first) lists[kind] = await workingMetrics(`media:${kind}`, IG_MEDIA[kind], (ms) => gget(`${first.id}/insights`, { metric: ms.join(',') }, tok));
  }
  const metricsFor = (m) => (lists[igKind(m)] && lists[igKind(m)].length ? lists[igKind(m)] : IG_MEDIA[igKind(m)]).join(',');
  const ins = await gbatch(items.map((m) => `${m.id}/insights?metric=${metricsFor(m)}`), tok);
  return items.map((m, i) => {
    const row = { id: m.id, at: m.timestamp, type: igType(m), text: clip(m.caption, 180), link: m.permalink || '',
      img: m.thumbnail_url || (m.media_type === 'VIDEO' ? '' : m.media_url) || '', likes: n0(m.like_count), comments: n0(m.comments_count) };
    const b = ins[i] || {};
    if (b.error) row.noInsights = true;
    for (const x of b.data || []) {
      const k = IG_KEY[x.name] || x.name;
      const v = x.values?.[0]?.value ?? x.total_value?.value;
      row[k] = n0(v);
    }
    return row;
  });
}

async function igAudience(igId, tok) {
  const out = { at: nowIso() };
  for (const bd of ['age', 'gender', 'city', 'country']) {
    let r = await gget(`${igId}/insights`, { metric: 'follower_demographics', period: 'lifetime', metric_type: 'total_value', breakdown: bd }, tok);
    if (r.error && /timeframe/i.test(r.error)) r = await gget(`${igId}/insights`, { metric: 'follower_demographics', period: 'lifetime', metric_type: 'total_value', breakdown: bd, timeframe: 'this_month' }, tok);
    if (r.error) { out[bd] = null; out.error = r.error; continue; }
    const res = r.data?.[0]?.total_value?.breakdowns?.[0]?.results || [];
    out[bd] = Object.fromEntries(res.map((x) => [String((x.dimension_values || []).join(' ') || '?'), n0(x.value)]).sort((a, b) => b[1] - a[1]).slice(0, bd === 'city' ? 15 : 20));
  }
  return out;
}

async function syncIg(igId, prev, full, pageId) {
  let tok = socialToken();
  const fields = 'username,name,followers_count,follows_count,media_count,profile_picture_url,website';
  let info = await gget(igId, { fields }, tok);
  if (info.error && pageId) {
    try { const ptok = await pageToken(pageId); const i2 = await gget(igId, { fields }, ptok); if (!i2.error) { info = i2; tok = ptok; } } catch { /* keep the first error */ }
  }
  if (info.error) throw new Error(`Instagram account: ${info.error}`);
  const today = ptToday();
  const hasHistory = prev && prev.daily && Object.keys(prev.daily).length > 20;
  // Instagram keeps per-day account numbers for about 90 days back.
  const since = full || !hasHistory ? addDays(today, -89) : addDays(today, -RESTATE_DAYS);
  let daily = { ...(full ? {} : (prev?.daily || {})) }, dailyError = '';
  try { const got = await igDaily(igId, tok, since, today); for (const [d, v] of Object.entries(got)) daily[d] = { ...(daily[d] || {}), ...v }; }
  catch (e) { dailyError = errText(e); }
  // Followers on the day of each sync, so the follower line grows from here on.
  const istToday = todayStr();
  daily[istToday] = { ...(daily[istToday] || {}), followersTotal: n0(info.followers_count) };
  const cut = addDays(today, -DAILY_DAYS);
  for (const d of Object.keys(daily)) if (d < cut) delete daily[d];
  let posts = prev?.posts || [], postsError = '';
  try {
    const postSince = full || !posts.length ? addDays(today, -POST_DAYS) : addDays(today, -REFRESH_POST_DAYS);
    const fresh = await igMedia(igId, tok, postSince);
    const keepFrom = Date.parse(`${addDays(today, -POST_DAYS)}T00:00:00Z`);
    const byId = new Map((full ? [] : posts).filter((p) => Date.parse(p.at) >= keepFrom).map((p) => [p.id, p]));
    for (const p of fresh) byId.set(p.id, { ...(byId.get(p.id) || {}), ...p });
    posts = [...byId.values()].sort((a, b) => (a.at < b.at ? 1 : -1));
  } catch (e) { postsError = errText(e); }
  let audience = prev?.audience || null;
  if (full || !audience || Date.now() - Date.parse(audience.at || 0) > 6 * 86400000) { try { audience = await igAudience(igId, tok); } catch (e) { /* keep last week's */ } }
  return {
    id: igId, username: info.username || '', name: info.name || '', link: info.username ? `https://www.instagram.com/${info.username}/` : '',
    picture: info.profile_picture_url || '', followers: n0(info.followers_count), following: n0(info.follows_count), mediaCount: n0(info.media_count),
    daily, posts, audience, updatedAt: nowIso(), ...(dailyError || postsError ? { error: [dailyError, postsError].filter(Boolean).join(' | ') } : {}),
  };
}

// ---------- YouTube ----------
async function yget(path, params) {
  const key = config.meta.youtubeKey;
  if (!key) throw new Error('YOUTUBE_API_KEY is not set on desk-api');
  let r, body;
  try { r = await fetch(`https://www.googleapis.com/youtube/v3/${path}?${new URLSearchParams({ ...params, key })}`); body = await r.json().catch(() => ({})); }
  catch (e) { throw new Error(`YouTube: network ${String(e.message || e).slice(0, 100)}`); }
  if (!r.ok || body.error) throw new Error(`YouTube ${r.status}: ${String(body.error?.message || 'failed').replace(/<[^>]+>/g, '').slice(0, 200)}`);
  return body;
}
const isoSecs = (d) => { const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(d || '')); return m ? ((+m[1] || 0) * 86400) + ((+m[2] || 0) * 3600) + ((+m[3] || 0) * 60) + (+m[4] || 0) : 0; };

export async function ytChannel(ref, knownId) {
  const part = 'snippet,statistics,contentDetails';
  const tries = knownId ? [{ id: knownId }] : /^UC[\w-]{22}$/.test(ref) ? [{ id: ref }] : ref.startsWith('@') ? [{ forHandle: ref }] : [{ forUsername: ref }, { forHandle: '@' + ref }];
  for (const t of tries) { const b = await yget('channels', { part, ...t }); if (b.items?.length) return b.items[0]; }
  throw new Error(`YouTube: no channel found for "${ref}"`);
}

async function syncYt(ref, prev, { store, clientId, full }) {
  const ch = await ytChannel(ref, prev?.id);
  const st = ch.statistics || {};
  const uploadsId = ch.contentDetails?.relatedPlaylists?.uploads;
  const since = Date.parse(`${addDays(todayStr(), -POST_DAYS)}T00:00:00Z`);
  const ids = [];
  if (uploadsId) {
    let pageToken = '';
    for (let n = 0; n < 6; n++) {
      const b = await yget('playlistItems', { part: 'contentDetails', playlistId: uploadsId, maxResults: '50', ...(pageToken ? { pageToken } : {}) });
      const items = b.items || [];
      for (const it of items) { const at = Date.parse(it.contentDetails?.videoPublishedAt || 0); if (at >= since) ids.push(it.contentDetails.videoId); }
      const last = items[items.length - 1]; pageToken = b.nextPageToken || '';
      if (!pageToken || !last || Date.parse(last.contentDetails?.videoPublishedAt || 0) < since) break;
    }
  }
  const videos = [];
  for (let i = 0; i < ids.length; i += 50) {
    const b = await yget('videos', { part: 'snippet,statistics,contentDetails', id: ids.slice(i, i + 50).join(',') });
    for (const v of b.items || []) {
      const secs = isoSecs(v.contentDetails?.duration);
      videos.push({ id: v.id, at: v.snippet?.publishedAt || '', type: secs && secs <= 180 ? 'Short' : 'Video', text: clip(v.snippet?.title, 180), link: `https://www.youtube.com/watch?v=${v.id}`,
        img: v.snippet?.thumbnails?.medium?.url || v.snippet?.thumbnails?.default?.url || '', secs,
        views: n0(v.statistics?.viewCount), likes: n0(v.statistics?.likeCount), comments: n0(v.statistics?.commentCount) });
    }
  }
  const daily = { ...(prev?.daily || {}) };
  const d = todayStr();
  daily[d] = { subscribers: n0(st.subscriberCount), totalViews: n0(st.viewCount), videos: n0(st.videoCount) };
  // Past days and the ads split, when the channel owner has connected it. The first good pull goes
  // back as far as PG Social keeps days; later ones re-read the last weeks, which YouTube still adjusts.
  let analytics = null;
  try {
    const got = await ytAnalytics(store, clientId, full || !prev?.analytics?.upTo ? DAILY_DAYS : REFRESH_POST_DAYS);
    if (got) {
      for (const [day, v] of Object.entries(got)) daily[day] = { ...(daily[day] || {}), ...v };
      const upTo = Object.keys(got).sort().pop() || prev?.analytics?.upTo || '';
      analytics = { upTo, updatedAt: nowIso() };
    }
  } catch (e) {
    const m = String(e.message || e).slice(0, 200);
    log(`${clientId}/social: youtube analytics FAILED ${m}`);
    analytics = { ...(prev?.analytics || {}), error: m, errorAt: nowIso() };
  }
  const cut = addDays(d, -DAILY_DAYS);
  for (const k of Object.keys(daily)) if (k < cut) delete daily[k];
  return {
    analytics,
    id: ch.id, title: ch.snippet?.title || '', handle: ch.snippet?.customUrl || '', link: `https://www.youtube.com/channel/${ch.id}`,
    picture: ch.snippet?.thumbnails?.medium?.url || ch.snippet?.thumbnails?.default?.url || '',
    subscribers: n0(st.subscriberCount), hiddenSubscribers: !!st.hiddenSubscriberCount, totalViews: n0(st.viewCount), videoCount: n0(st.videoCount),
    daily, posts: videos.sort((a, b) => (a.at < b.at ? 1 : -1)), updatedAt: nowIso(),
  };
}

// ---------- one brand ----------
// full = re-pull everything (first sync, or ?days= on the sync call); otherwise the last week of
// account numbers and the last 35 days of posts are refreshed and older ones are kept as stored.
export async function syncSocial(store, client, { full = false } = {}) {
  const cfg = client.social || {};
  const prev = (await store.get('social', client.id).catch(() => null)) || {};
  const out = { clientId: client.id, name: cfg.name || client.name, updatedAt: nowIso(), fb: prev.fb || null, ig: prev.ig || null, yt: prev.yt || null };
  const said = [];
  const run = async (key, label, fn) => {
    try { out[key] = await fn(); said.push(`${label} ok`); }
    catch (e) { const m = errText(e); out[key] = { ...(prev[key] || {}), error: m, errorAt: nowIso() }; said.push(`${label} FAILED ${m}`); }
  };
  if (cfg.fb) await run('fb', 'facebook', () => syncFb(cfg.fb, prev.fb, full));
  if (cfg.ig) await run('ig', 'instagram', () => syncIg(cfg.ig, prev.ig, full, cfg.fb));
  if (cfg.yt) await run('yt', 'youtube', () => syncYt(cfg.yt, prev.yt, { store, clientId: client.id, full }));
  await store.set('social', client.id, out);
  log(`${client.id}/social: ${said.join(', ')}`);
  const count = (p) => (p && !p.error ? `${Object.keys(p.daily || {}).length} days, ${(p.posts || []).length} posts` : p?.error ? 'error' : 'off');
  return { client: client.id, facebook: count(out.fb), instagram: count(out.ig), youtube: count(out.yt), errors: said.filter((s) => /FAILED/.test(s)) };
}

// ---------- reach for a date range ----------
// Unique numbers (Facebook viewers, Instagram reach) cannot be added up day by day: one person
// seen on three days is one viewer, not three. Meta works them out for a range itself, so the
// dashboard asks for the range it shows. Cached for ten minutes per brand and range.
const RANGE = new Map();
export async function rangeReach(client, since, until) {
  const cfg = client.social || {};
  const key = `${client.id}|${since}|${until}`;
  const hit = RANGE.get(key);
  if (hit && Date.now() - hit.t < 10 * 60 * 1000) return hit.v;
  const v = { since, until, at: nowIso() };
  if (cfg.fb) {
    try {
      const ptok = await pageToken(cfg.fb);
      const r = await gget(`${cfg.fb}/insights`, { metric: 'page_total_media_view_unique', period: 'total_over_range', since, until: addDays(until, 1) }, ptok);
      if (r.error) v.fbError = r.error; else v.fbViewers = n0(r.data?.[0]?.values?.[r.data[0].values.length - 1]?.value);
    } catch (e) { v.fbError = errText(e); }
  }
  if (cfg.ig) {
    // Instagram answers a range of up to 30 days at a time.
    const days = Math.round((Date.parse(until) - Date.parse(since)) / 86400000) + 1;
    if (days <= 30) {
      const r = await gget(`${cfg.ig}/insights`, { metric: 'reach', period: 'day', metric_type: 'total_value', since: String(ptStart(since)), until: String(ptEnd(until)) });
      if (r.error) v.igError = r.error; else v.igReach = n0(r.data?.[0]?.total_value?.value);
    } else v.igError = 'range longer than 30 days';
  }
  RANGE.set(key, { t: Date.now(), v });
  if (RANGE.size > 300) RANGE.delete(RANGE.keys().next().value);
  return v;
}

// ---------- one-off check ----------
// What the token can reach for organic social, for Pages / Instagram accounts whose name holds `q`,
// and which insights metrics and periods Meta answers for them today. Used to set PG Social up.
const ts = (d) => String(Math.floor(Date.parse(`${d}T00:00:00+05:30`) / 1000));
const js = (x, n) => String(JSON.stringify(x) ?? 'none').slice(0, n);   // JSON.stringify(undefined) is undefined
function brief(b) {
  const d = (b.data || [])[0];
  if (!d) return 'empty';
  if (d.total_value !== undefined) return js(d.total_value, 300);
  const vals = (d.values || []).map((v) => v.value);
  if (!vals.length) return `${d.period || '?'}: no values`;
  if (vals.every((v) => typeof v === 'number')) return `${d.period}: days ${vals.length} sum ${vals.reduce((a, c) => a + c, 0)} last ${vals[vals.length - 1]}`;
  return `${d.period}: ${js(vals[vals.length - 1], 300)}`;
}
async function tryMetrics(path, metrics, params, tok) {
  const res = {};
  for (const m of metrics) { const b = await gget(path, { metric: m, ...params }, tok); res[m] = b.error ? `ERR ${b.error.slice(0, 150)}` : brief(b); }
  return res;
}
export async function probe(qRaw) {
  const q = String(qRaw || '').trim().toLowerCase();
  const out = { q, tokenSource: config.meta.socialToken ? 'META_SOCIAL_TOKEN' : 'META_ACCESS_TOKEN', apiVersion: config.meta.apiVersion, youtubeKey: !!config.meta.youtubeKey };
  const tok = socialToken();
  if (!tok) return { ...out, error: 'no Meta token on the server' };
  const match = (...s) => !q || s.some((x) => String(x || '').toLowerCase().includes(q));
  const dbg = await gget('debug_token', { input_token: tok });
  out.token = dbg.data ? { type: dbg.data.type, app: dbg.data.application, valid: dbg.data.is_valid, expiresAt: dbg.data.expires_at || 0, scopes: dbg.data.scopes || [] } : { error: dbg.error };
  const acc = await gall('me/accounts', { fields: 'id,name,tasks,instagram_business_account{id,username}' });
  out.pages = acc.error ? { error: acc.error } : { count: acc.data.length,
    match: acc.data.filter((p) => match(p.name, p.instagram_business_account?.username)).map((p) => ({ id: p.id, name: p.name, ig: p.instagram_business_account || null })) };
  out.probes = [];
  for (const p of (out.pages.match || []).slice(0, 2)) {
    const r = { id: p.id, name: p.name };
    try {
      const ptok = await pageToken(p.id);
      const a = addDays(todayStr(), -30), b = todayStr();
      r.fbPeriods = {};
      for (const per of ['week', 'days_28', 'total_over_range']) {
        const x = await gget(`${p.id}/insights`, { metric: 'page_total_media_view_unique,page_media_view,page_post_engagements', period: per, since: a, until: b }, ptok);
        r.fbPeriods[per] = x.error ? `ERR ${x.error}` : (x.data || []).map((m) => `${m.name} ${m.period}: ${JSON.stringify((m.values || []).slice(-2).map((v) => [v.end_time?.slice(0, 10), v.value]))}`);
      }
    } catch (e) { r.fbError = errText(e); }
    if (p.ig) {
      const ig = p.ig.id, a = addDays(todayStr(), -7), b = todayStr();
      r.igTotals = await tryMetrics(`${ig}/insights`, IG_TOTALS.concat(['follows_and_unfollows']), { period: 'day', metric_type: 'total_value', since: ts(a), until: ts(b) }, tok);
      r.igSeries = await tryMetrics(`${ig}/insights`, ['follower_count', 'reach'], { period: 'day', since: ts(a), until: ts(b) }, tok);
      const media = await gget(`${ig}/media`, { fields: 'id,media_product_type,media_type', limit: '12' }, tok);
      r.igMedia = media.error ? `ERR ${media.error}` : `${(media.data || []).length} items`;
      const reel = (media.data || []).find((m) => m.media_product_type === 'REELS'), feed = (media.data || []).find((m) => m.media_product_type === 'FEED');
      if (reel) r.reel = await tryMetrics(`${reel.id}/insights`, IG_MEDIA.REELS.concat(['impressions', 'plays']), {}, tok);
      if (feed) r.feed = await tryMetrics(`${feed.id}/insights`, IG_MEDIA.FEED.concat(['impressions']), {}, tok);
    }
    out.probes.push(r);
  }
  return out;
}

// One-off: can Meta split Facebook numbers into organic and ads, and does /posts list every post?
export async function probeFb(pageId) {
  const out = { pageId };
  let ptok; try { ptok = await pageToken(pageId); } catch (e) { return { ...out, error: errText(e) }; }
  const a = addDays(todayStr(), -28), b = todayStr();
  for (const bd of ['is_from_ads', 'is_from_followers']) {
    const r = await gget(`${pageId}/insights`, { metric: 'page_media_view,page_total_media_view_unique,page_post_engagements', period: 'total_over_range', since: a, until: b, breakdown: bd }, ptok);
    out['range_' + bd] = r.error ? `ERR ${r.error}` : (r.data || []).map((m) => `${m.name}: ${js(m.values?.[m.values.length - 1]?.value, 200)}`);
    const d = await gget(`${pageId}/insights`, { metric: 'page_media_view', period: 'day', since: addDays(b, -3), until: b, breakdown: bd }, ptok);
    out['day_' + bd] = d.error ? `ERR ${d.error}` : JSON.stringify((d.data?.[0]?.values || []).slice(-2)).slice(0, 300);
  }
  const s60 = String(Math.floor(Date.parse(`${addDays(b, -60)}T00:00:00Z`) / 1000));
  for (const edge of ['posts', 'published_posts', 'feed', 'video_reels', 'videos']) {
    const r = await gall(`${pageId}/${edge}`, { fields: edge.startsWith('video') ? 'id,created_time,updated_time' : 'id,created_time', since: s60 }, ptok, 10);
    out['count60_' + edge] = r.error ? `ERR ${r.error.slice(0, 120)}` : `${r.data.length} (${r.data.filter((x) => (x.created_time || x.updated_time || '') >= addDays(b, -60)).length} dated in range)`;
  }
  const reels = await gall(`${pageId}/video_reels`, { fields: 'id,created_time,description,permalink_url' }, ptok, 2);
  const reel = !reels.error && reels.data[0];
  if (reel) {
    out.reel = { id: reel.id, at: reel.created_time };
    out.reelInsights = await tryMetrics(`${reel.id}/video_insights`, ['blue_reels_play_count', 'fb_reels_total_plays', 'fb_reels_replay_count', 'post_impressions_unique', 'post_video_avg_time_watched', 'post_video_view_time', 'post_video_social_actions', 'post_video_likes_by_reaction_type'], {}, ptok);
  }
  const posts = await gget(`${pageId}/posts`, { fields: 'id,permalink_url,status_type', limit: '5' }, ptok);
  const p0 = !posts.error && (posts.data || []).find((p) => /reel/.test(p.permalink_url || '')) || (posts.data || [])[0];
  if (p0) {
    out.post = { id: p0.id, link: p0.permalink_url, type: p0.status_type };
    out.postAds = await tryMetrics(`${p0.id}/insights`, ['post_media_view', 'post_total_media_view_unique'], { breakdown: 'is_from_ads' }, ptok);
    out.postMore = await tryMetrics(`${p0.id}/insights`, ['post_impressions_organic_unique', 'post_impressions_paid_unique', 'post_video_views_organic', 'post_engaged_users', 'post_reactions_like_total'], {}, ptok);
  }
  return out;
}

// One-off: can Meta split Instagram account numbers by where they were seen (ads apart)?
export async function probeIg(igId) {
  const out = { igId };
  const tok = socialToken();
  const b = addDays(todayStr(), -1), a = addDays(b, -6);
  const rng = { since: String(ptStart(a)), until: String(ptStart(addDays(b, 1))) };
  for (const metric of ['views', 'reach', 'total_interactions', 'likes', 'shares', 'saves', 'comments', 'accounts_engaged', 'profile_views']) {
    for (const bd of ['media_product_type', 'follow_type', 'follower_type']) {
      const r = await gget(`${igId}/insights`, { metric, period: 'day', metric_type: 'total_value', breakdown: bd, ...rng }, tok);
      out[`${metric}|${bd}`] = r.error ? `ERR ${r.error.slice(0, 140)}` : js(r.data?.[0]?.total_value, 400);
    }
  }
  const one = { since: String(ptStart(b)), until: String(ptStart(addDays(b, 1))) };
  for (const metric of ['views', 'reach']) {
    const r = await gget(`${igId}/insights`, { metric, period: 'day', metric_type: 'total_value', breakdown: 'media_product_type', ...one }, tok);
    out[`${metric}|oneDay ${b}`] = r.error ? `ERR ${r.error.slice(0, 140)}` : js(r.data?.[0]?.total_value, 400);
  }
  const f = await gget(`${igId}/insights`, { metric: 'follows_and_unfollows', period: 'day', metric_type: 'total_value', breakdown: 'follow_type', ...rng }, tok);
  out.follows7 = f.error ? `ERR ${f.error.slice(0, 140)}` : js(f.data?.[0]?.total_value, 300);
  const r30 = await gget(`${igId}/insights`, { metric: 'reach', period: 'day', metric_type: 'total_value', since: String(ptStart(addDays(b, -30))), until: String(ptStart(addDays(b, 1))) }, tok);
  out.reach31days = r30.error ? `ERR ${r30.error.slice(0, 160)}` : js(r30.data?.[0]?.total_value, 200);
  const r28 = await gget(`${igId}/insights`, { metric: 'reach', period: 'day', metric_type: 'total_value', since: String(ptStart(addDays(b, -27))), until: String(ptStart(addDays(b, 1))) }, tok);
  out.reach28days = r28.error ? `ERR ${r28.error.slice(0, 160)}` : js(r28.data?.[0]?.total_value, 200);
  return out;
}
