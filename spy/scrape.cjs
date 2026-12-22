// PG Scout scraper. Runs on a free GitHub Actions runner, one search per run.
//
// Why a runner and not desk-api: reading the Meta Ad Library needs a real browser (the page is
// built by JavaScript and loads ads as you scroll), and desk-api's free Render instance (512 MB)
// cannot hold Chromium. A GitHub runner can, for free, and its traffic does not count against
// Render's bandwidth.
//
// What it does:
//   1. asks desk-api what to search (only the request id travels in the workflow inputs, so the
//      public run page never shows which competitor the team is looking at),
//   2. finds the brand's Facebook page in the Ad Library and reads every active ad,
//   3. scores each ad as a winner or not (Meta shows no spend for normal ads, so the signals are
//      how long it has run and how many copies of it run),
//   4. runs a Gemini (free tier) breakdown of the top ads and of the brand as a whole,
//   5. posts everything back to desk-api, which keeps it in Firestore.
//
// The log prints counts only, never ad text, because the repo and its run logs are public.
'use strict';
const { chromium } = require('playwright');

const API = String(process.env.API || 'https://desk-api-si2w.onrender.com').replace(/\/$/, '');
const KEY = process.env.DESK_SYNC_KEY || '';
const ID = process.env.SPY_ID || '';
const GKEY = process.env.GEMINI_API_KEY || '';
const MAX_ADS = Math.min(Number(process.env.SPY_MAX_ADS) || 300, 600);
const AI_TOP = Math.min(Number(process.env.SPY_AI_TOP) || 20, 40);
const LIB = 'https://www.facebook.com/ads/library/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const clip = (s, n) => { s = String(s || '').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const isoDay = (sec) => new Date(sec * 1000).toISOString().slice(0, 10);

// ---------- talking to desk-api ----------
async function api(path, body) {
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(API + path, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(120000),
      });
      if (r.ok) return await r.json().catch(() => ({}));
      log('api', path.split('?')[0], 'HTTP', r.status);
      if (r.status < 500 && r.status !== 429) return null;
    } catch (e) { log('api', path.split('?')[0], 'error', String(e.message || e).slice(0, 80)); }
    await sleep(15000 * (i + 1));     // a sleeping free Render instance takes ~50 s to wake
  }
  return null;
}

