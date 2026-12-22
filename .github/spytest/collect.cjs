// Runner check of spy/scrape.cjs collect(): how many ads a page view yields when scrolled.
// Counts only in the log (public repo).
process.env.SPY_DEBUG = '1';
const { chromium } = require('playwright');
const S = require(process.argv[2]);
(async () => {
  const b = await chromium.launch({ args: ['--disable-blink-features=AutomationControlled'] });
  const ctx = await b.newContext({ locale: 'en-US', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', viewport: { width: 1366, height: 900 } });
  const kw = await S.collect(ctx, S.libUrl({ country: 'IN', q: 'mamaearth' }), { max: 150, label: 'keyword' });
  const t = S.parseQuery('mamaearth');
  const pages = S.pagesOf(S.shape(kw.raw)).map((p) => ({ ...p, match: S.matchScore(p, t) })).sort((a, b) => b.match - a.match || b.ads - a.ads);
  console.log('pages', pages.slice(0, 5).map((p) => p.match + '/' + p.ads).join(' '));
  if (pages[0]) {
    const pg = await S.collect(ctx, S.libUrl({ country: 'IN', pageId: pages[0].id }), { max: 300, label: 'page' });
    const ads = S.shape(pg.raw);
    const tiers = ads.reduce((m, a) => { m[a.tier] = (m[a.tier] || 0) + 1; return m; }, {});
    const fm = ads.reduce((m, a) => { m[a.format] = (m[a.format] || 0) + 1; return m; }, {});
    console.log('RESULT raw', pg.raw.length, 'grouped', ads.length, 'total', pg.total, 'tiers', JSON.stringify(tiers), 'formats', JSON.stringify(fm), 'withVideoUrl', ads.filter((a) => a.video && (a.video.sd || a.video.hd)).length, 'withImage', ads.filter((a) => a.images.length).length);
  }
  await b.close();
})();
