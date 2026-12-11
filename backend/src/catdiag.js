// Diagnostic for the "Spend and sales by category" table: where each rupee of a client's ad spend
// lands (ad set name, ad name, catalog product mix, campaign name, untagged) over a date range,
// set beside the platform's own daily totals so gaps show. Same rules as the dashboard table.
import { dailyIdRange } from './db.js';
import { catOf, UNTAGGED } from './categories.js';

export async function catDiag(store, client, since, until) {
  const inW = (d) => d >= since && d <= until;
  const ent = (await store.get('entities', client.id)) || {};
  const rows = (await store.list('daily', dailyIdRange(client.id, since, until))).filter((r) => r.clientId === client.id && inW(r.date));
  const sum = (o) => Object.entries(o || {}).reduce((a, [d, t]) => a + (inW(d) ? ((t || [])[0] || 0) : 0), 0);
  const r0 = (v) => Math.round(v || 0);
  const out = { since, until, meta: {}, google: {}, shopify: {}, untaggedSets: [], untaggedCamps: [], googleUntagged: [] };

  // Meta
  const mRows = rows.filter((r) => r.platform === 'meta');
  const catx = {}; mRows.forEach((r) => { if (r.catx) catx[r.date] = r.catx; });
  const m = { dailyTotal: r0(mRows.reduce((a, r) => a + (r.spend || 0), 0)), days: mRows.length, catxDays: Object.values(catx).filter((x) => Object.keys(x).length).length, byAdset: 0, byAd: 0, byCatalog: 0, byCampaign: 0, untagged: 0, cats: {} };
  const add = (k, v) => { m.cats[k] = (m.cats[k] || 0) + v; };
  const sets = ent.adsets || [], ads = ent.ads || [], camps = (ent.campaigns || []).filter((c) => c.platform === 'meta');
  const campName = {}; camps.forEach((c) => { campName[c.id] = c.name; });
  const setCamp = new Set(); const unt = {};
  for (const st of sets) {
    setCamp.add(st.campaignId);
    const tot = sum(st.days); if (!tot) continue;
    const k = catOf(client, st.name);
    if (k) { m.byAdset += tot; add(k, tot); continue; }
    const left = {}; for (const d in st.days || {}) if (inW(d)) left[d] = (st.days[d] || [])[0] || 0;
    for (const a of ads.filter((x) => x.adsetId === st.id)) { const ka = catOf(client, a.name); if (!ka) continue; for (const d in a.days || {}) if (inW(d) && left[d] != null) { const v = (a.days[d] || [])[0] || 0; m.byAd += v; add(ka, v); left[d] -= v; } }
    for (const d in left) { const x = (catx[d] || {})[st.id]; if (!x) continue; const base = Math.max(0, left[d]); for (const kc in x) { const take = Math.min(base * (x[kc] || 0), Math.max(0, left[d])); if (take <= 0) continue; m.byCatalog += take; add(kc, take); left[d] -= take; } }
    const rest = Object.values(left).reduce((a, v) => a + Math.max(0, v), 0);
    const kc = catOf(client, st.campaignName || campName[st.campaignId]);
    if (kc) { m.byCampaign += rest; add(kc, rest); } else if (rest > 0) { m.untagged += rest; add(UNTAGGED, rest); unt[st.name] = (unt[st.name] || 0) + rest; }
  }
  const campOnly = {};
  for (const c of camps) { if (setCamp.has(c.id)) continue; const v = sum(c.days); if (!v) continue; const k = catOf(client, c.name) || UNTAGGED; add(k, v); if (k === UNTAGGED) { m.untagged += v; campOnly[c.name] = (campOnly[c.name] || 0) + v; } else m.byCampaign += v; }
  m.treeTotal = r0(m.byAdset + m.byAd + m.byCatalog + m.byCampaign + m.untagged);
  for (const k of ['byAdset', 'byAd', 'byCatalog', 'byCampaign', 'untagged']) m[k] = r0(m[k]);
  for (const k in m.cats) m.cats[k] = r0(m.cats[k]);
  m.setsInTree = sets.length; m.entitiesAt = ent.entitiesAt || null; m.updatedAt = ent.updatedAt || null;
  m.treeLastDay = sets.reduce((a, s) => Object.keys(s.days || {}).reduce((b, d) => (d > b ? d : b), a), '');
  out.meta = m;
  out.untaggedSets = Object.entries(unt).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([n, v]) => [n, r0(v)]);
  out.untaggedCamps = Object.entries(campOnly).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([n, v]) => [n, r0(v)]);
  // Catalog products Meta could not tie to a category
  const xd = {}; mRows.forEach((r) => { for (const [k, o] of Object.entries(r.catxd || {})) for (const [l, v] of Object.entries(o)) { const key = k + ' | ' + l; xd[key] = (xd[key] || 0) + (v || 0); } });
  out.catalogDetail = Object.entries(xd).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([n, v]) => [n, r0(v)]);

  // Google
  const gRows = rows.filter((r) => r.platform === 'google');
  const g = { dailyTotal: r0(gRows.reduce((a, r) => a + (r.spend || 0), 0)), days: gRows.length, daysWithCats: gRows.filter((r) => r.cats).length, cats: {} };
  gRows.forEach((r) => { for (const [k, v] of Object.entries(r.cats || {})) g.cats[k] = (g.cats[k] || 0) + (v || 0); });
  g.catsTotal = r0(Object.values(g.cats).reduce((a, v) => a + v, 0)); for (const k in g.cats) g.cats[k] = r0(g.cats[k]);
  out.google = g;
  const gd = {}; gRows.forEach((r) => { for (const [k, o] of Object.entries(r.catd || {})) for (const [l, v] of Object.entries(o)) { const key = k + ' | ' + l; gd[key] = (gd[key] || 0) + (Array.isArray(v) ? v[1] : v || 0); } });
  out.googleUntagged = Object.entries(gd).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([n, v]) => [n, r0(v)]);

  // Shopify
  const sRows = rows.filter((r) => r.platform === 'shopify');
  const s = { orders: sRows.reduce((a, r) => a + (r.orders || 0), 0), revenue: r0(sRows.reduce((a, r) => a + (r.revenue || 0), 0)), days: sRows.length, daysWithCats: sRows.filter((r) => r.cats).length, cats: {} };
  sRows.forEach((r) => { for (const [k, t] of Object.entries(r.cats || {})) { const c = (s.cats[k] = s.cats[k] || [0, 0, 0]); c[0] += t[0] || 0; c[1] += t[1] || 0; c[2] += t[2] || 0; } });
  for (const k in s.cats) s.cats[k] = s.cats[k].map(r0);
  out.shopify = s;
  const sd = {}; sRows.forEach((r) => { for (const [k, o] of Object.entries(r.catd || {})) for (const [l, v] of Object.entries(o)) { const key = k + ' | ' + l; sd[key] = (sd[key] || 0) + (Array.isArray(v) ? v[1] : v || 0); } });
  out.shopifyUntagged = Object.entries(sd).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([n, v]) => [n, r0(v)]);
  return out;
}