// ---------- reading the Ad Library ----------
function walk(o, found, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 60) return;
  if (Array.isArray(o)) { for (const x of o) walk(x, found, depth + 1); return; }
  if (o.ad_archive_id && o.snapshot && typeof o.snapshot === 'object') { found.set(String(o.ad_archive_id), o); return; }
  for (const k in o) walk(o[k], found, depth + 1);
}
function parseChunk(text, found) {
  // GraphQL answers come as one JSON object per line, sometimes with a for(;;); guard.
  for (const line of String(text || '').replace(/^for \(;;\);/, '').split('\n')) {
    const t = line.trim(); if (!t || (t[0] !== '{' && t[0] !== '[')) continue;
    try { walk(JSON.parse(t), found); } catch { /* not JSON */ }
  }
}
function libUrl({ country, q, pageId }) {
  const p = new URLSearchParams({ active_status: 'active', ad_type: 'all', country: country || 'IN', is_targeted_country: 'false', media_type: 'all' });
  if (pageId) { p.set('search_type', 'page'); p.set('view_all_page_id', pageId); }
  else { p.set('q', q); p.set('search_type', 'keyword_unordered'); }
  return LIB + '?' + p.toString();
}
async function dismiss(page) {
  for (const re of [/allow all cookies/i, /accept all/i, /decline optional cookies/i, /only allow essential cookies/i]) {
    const b = page.getByRole('button', { name: re }).first();
    if (await b.isVisible().catch(() => false)) { await b.click().catch(() => {}); await sleep(800); }
  }
  const close = page.locator('div[role="dialog"] [aria-label="Close"]').first();
  if (await close.isVisible().catch(() => false)) await close.click().catch(() => {});
}
// Opens one Ad Library view and scrolls until no new ads arrive (or the cap). Returns the raw ads.
async function collect(ctx, url, { max = MAX_ADS, label = '', onProgress } = {}) {
  const page = await ctx.newPage();
  const found = new Map();
  // Meta answers "Rate limit exceeded" (code 1675004) when a logged-out visitor asks for more ads.
  // Scout respects that: it stops scrolling at once and keeps the ads already on the page.
  let gqlSeen = 0, gqlAds = 0, limited = false;
  page.on('response', async (r) => {
    if (!r.url().includes('/api/graphql')) return;
    gqlSeen++;
    try {
      const t = await r.text();
      if (/Rate limit exceeded|"code":\s*1675004/.test(t.slice(0, 600))) { limited = true; return; }
      if (t.includes('ad_archive_id')) gqlAds++;
      parseChunk(t, found);
    } catch { /* body gone */ }
  });
  let blocked = false, total = '';
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  } catch (e) { log(label, 'open failed', String(e.message || e).slice(0, 80)); }
  await sleep(5000);
  await dismiss(page);
  // The first batch of ads is inside the page itself, not a GraphQL call.
  const blobs = await page.$$eval('script', (s) => s.map((x) => x.textContent || '').filter((t) => t.includes('ad_archive_id'))).catch(() => []);
  for (const b of blobs) parseChunk(b, found);
  let still = 0, last = -1;
  for (let i = 0; i < 70 && found.size < max && !limited; i++) {
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
    await sleep(2200);
    if (limited) break;
    if (process.env.SPY_DEBUG) log(label, 'scroll', i, 'ads', found.size, 'gql', gqlSeen, 'gqlWithAds', gqlAds);
    if (i % 6 === 5) await dismiss(page);
    if (found.size === last) { if (++still >= 4) break; } else still = 0;
    last = found.size;
    if (onProgress && i % 4 === 3) await onProgress(found.size);
  }
  const body = await page.evaluate(() => (document.body ? document.body.innerText.slice(0, 3000) : '')).catch(() => '');
  total = (body.match(/~?\s?[\d,.]+[KkMm]?\s+results?/) || [''])[0].trim();
  if (!found.size && /temporarily blocked|log in to continue|you must log in|log into facebook/i.test(body)) blocked = true;
  log(label, 'ads', found.size, total ? '(' + total + ')' : '', blocked ? 'BLOCKED' : '', limited ? 'stopped at Meta rate limit' : '');
  await page.close().catch(() => {});
  return { raw: [...found.values()], blocked, total, limited };
}

