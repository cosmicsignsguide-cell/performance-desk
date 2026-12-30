// Connect YouTube: the channel's owner approves once with Google, and PG Social can then read past
// days and the organic / ads split from YouTube Analytics. Read-only scopes; nothing can be changed.
//
// Needs an OAuth "Web application" client whose redirect URI is <server>/youtube/callback, and the
// YouTube Analytics API switched on in that Google Cloud project. Its id and secret go in
// YOUTUBE_OAUTH_CLIENT_ID and YOUTUBE_OAUTH_CLIENT_SECRET; without them nothing shows.
//
// The refresh token is stored encrypted and never leaves this server or reaches a log.

import crypto from 'node:crypto';
import { addDays, todayStr, nowIso, log } from './util.js';

const SCOPES = 'https://www.googleapis.com/auth/yt-analytics.readonly https://www.googleapis.com/auth/youtube.readonly';
const STATE_TTL_MS = 15 * 60 * 1000;
const CHUNK_DAYS = 90;
// The name ends in "shopTokens" on purpose: firestore.rules already keeps browsers out of every such
// collection, so these sign-ins are backend only without a rules change.
export const TOKENS = 'youtube_shopTokens';

export const ytApp = () => ({
  clientId: process.env.YOUTUBE_OAUTH_CLIENT_ID || '',
  clientSecret: process.env.YOUTUBE_OAUTH_CLIENT_SECRET || '',
});
export const ytEnabled = () => { const a = ytApp(); return !!(a.clientId && a.clientSecret); };

