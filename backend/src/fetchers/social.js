// Organic social for PG Social: Facebook Page and Instagram insights. Read-only.
//
// Token: META_SOCIAL_TOKEN when set, else the ads token (META_ACCESS_TOKEN). Either way it needs
// pages_show_list, pages_read_engagement, read_insights, instagram_basic and
// instagram_manage_insights, and the client's Page (with its Instagram account) assigned to the
// system user in Business Settings. Page insights are asked with the Page's own token, which the
// system user token hands out; neither token ever leaves this server or reaches a log.

import { config } from '../config.js';
import { addDays, todayStr } from '../util.js';

const BASE = () => `https://graph.facebook.com/${config.meta.apiVersion}`;
export const socialToken = () => config.meta.socialToken || config.meta.token;

// One Graph GET. Never throws: a failure comes back as { error: 'code: message' }, so a probe can
// try many metrics and say which ones Meta answers. The URL holds the token, so it is never logged.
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
async function gall(path, params = {}, tok = socialToken(), maxPages = 6) {
  const first = await gget(path, { limit: '100', ...params }, tok);
  if (first.error) return first;
  const data = [...(first.data || [])];
  let next = first.paging?.next, n = 1;
  while (next && n < maxPages) { const b = await gurl(next); if (b.error) break; data.push(...(b.data || [])); next = b.paging?.next; n++; }
  return { data };
}

const ts = (d) => String(Math.floor(Date.parse(`${d}T00:00:00+05:30`) / 1000));

// A short, readable answer for one insights call.
function brief(b) {
  const d = (b.data || [])[0];
  if (!d) return 'empty';
  if (d.total_value !== undefined) return JSON.stringify(d.total_value).slice(0, 300);
  const vals = (d.values || []).map((v) => v.value);
  if (vals.length && vals.every((v) => typeof v === 'number')) return `${d.period}: days ${vals.length} sum ${vals.reduce((a, c) => a + c, 0)} last ${vals[vals.length - 1]}`;
  return `${d.period}: ${JSON.stringify(vals[vals.length - 1]).slice(0, 300)}`;
}
async function tryMetrics(path, metrics, params, tok) {
  const res = {};
  for (const m of metrics) {
    const b = await gget(path, { metric: m, ...params }, tok);
    res[m] = b.error ? `ERR ${b.error.slice(0, 150)}` : brief(b);
  }
  return res;
}

// What the token can reach for organic social, for Pages / Instagram accounts whose name holds `q`,
// and which insights metrics Meta answers for them today. Used once to set PG Social up.
export async function probe(qRaw) {
  const q = String(qRaw || '').trim().toLowerCase();
  const out = { q, tokenSource: config.meta.socialToken ? 'META_SOCIAL_TOKEN' : 'META_ACCESS_TOKEN', apiVersion: config.meta.apiVersion };
  const tok = socialToken();
  if (!tok) return { ...out, error: 'no Meta token on the server' };
  const match = (...s) => !q || s.some((x) => String(x || '').toLowerCase().includes(q));

  const dbg = await gget('debug_token', { input_token: tok });
  if (dbg.data) {
    const d = dbg.data;
    out.token = { type: d.type, app: d.application, valid: d.is_valid, expiresAt: d.expires_at || 0, scopes: d.scopes || [],
      granular: (d.granular_scopes || []).map((g) => `${g.scope}:${(g.target_ids || []).length || 'all'}`) };
  } else out.token = { error: dbg.error };
  const perms = await gget('me/permissions');
  out.permissions = perms.error ? { error: perms.error } : (perms.data || []).map((p) => `${p.permission}:${p.status}`);
  const me = await gget('me', { fields: 'id,name' });
  out.me = me.error ? { error: me.error } : { id: me.id, name: me.name };

  // Pages the token itself can open.
  const acc = await gall('me/accounts', { fields: 'id,name,tasks,instagram_business_account{id,username}' });
  out.pages = acc.error ? { error: acc.error } : { count: acc.data.length,
    match: acc.data.filter((p) => match(p.name, p.instagram_business_account?.username)).map((p) => ({ id: p.id, name: p.name, tasks: p.tasks, ig: p.instagram_business_account || null })) };
  if (me.id) {
    const ap = await gall(`${me.id}/assigned_pages`, { fields: 'id,name,permitted_tasks' });
    out.assignedPages = ap.error ? { error: ap.error } : { count: ap.data.length,
      match: ap.data.filter((p) => match(p.name)).map((p) => ({ id: p.id, name: p.name, tasks: p.permitted_tasks })) };
  }
  // Pages and Instagram accounts the business can see, assigned to the token or not. This tells
  // "assign it to the system user" apart from "the client has to share it with our business".
  const biz = await gall('me/businesses', { fields: 'id,name' });
  out.businesses = biz.error ? { error: biz.error } : [];
  const bizPages = [];
  for (const b of biz.data || []) {
    const row = { id: b.id, name: b.name };
    for (const edge of ['owned_pages', 'client_pages', 'owned_instagram_accounts', 'instagram_accounts', 'client_instagram_assets', 'owned_instagram_assets']) {
      const r = await gall(`${b.id}/${edge}`, { fields: /instagram/.test(edge) ? 'id,username' : 'id,name' });
      if (r.error) { row[edge] = `ERR ${r.error.slice(0, 120)}`; continue; }
      const hits = r.data.filter((x) => match(x.name, x.username)).map((x) => ({ id: x.id, name: x.name || x.username }));
      row[edge] = { count: r.data.length, match: hits };
      if (/pages/.test(edge)) bizPages.push(...hits.map((h) => h.id));
    }
    out.businesses.push(row);
  }

  const ids = [...new Set([...(out.pages.match || []).map((p) => p.id), ...((out.assignedPages && out.assignedPages.match) || []).map((p) => p.id), ...bizPages])];
  out.probes = [];
  for (const pid of ids.slice(0, 2)) out.probes.push(await probePage(pid));
  return out;
}