// ---------- shaping one ad ----------
const stripHtml = (h) => String(h || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const txt = (v) => !v ? '' : typeof v === 'string' ? v : v.text ? String(v.text) : v.markup && v.markup.__html ? stripHtml(v.markup.__html) : '';
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };
const cap1 = (s) => s.charAt(0) + s.slice(1).toLowerCase();
function norm(a, nowSec) {
  const s = a.snapshot || {};
  const cards = (Array.isArray(s.cards) ? s.cards : []).slice(0, 10).map((c) => ({
    title: clip(txt(c.title), 200), body: clip(txt(c.body), 500),
    image: c.original_image_url || c.resized_image_url || '', video: c.video_sd_url || c.video_hd_url || '',
    poster: c.video_preview_image_url || '', link: c.link_url || '',
  }));
  const images = (Array.isArray(s.images) ? s.images : []).map((i) => i.original_image_url || i.resized_image_url).filter(Boolean).slice(0, 3);
  const v = (Array.isArray(s.videos) ? s.videos : [])[0];
  const cv = cards.find((c) => c.video);
  const video = v ? { sd: v.video_sd_url || '', hd: v.video_hd_url || '', poster: v.video_preview_image_url || '' }
    : cv ? { sd: cv.video, hd: '', poster: cv.poster } : null;
  let body = txt(s.body); if (!body && cards[0]) body = cards[0].body;
  const title = txt(s.title) || (cards[0] && cards[0].title) || '';
  const start = Number(a.start_date) || 0, end = Number(a.end_date) || 0;
  const active = a.is_active !== false;
  const days = start ? Math.max(0, Math.floor(((active ? nowSec : (end || nowSec)) - start) / 86400)) : 0;
  const copies = Math.max(1, Number(a.collation_count) || 1);
  const fmt = String(s.display_format || '').toUpperCase();
  const catalog = /\{\{\s*product\./i.test(body + ' ' + title) || fmt === 'DPA';
  const format = catalog ? 'Catalog' : (fmt === 'VIDEO' || (video && (video.sd || video.hd))) ? 'Video'
    : (fmt === 'CAROUSEL' || cards.length > 1) ? 'Carousel' : fmt === 'DCO' ? 'Flexible' : images.length ? 'Image' : fmt ? cap1(fmt) : 'Other';
  const link = s.link_url || (cards[0] && cards[0].link) || '';
  const ad = {
    id: String(a.ad_archive_id), group: String(a.collation_id || a.ad_archive_id), copies,
    pageId: String(a.page_id || ''), pageName: a.page_name || s.page_name || '',
    start: start ? isoDay(start) : '', end: end ? isoDay(end) : '', days, active,
    platforms: (Array.isArray(a.publisher_platform) ? a.publisher_platform : []).map((p) => String(p).toLowerCase()),
    format, catalog, body: clip(body, 2000), title: clip(title, 300), desc: clip(txt(s.link_description), 300),
    cta: s.cta_text || '', link, domain: host(link), images, video, cards: cards.length > 1 ? cards : [],
    profileUrl: s.page_profile_uri || '', pic: s.page_profile_picture_url || '',
  };
  ad.tier = tierOf(ad);
  ad.score = Math.round(ad.days * (1 + Math.log2(ad.copies)) * 10) / 10;
  return ad;
}
// Meta shows no spend for normal ads. A brand keeps paying for what sells, so the two signals that
// leak spend are time (an ad still live after a month is being paid for) and copies (the same
// creative pushed into several ad sets is being scaled).
function tierOf(ad) {
  if (!ad.active) return 'Stopped';
  if (ad.days >= 60) return 'Proven winner';
  if (ad.days >= 30 || (ad.days >= 14 && ad.copies >= 5)) return 'Winner';
  if (ad.days >= 14 || (ad.days >= 7 && ad.copies >= 3)) return 'Promising';
  return 'Testing';
}
function shape(raw) {
  const now = Math.floor(Date.now() / 1000), byGroup = new Map();
  for (const a of raw) {
    const ad = norm(a, now);
    const prev = byGroup.get(ad.group);
    if (!prev || ad.days > prev.days || (ad.days === prev.days && ad.copies > prev.copies)) byGroup.set(ad.group, ad);
  }
  return [...byGroup.values()].sort((x, y) => y.score - x.score || y.days - x.days);
}

// ---------- which page is the brand ----------
const flat = (s) => String(s || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[^a-z0-9]+/g, '');
function parseQuery(q) {
  q = String(q || '').trim();
  let m = q.match(/view_all_page_id=(\d+)/); if (m) return { pageId: m[1] };
  if (/^\d{6,}$/.test(q)) return { pageId: q };
  m = q.match(/(?:facebook|fb)\.com\/(?:pg\/)?([A-Za-z0-9.\-_]+)/i);
  if (m && !/^(ads|profile\.php|people|pages|groups|watch)$/i.test(m[1])) return { alias: m[1], term: m[1].replace(/[.\-_]+/g, ' ') };
  m = q.match(/instagram\.com\/([A-Za-z0-9._]+)/i); if (m) return { alias: m[1], term: m[1].replace(/[._]+/g, ' ') };
  if (!/\s/.test(q) && /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/.*)?$/i.test(q.replace(/^https?:\/\//i, ''))) {
    const d = q.replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0].toLowerCase();
    return { domain: d, term: d.split('.')[0] };
  }
  return { name: q, term: q };
}
function matchScore(p, t) {
  const q = flat(t.name || t.term), n = flat(p.name);
  if (t.alias && p.profiles.some((u) => flat(u).endsWith(flat(t.alias)))) return 3;
  if (t.domain && p.domains.some((d) => d === t.domain || d.endsWith('.' + t.domain))) return 3;
  if (q && n === q) return 3;
  if (q && n.length >= 3 && (n.includes(q) || q.includes(n))) return 2;
  const words = String(t.term || '').toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  if (words.length && words.every((w) => String(p.name).toLowerCase().includes(w))) return 1;
  return 0;
}
function pagesOf(ads) {
  const m = new Map();
  for (const a of ads) {
    if (!a.pageId) continue;
    const p = m.get(a.pageId) || { id: a.pageId, name: a.pageName, ads: 0, profiles: [], domains: [], pic: a.pic };
    p.ads++; if (a.profileUrl && !p.profiles.includes(a.profileUrl)) p.profiles.push(a.profileUrl);
    if (a.domain && !p.domains.includes(a.domain)) p.domains.push(a.domain);
    m.set(a.pageId, p);
  }
  return [...m.values()];
}

// ---------- Gemini (free tier) ----------
const GBASE = 'https://generativelanguage.googleapis.com/v1beta';
async function listModels() {
  try {
    const r = await fetch(`${GBASE}/models?pageSize=200`, { headers: { 'x-goog-api-key': GKEY } });
    if (!r.ok) { log('gemini models HTTP', r.status); return []; }
    const j = await r.json();
    return (j.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent')).map((m) => String(m.name).replace(/^models\//, ''));
  } catch (e) { log('gemini models error', String(e.message || e).slice(0, 80)); return []; }
}
// Google renames and retires models often, so the list is read live: the env override first, then
// the newest Flash, then a Flash-Lite as the fallback when the free daily quota of Flash runs out.
function pickModels(names) {
  const out = [];
  if (process.env.GEMINI_MODEL) out.push(process.env.GEMINI_MODEL.replace(/^models\//, ''));
  const ok = (n) => /^gemini-/.test(n) && !/(image|tts|audio|live|embed|vision|exp|learnlm|robotics|computer|search)/.test(n);
  const ver = (n) => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  const order = (a, b) => (ver(b) - ver(a)) || (/preview/.test(a) - /preview/.test(b));
  if (names.includes('gemini-flash-latest')) out.push('gemini-flash-latest');
  out.push(...names.filter((n) => ok(n) && /flash/.test(n) && !/lite|latest/.test(n)).sort(order).slice(0, 2));
  if (names.includes('gemini-flash-lite-latest')) out.push('gemini-flash-lite-latest');
  out.push(...names.filter((n) => ok(n) && /flash-lite/.test(n) && !/latest/.test(n)).sort(order).slice(0, 1));
  if (!names.length) out.push('gemini-flash-latest', 'gemini-flash-lite-latest');
  return [...new Set(out)];
}
let MODELS = [], modelAt = 0;
async function gemini(parts, schema) {
  for (let tries = 0; tries < 8 && modelAt < MODELS.length; tries++) {
    const model = MODELS[modelAt];
    try {
      const r = await fetch(`${GBASE}/models/${model}:generateContent`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GKEY },
        body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0.4 } }),
        signal: AbortSignal.timeout(240000),
      });
      if (r.status === 404) { log('gemini', model, 'unavailable, next model'); modelAt++; continue; }
      if (r.status === 400) {
        const t = await r.text();
        if (/not found|not supported|not available/i.test(t) && modelAt < MODELS.length - 1) { log('gemini', model, 'unavailable, next model'); modelAt++; continue; }
        log('gemini', model, 'HTTP 400'); return null;
      }
      if (r.status === 429 || r.status === 503 || r.status === 500) {
        const t = await r.text();
        // Per-day quota gone: move to the next model. Per-minute: wait and retry the same one.
        if (/per.?day|daily|RequestsPerDay/i.test(t) || tries >= 2) { log('gemini', model, 'quota, next model'); modelAt++; } else { log('gemini', model, 'busy, waiting'); await sleep(35000); }
        continue;
      }
      if (!r.ok) { log('gemini', model, 'HTTP', r.status); return null; }
      const j = await r.json();
      const text = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts || []).map((p) => p.text || '').join('');
      try { return { model, data: JSON.parse(text) }; } catch { log('gemini', model, 'bad JSON'); return null; }
    } catch (e) { log('gemini error', String(e.message || e).slice(0, 80)); await sleep(10000); }
  }
  return null;
}
async function fetchB64(url, maxBytes) {
  if (!/^https:\/\//.test(url || '')) return null;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
    if (!r.ok) return null;
    const len = Number(r.headers.get('content-length') || 0); if (len && len > maxBytes) return null;
    const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > maxBytes) return null;
    let mime = String(r.headers.get('content-type') || '').split(';')[0];
    if (!/^(image|video)\//.test(mime)) mime = /\.mp4/.test(url) ? 'video/mp4' : 'image/jpeg';
    return { mime, data: buf.toString('base64'), size: buf.length };
  } catch { return null; }
}