/* ---------- token at rest ---------- */
const encKey = () => crypto.createHash('sha256').update('ytTokens|' + ytApp().clientSecret).digest();
export function seal(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const out = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), out].map((b) => b.toString('base64')).join('.');
}
export function unseal(blob) {
  const [iv, tag, data] = String(blob).split('.').map((x) => Buffer.from(x, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', encKey(), iv); d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

/* ---------- signed state ---------- */
const sign = (msg) => crypto.createHmac('sha256', ytApp().clientSecret).update('ytState|' + msg).digest('hex').slice(0, 32);
export function makeState(clientId, at = Date.now()) {
  const t = at.toString(36), n = crypto.randomBytes(8).toString('hex');
  return `${clientId}.${t}.${n}.${sign(`${clientId}|${t}|${n}`)}`;
}
export function readState(state, now = Date.now()) {
  const [id, t, n, sig] = String(state || '').split('.');
  if (!id || !t || !n || !sig) return null;
  if (now - parseInt(t, 36) > STATE_TTL_MS) return null;
  const want = Buffer.from(sign(`${id}|${t}|${n}`)), got = Buffer.from(sig);
  return want.length === got.length && crypto.timingSafeEqual(want, got) ? id : null;
}

/* ---------- Google calls ---------- */
const clean = (s) => String(s || 'failed').replace(/<[^>]+>/g, '').slice(0, 200);
async function tokenCall(params) {
  const a = ytApp();
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: a.clientId, client_secret: a.clientSecret, ...params }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`YouTube sign-in ${r.status}: ${clean(j.error_description || j.error)}`);
  return j;
}
async function api(url, token) {
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(`YouTube ${r.status}: ${clean(j.error?.message)}`);
  return j;
}
const myChannels = async (token) => (await api('https://www.googleapis.com/youtube/v3/channels?part=id,snippet&mine=true', token)).items || [];

const report = async (token, params) => {
  const j = await api(`https://youtubeanalytics.googleapis.com/v2/reports?${new URLSearchParams(params)}`, token);
  const cols = (j.columnHeaders || []).map((c) => c.name);
  return (j.rows || []).map((row) => Object.fromEntries(cols.map((c, i) => [c, row[i]])));
};

/* ---------- per-day numbers ---------- */
// Rows from the two reports into PG Social's per-day shape. Exported for tests.
export function mergeDays(basic, traffic) {
  const days = {};
  for (const r of basic) days[r.day] = { views: Number(r.views) || 0, follows: Number(r.subscribersGained) || 0, unfollows: Number(r.subscribersLost) || 0 };
  if (traffic) {
    const ads = {};
    for (const r of traffic) if (r.insightTrafficSourceType === 'ADVERTISING') ads[r.day] = (ads[r.day] || 0) + (Number(r.views) || 0);
    for (const [d, x] of Object.entries(days)) { x.viewsAds = Math.min(ads[d] || 0, x.views); x.viewsOrganic = x.views - x.viewsAds; }
  }
  return days;
}

export async function ytAnalytics(store, clientId, days) {
  const row = await store.get(TOKENS, clientId).catch(() => null);
  if (!row?.sealed || !ytEnabled()) return null;
  const token = (await tokenCall({ refresh_token: unseal(row.sealed), grant_type: 'refresh_token' })).access_token;
  const today = todayStr();
  const out = {}; let split = true;
  for (let from = addDays(today, -days); from <= today; from = addDays(from, CHUNK_DAYS)) {
    const to = addDays(from, CHUNK_DAYS - 1);
    const base = { ids: `channel==${row.channelId}`, startDate: from, endDate: to > today ? today : to };
    const basic = await report(token, { ...base, dimensions: 'day', metrics: 'views,subscribersGained,subscribersLost', sort: 'day' });
    let traffic = null;
    // Without the split the views are still right, so a refusal here costs only the split.
    if (split) { try { traffic = await report(token, { ...base, dimensions: 'day,insightTrafficSourceType', metrics: 'views', sort: 'day' }); } catch (e) { split = false; log(`${clientId}/social: youtube ads split not given (${clean(e.message)})`); } }
    Object.assign(out, mergeDays(basic, traffic));
  }
  return out;
}

/* ---------- the two public pages ---------- */
const page = (res, code, title, body) => {
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<body style="font-family:system-ui,sans-serif;background:#FAF9F7;color:#171717;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px">
<div style="max-width:440px;background:#fff;border:1px solid #eee;border-radius:14px;padding:28px"><h1 style="font-size:20px;margin:0 0 10px">${title}</h1><p style="line-height:1.5;margin:0;color:#444">${body}</p></div></body>`);
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// channelIdOf(client) gives the channel PG Social already shows for this brand, so that only that
// channel's owner can connect it. onConnected(client) starts a fresh sync.
export async function handleYouTubeConnect({ store, res, url, publicBase, loadClients, channelIdOf, onConnected }) {
  if (url.pathname !== '/youtube/connect' && url.pathname !== '/youtube/callback') return false;
  if (!ytEnabled()) { page(res, 503, 'Not set up yet', 'YouTube connection is not configured on this server yet.'); return true; }
  const redirect = `${publicBase}/youtube/callback`;
  const find = async (id) => (await loadClients()).find((c) => c.id === id && c.social?.yt);

  if (url.pathname === '/youtube/connect') {
    const client = await find(String(url.searchParams.get('client') || '').toLowerCase());
    if (!client) { page(res, 404, 'Link not valid', 'This brand has no YouTube channel set up.'); return true; }
    const q = new URLSearchParams({ client_id: ytApp().clientId, redirect_uri: redirect, response_type: 'code', scope: SCOPES, access_type: 'offline', prompt: 'consent select_account', state: makeState(client.id) });
    res.writeHead(302, { Location: `https://accounts.google.com/o/oauth2/v2/auth?${q}`, 'Cache-Control': 'no-store' }); res.end();
    return true;
  }

  const p = url.searchParams;
  const id = readState(p.get('state'));
  if (!id) { page(res, 400, 'Link expired', 'Open the connect link again and approve within 15 minutes.'); return true; }
  if (p.get('error') || !p.get('code')) { page(res, 400, 'Not connected', 'Permission was not given. Open the connect link again if you want to connect.'); return true; }
  try {
    const client = await find(id);
    if (!client) throw new Error('unknown brand');
    const j = await tokenCall({ code: p.get('code'), redirect_uri: redirect, grant_type: 'authorization_code' });
    if (!j.refresh_token) throw new Error('Google gave no long term access');
    const granted = String(j.scope || '');
    if (!SCOPES.split(' ').every((s) => granted.includes(s))) { page(res, 400, 'Both permissions are needed', 'Open the connect link again and tick both YouTube boxes before pressing Continue.'); return true; }
    const want = await channelIdOf(client);
    const mine = await myChannels(j.access_token);
    if (!want || !mine.some((c) => c.id === want)) {
      const got = mine.map((c) => c.snippet?.title).filter(Boolean).join(', ') || 'no channel';
      page(res, 400, 'Different channel', `That Google sign-in opens ${esc(got)}, not the ${esc(client.social.name || client.name)} channel. Open the link again and pick the account (or brand channel) that owns it.`);
      return true;
    }
    await store.set(TOKENS, client.id, { clientId: client.id, channelId: want, sealed: seal(j.refresh_token), connectedAt: nowIso() });
    log(`youtube connect: ${client.id} connected`);
    onConnected?.(client);
    page(res, 200, 'YouTube connected', 'Thank you. Past days will show on the Per4mance Guru dashboard in a few minutes. You can close this page.');
  } catch (e) {
    log(`youtube connect: ${id} failed (${clean(e.message)})`);
    page(res, 502, 'Could not connect', 'Google did not give access. Please try the connect link again in a minute.');
  }
  return true;
}
