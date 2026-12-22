// Feasibility check: can a free GitHub runner read the public Meta Ad Library?
// Prints counts and the shape of one ad only (no ad text), so the public log stays small.
const { chromium } = require('playwright');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
function walk(o, found, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 40) return;
  if (Array.isArray(o)) { for (const x of o) walk(x, found, depth + 1); return; }
  if (o.ad_archive_id && (o.snapshot || o.start_date)) { found.set(String(o.ad_archive_id), o); }
  for (const k in o) walk(o[k], found, depth + 1);
}
function shape(o, d = 0) {
  if (o == null) return null;
  if (Array.isArray(o)) return o.length ? [shape(o[0], d + 1), `len ${o.length}`] : [];
  if (typeof o === 'object') { if (d > 3) return '{...}'; const r = {}; for (const k of Object.keys(o)) r[k] = shape(o[k], d + 1); return r; }
  if (typeof o === 'string') return 'str' + o.length;
  return typeof o;
}
async function grabPage(ctx, url, label) {
  const p = await ctx.newPage(); const ads = new Map(); let gql = 0, gqlAds = 0;
  p.on('response', async (r) => {
    if (!r.url().includes('/api/graphql')) return; gql++;
    try { const t = await r.text(); for (const line of t.split('\n')) { try { const before = ads.size; walk(JSON.parse(line), ads); gqlAds += ads.size - before; } catch {} } } catch {}
  });
  const t0 = Date.now();
  await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log(label, 'goto error', String(e).slice(0, 120)));
  await p.waitForTimeout(6000);
  const scripts = await p.$$eval('script', (s) => s.map((x) => x.textContent || '').filter((t) => t.includes('ad_archive_id'))).catch(() => []);
  let fromHtml = 0;
  for (const s of scripts) { const before = ads.size; try { walk(JSON.parse(s), ads); } catch { /* not pure JSON */ const m = s.match(/\{"require":.*\}/s); if (m) { try { walk(JSON.parse(m[0]), ads); } catch {} } } fromHtml += ads.size - before; }
  for (let i = 0; i < 6; i++) { await p.mouse.wheel(0, 5000); await p.waitForTimeout(2500); }
  const body = await p.evaluate(() => document.body ? document.body.innerText.slice(0, 400) : '').catch(() => '');
  const countText = (body.match(/~?[\d,]+ results?/i) || [''])[0];
  console.log(JSON.stringify({ label, finalUrl: p.url().slice(0, 140), title: await p.title(), loginWall: /log in to|log into|you must log in/i.test(body), countText, scriptsWithAds: scripts.length, fromHtml, gql, gqlAds, ads: ads.size, secs: Math.round((Date.now() - t0) / 1000) }));
  await p.screenshot({ path: `${label}.png`, fullPage: false }).catch(() => {});
  await p.close();
  return ads;
}
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ locale: 'en-US', userAgent: UA, viewport: { width: 1366, height: 900 } });
  const kw = await grabPage(ctx, 'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=IN&is_targeted_country=false&media_type=all&q=mamaearth&search_type=keyword_unordered', 'keyword');
  const list = [...kw.values()];
  if (list[0]) console.log('SHAPE', JSON.stringify(shape(list[0])));
  const pages = {}; for (const a of list) pages[a.page_id] = (pages[a.page_id] || 0) + 1;
  const top = Object.entries(pages).sort((a, b) => b[1] - a[1])[0];
  console.log('pages', Object.keys(pages).length, 'top page ads', top && top[1]);
  const fields = (a) => ({ start: a.start_date, end: a.end_date, active: a.is_active, copies: a.collation_count, fmt: a.snapshot && a.snapshot.display_format, imgs: a.snapshot && (a.snapshot.images || []).length, vids: a.snapshot && (a.snapshot.videos || []).length, cards: a.snapshot && (a.snapshot.cards || []).length, hasLink: !!(a.snapshot && a.snapshot.link_url), hasBody: !!(a.snapshot && a.snapshot.body && a.snapshot.body.text), platforms: a.publisher_platform });
  console.log('SAMPLES', JSON.stringify(list.slice(0, 5).map(fields)));
  if (top) {
    const pg = await grabPage(ctx, `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=IN&is_targeted_country=false&media_type=all&search_type=page&view_all_page_id=${top[0]}`, 'page');
    console.log('page view ads', pg.size);
  }
  await b.close();
})();