const HOOK_TYPES = ['Question', 'Bold claim', 'Problem callout', 'Visual pattern interrupt', 'Social proof', 'Offer or price', 'Curiosity gap', 'Demo or result', 'Testimonial', 'Founder or expert face', 'Trend or meme', 'Other'];
const FORMATS = ['UGC talking head', 'Testimonial', 'Demo', 'Before and after', 'Static product', 'Lifestyle', 'Text or meme', 'Founder story', 'Animation or motion', 'Carousel', 'Catalog', 'Other'];
const STR = { type: 'STRING' };
const AD_SCHEMA = {
  type: 'ARRAY', items: {
    type: 'OBJECT',
    properties: {
      id: STR, hook: STR, hookType: { type: 'STRING', enum: HOOK_TYPES }, angle: STR, concept: STR,
      format: { type: 'STRING', enum: FORMATS }, customer: STR, tension: STR, objection: STR, belief: STR,
      proof: STR, offer: STR, productRole: STR, cta: STR, execution: STR, learn: STR,
    },
    required: ['id', 'hook', 'hookType', 'angle', 'concept', 'format', 'customer', 'tension', 'objection', 'belief', 'proof', 'offer', 'productRole', 'cta', 'execution', 'learn'],
  },
};
const BRAND_SCHEMA = {
  type: 'OBJECT',
  properties: {
    summary: STR,
    angles: { type: 'ARRAY', items: { type: 'OBJECT', properties: { angle: STR, ads: { type: 'INTEGER' }, winners: { type: 'INTEGER' }, note: STR }, required: ['angle', 'ads', 'winners', 'note'] } },
    heavy: { type: 'ARRAY', items: STR }, light: { type: 'ARRAY', items: STR }, gaps: { type: 'ARRAY', items: STR },
    hooks: { type: 'ARRAY', items: STR }, formats: STR, offers: STR, proof: STR,
  },
  required: ['summary', 'angles', 'heavy', 'light', 'gaps', 'hooks', 'formats', 'offers', 'proof'],
};
const RULES = `You are a senior creative strategist at Per4mance Guru, a performance marketing agency, studying a competitor's live Meta ads.
Rules you must follow:
- HOOK, ANGLE and CONCEPT are three different things. HOOK = what makes a person stop scrolling in the first 1 to 3 seconds (quote the line or describe the opening visual). ANGLE = the psychological territory, the reason to care or buy (a short phrase such as "fear of fake products", "saving time on chores", "status of owning premium"). CONCEPT = the creative idea that expresses that angle.
- Two ads with different hooks but the same reason to buy have the SAME angle. Name angles by the reason to buy, not by the hook.
- Only state what is visible or audible in the ad. If something is not shown, write "Not shown". Never invent claims, numbers, reviews or results. Anything you infer about the customer must start with "Likely".
- Keep execution (editing pace, language such as Hinglish, music, colours, text overlays) in the execution field only. Execution is not an angle.
- No generic advice such as "add urgency" or "be more emotional".
- "learn" is one testable hypothesis our team could take from this ad, phrased "If ..., then ...".
- Write in short, plain, professional English. One or two sentences per field at most.`;