async function probePage(pid) {
  const p = { id: pid };
  const info = await gget(pid, { fields: 'name,link,followers_count,fan_count,instagram_business_account{id,username}' });
  p.info = info.error ? { error: info.error } : { name: info.name, link: info.link, followers: info.followers_count, fans: info.fan_count, ig: info.instagram_business_account || null };
  const pt = await gget(pid, { fields: 'access_token' });
  const ptok = pt.access_token || null;
  p.pageToken = ptok ? 'yes' : `no (${pt.error || 'not returned'})`;
  const a = addDays(todayStr(), -7), b = todayStr();
  if (ptok) {
    p.pageInsights = await tryMetrics(`${pid}/insights`, ['page_follows', 'page_daily_follows', 'page_daily_follows_unique', 'page_daily_unfollows_unique',
      'page_media_view', 'page_total_media_view_unique', 'page_views_total', 'page_post_engagements', 'page_total_actions', 'page_video_views',
      'page_impressions', 'page_impressions_unique', 'page_fans'], { period: 'day', since: a, until: b }, ptok);
    const posts = await gget(`${pid}/posts`, { fields: 'id,created_time,status_type,shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)', limit: '3' }, ptok);
    if (posts.error) p.posts = { error: posts.error };
    else {
      const list = posts.data || [];
      p.posts = list.map((x) => ({ id: x.id, at: x.created_time, type: x.status_type, reactions: x.reactions?.summary?.total_count, comments: x.comments?.summary?.total_count, shares: x.shares?.count || 0 }));
      if (list[0]) p.postInsights = await tryMetrics(`${list[0].id}/insights`, ['post_media_view', 'post_total_media_view_unique', 'post_impressions', 'post_impressions_unique',
        'post_clicks', 'post_reactions_by_type_total', 'post_video_views'], {}, ptok);
    }
  }
  const igId = info.instagram_business_account?.id;
  if (igId) p.instagram = await probeIg(igId, ptok);
  return p;
}

async function probeIg(igId, ptok) {
  const g = { id: igId };
  const fields = 'username,name,followers_count,follows_count,media_count';
  // Which token Instagram answers to: the system user's own, or the Page's.
  let tok = socialToken(), info = await gget(igId, { fields }, tok);
  g.tokenUsed = 'system user';
  if (info.error && ptok) {
    const i2 = await gget(igId, { fields }, ptok);
    if (!i2.error) { g.systemTokenError = info.error; info = i2; tok = ptok; g.tokenUsed = 'page'; } else g.pageTokenError = i2.error;
  }
  g.info = info.error ? { error: info.error } : { username: info.username, name: info.name, followers: info.followers_count, follows: info.follows_count, media: info.media_count };
  if (info.error) return g;
  const a = addDays(todayStr(), -7), b = todayStr();
  g.accountTotals = await tryMetrics(`${igId}/insights`, ['reach', 'views', 'profile_views', 'website_clicks', 'accounts_engaged', 'total_interactions', 'likes', 'comments',
    'shares', 'saves', 'replies', 'follows_and_unfollows', 'profile_links_taps', 'impressions'], { period: 'day', metric_type: 'total_value', since: ts(a), until: ts(b) }, tok);
  g.accountSeries = await tryMetrics(`${igId}/insights`, ['follower_count', 'reach', 'views'], { period: 'day', since: ts(a), until: ts(b) }, tok);
  g.demographics = {};
  for (const bd of ['age', 'gender', 'city', 'country']) {
    const r = await gget(`${igId}/insights`, { metric: 'follower_demographics', period: 'lifetime', metric_type: 'total_value', breakdown: bd }, tok);
    g.demographics[bd] = r.error ? `ERR ${r.error.slice(0, 150)}` : brief(r).slice(0, 220);
  }
  const media = await gget(`${igId}/media`, { fields: 'id,media_type,media_product_type,timestamp,like_count,comments_count', limit: '12' }, tok);
  if (media.error) { g.media = { error: media.error }; return g; }
  const list = media.data || [];
  g.media = list.slice(0, 6).map((m) => ({ id: m.id, type: `${m.media_product_type}/${m.media_type}`, at: m.timestamp, likes: m.like_count, comments: m.comments_count }));
  const MM = ['reach', 'views', 'likes', 'comments', 'shares', 'saved', 'total_interactions', 'profile_visits', 'follows',
    'ig_reels_avg_watch_time', 'ig_reels_video_view_total_time', 'impressions', 'plays'];
  const reel = list.find((m) => m.media_product_type === 'REELS'), feed = list.find((m) => m.media_product_type === 'FEED');
  if (reel) g.reelInsights = await tryMetrics(`${reel.id}/insights`, MM, {}, tok);
  if (feed) g.feedInsights = await tryMetrics(`${feed.id}/insights`, MM, {}, tok);
  const st = await gget(`${igId}/stories`, { fields: 'id,timestamp', limit: '5' }, tok);
  g.stories = st.error ? `ERR ${st.error.slice(0, 150)}` : `${(st.data || []).length} live now`;
  return g;
}
