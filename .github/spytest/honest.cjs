// Runner check: does the plain (undisguised) Playwright browser still read the Ad Library?
// One keyword load and one page load; Scout stops at Meta's rate limit. Counts only in the log.
const { chromium } = require('playwright');
const S = require(process.argv[2]);
(async () => {
  const b = await chromium.launch();
  const ctx = await S.newContext(b);
  const kw = await S.collect(ctx, S.libUrl({ country: 'IN', q: 'mamaearth' }), { label: 'keyword' });
  const pages = S.pagesOf(S.shape(kw.raw)).map((p) => ({ ...p, match: S.matchScore(p, S.parseQuery('mamaearth')) })).sort((x, y) => y.match - x.match || y.ads - x.ads);
  console.log('RESULT keyword', JSON.stringify({ raw: kw.raw.length, blocked: kw.blocked, limited: kw.limited, total: kw.total, pages: pages.length }));
  if (pages[0]) {
    const pg = await S.collect(ctx, S.libUrl({ country: 'IN', pageId: pages[0].id }), { label: 'page' });
    console.log('RESULT page', JSON.stringify({ raw: pg.raw.length, grouped: S.shape(pg.raw).length, blocked: pg.blocked, limited: pg.limited, total: pg.total }));
  }
  await b.close();
})();