async function analyseAds(ads, onBatch) {
  const out = {};
  const pending = ads.slice();
  while (pending.length) {
    const batch = [], parts = [{ text: RULES + `\n\nBreak down each ad below. Return a JSON array with one object per ad, using the ad's id.` }];
    let bytes = 0;
    while (pending.length && batch.length < 4) {
      const ad = pending[0];
      const media = [];
      if (ad.format === 'Video' && ad.video) {
        const v = await fetchB64(ad.video.sd || ad.video.hd, 9 * 1024 * 1024);
        if (v) media.push(v);
        else { const p = await fetchB64(ad.video.poster, 3 * 1024 * 1024); if (p) media.push(p); }
      } else if (ad.cards && ad.cards.length) {
        for (const c of ad.cards.slice(0, 3)) { const p = await fetchB64(c.image || c.poster, 3 * 1024 * 1024); if (p) media.push(p); }
      } else if (ad.images && ad.images[0]) {
        const p = await fetchB64(ad.images[0], 4 * 1024 * 1024); if (p) media.push(p);
      }
      const size = media.reduce((a, m) => a + m.size, 0);
      if (batch.length && bytes + size > 14 * 1024 * 1024) break;   // keep each request under Gemini's 20 MB inline limit
      pending.shift(); batch.push(ad); bytes += size;
      parts.push({ text: `\n--- AD id ${ad.id} | format: ${ad.format}${ad.catalog ? ' (catalog ad, copy is a product template)' : ''} | live ${ad.days} days | ${ad.copies} copies | ${media.length ? 'media attached below' : 'media could not be loaded, judge from the copy only'}
Primary text: """${clip(ad.body, 1500)}"""
Headline: """${clip(ad.title, 200)}""" | Description: """${clip(ad.desc, 200)}""" | CTA button: ${ad.cta || 'none'} | Landing site: ${ad.domain || 'unknown'}` });
      for (const m of media) parts.push({ inlineData: { mimeType: m.mime, data: m.data } });
    }
    const res = await gemini(parts, AD_SCHEMA);
    if (res && Array.isArray(res.data)) {
      for (const row of res.data) if (row && row.id && batch.some((a) => a.id === String(row.id))) out[String(row.id)] = { ...row, id: String(row.id), model: res.model };
    } else if (!res && modelAt >= MODELS.length) { log('gemini: no model left for today'); break; }
    log('ai', Object.keys(out).length, 'of', ads.length);
    if (onBatch) await onBatch(out);
    await sleep(13000);   // free tier allows only a few requests a minute
  }
  return out;
}
async function analyseBrand(ads, ai) {
  const rows = ads.filter((a) => ai[a.id]).map((a) => ({ id: a.id, tier: a.tier, days: a.days, copies: a.copies, format: ai[a.id].format, hook: ai[a.id].hook, hookType: ai[a.id].hookType, angle: ai[a.id].angle, concept: ai[a.id].concept, offer: ai[a.id].offer, proof: ai[a.id].proof, objection: ai[a.id].objection }));
  if (rows.length < 3) return null;
  const counts = ads.reduce((m, a) => { m[a.format] = (m[a.format] || 0) + 1; return m; }, {});
  const parts = [{ text: RULES + `

Below are the breakdowns of this brand's top live ads (tier = Proven winner / Winner / Promising / Testing, judged by days live and copies, because Meta shows no spend). The brand has ${ads.length} live ads in all; format counts: ${JSON.stringify(counts)}.
Group the ads by ANGLE (merge angles that are the same reason to buy said differently) and count ads and winners per angle. Then say which angles the brand leans on heavily, which it only touches lightly, and which reasons to buy it is not using at all ("gaps"). Every gap must start with "Strategic hypothesis:" because it is not proven by the data. "hooks" = the 3 to 5 hook patterns it repeats. "formats", "offers", "proof" = one or two sentences each on what it relies on. "summary" = 2 to 3 sentences on what this brand is betting on in its ads right now.

${JSON.stringify(rows)}` }];
  const res = await gemini(parts, BRAND_SCHEMA);
  return res && res.data ? { ...res.data, model: res.model } : null;
}

// ---------- the run ----------
const newContext = (browser) => browser.newContext({ locale: 'en-US', viewport: { width: 1366, height: 900 } });
module.exports = { collect, libUrl, shape, parseQuery, pagesOf, matchScore, parseChunk, newContext };
if (require.main === module) (async () => {
  if (!ID || !KEY) { log('missing SPY_ID or DESK_SYNC_KEY'); process.exit(1); }
  const job = await api('/spy/job?id=' + encodeURIComponent(ID));
  if (!job || (!job.query && !job.pageId)) { log('no job found for this id'); process.exit(1); }
  const country = /^[A-Z]{2}$|^ALL$/.test(job.country || '') ? job.country : 'IN';
  const st = { id: ID, stage: 'opening', status: 'running', message: '', country, page: null, candidates: [], ads: [], ai: { ads: {}, brand: null, done: 0, total: 0, model: '' }, total: '' };
  const progress = (extra) => api('/spy/result', { id: ID, stage: st.stage, status: st.status, message: st.message, adCount: st.ads.length, ...extra });
  const save = () => api('/spy/result', st);
  await progress();

  // A plain Playwright browser: Scout does not hide that it is automated.
  const browser = await chromium.launch();
  const ctx = await newContext(browser);
  try {
    const t = job.pageId ? { pageId: String(job.pageId) } : parseQuery(job.query);
    let pageId = t.pageId || '';
    if (!pageId) {
      st.stage = 'finding'; await progress();
      const kw = await collect(ctx, libUrl({ country, q: t.term }), { max: 150, label: 'keyword' });
      if (kw.blocked) { st.status = 'blocked'; st.stage = 'done'; st.message = 'Facebook blocked the free server this time. Try again in 10 to 15 minutes.'; await save(); return; }
      const pages = pagesOf(shape(kw.raw)).map((p) => ({ ...p, match: matchScore(p, t) })).sort((a, b) => b.match - a.match || b.ads - a.ads);
      st.candidates = pages.slice(0, 8).map((p) => ({ id: p.id, name: p.name, ads: p.ads, match: p.match, pic: p.pic }));
      const best = pages[0];
      if (!best || best.match === 0) {
        st.status = 'notfound'; st.stage = 'done';
        st.message = pages.length ? 'No page matched this name exactly. Pick the right brand below.' : 'No live ads found for this search in this country.';
        await save(); return;
      }
      pageId = best.id;
    }
    st.stage = 'collecting'; await progress();
    const res = await collect(ctx, libUrl({ country, pageId }), { label: 'page', onProgress: (n) => progress({ adCount: n }) });
    if (res.blocked) { st.status = 'blocked'; st.stage = 'done'; st.message = 'Facebook blocked the free server this time. Try again in 10 to 15 minutes.'; await save(); return; }
    st.ads = shape(res.raw).filter((a) => !a.pageId || a.pageId === pageId);
    st.total = res.total; st.limited = !!res.limited;
    const first = st.ads[0] || {};
    st.page = { id: pageId, name: first.pageName || (st.candidates.find((c) => c.id === pageId) || {}).name || '', pic: first.pic || '', profileUrl: first.profileUrl || '', libraryUrl: libUrl({ country, pageId }) };
    if (!st.ads.length) { st.status = 'notfound'; st.stage = 'done'; st.message = 'This page has no live ads in this country right now.'; await save(); return; }
    log('ads kept', st.ads.length, 'tiers', JSON.stringify(st.ads.reduce((m, a) => { m[a.tier] = (m[a.tier] || 0) + 1; return m; }, {})));

    if (!GKEY) { st.stage = 'done'; st.status = 'done'; st.message = 'AI breakdown is off: add GEMINI_API_KEY to the repo secrets.'; await save(); return; }
    MODELS = pickModels(await listModels());
    log('gemini models to try', MODELS.length);
    const top = st.ads.filter((a) => a.active).slice(0, AI_TOP);
    st.stage = 'analysing'; st.ai.total = top.length; await save();
    st.ai.ads = await analyseAds(top, async (sofar) => { st.ai.ads = sofar; st.ai.done = Object.keys(sofar).length; await save(); });
    st.ai.done = Object.keys(st.ai.ads).length;
    st.ai.brand = await analyseBrand(st.ads, st.ai.ads);
    st.ai.model = (Object.values(st.ai.ads)[0] || {}).model || '';
    st.stage = 'done'; st.status = 'done';
    if (st.ai.done < top.length) st.message = `AI broke down ${st.ai.done} of ${top.length} top ads. Gemini's free limit for today may be used up; search again tomorrow for the rest.`;
    await save();
  } catch (e) {
    log('failed', String(e.message || e).slice(0, 200));
    st.status = 'error'; st.stage = 'done'; st.message = 'The search failed on the server. Try again; if it keeps failing, tell the team.';
    await save();
  } finally {
    await browser.close().catch(() => {});
  }
})();
