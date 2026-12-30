// Garuda Health Check. Once a morning (and on demand) it looks at every active client and lists
// only what is wrong: a source that stopped updating, a stored number that no longer matches the
// platform, tracking or delivery trouble, and ad accounts that spend but are on no client.
//
// Read only. It writes one report document (health/latest) and nothing else: no client data is
// rewritten, no ad account is touched and no alert is sent. Numbers are fetched with the same
// functions the sync uses, so purchases are counted the way Garuda counts them (Berkowits'
// named pixel event included). That proves "stored = platform today"; it cannot prove that the
// counting rule itself is the column a media buyer looks at in Ads Manager.
import { dailyIdRange } from './db.js';
import { config, shopifyTokenFor } from './config.js';
import * as metaApi from './fetchers/meta.js';
import * as googleApi from './fetchers/google.js';
import * as shopifyApi from './fetchers/shopify.js';
import { doneUntil } from './verify.js';
import { addDays, todayStr, log, nowIso } from './util.js';

export const CHECK_DAYS = 7;
const STALE_HOURS = 26;            // a day and a bit: every source is pulled at least daily
const RUPEE = 1;                   // spend and sales must agree to within one unit of currency
const SOURCE = { meta: 'Meta', google: 'Google', shopify: 'Shopify' };
// Signals that mean something is broken. Pacing and target misses belong to the task list, not here.
const BROKEN = new Set(['no-spend', 'checkout-stuck', 'tracking-drop', 'orders-drop', 'leads-drop']);

const money = (v, cur) => {
  try { return new Intl.NumberFormat(cur === 'INR' || !cur ? 'en-IN' : 'en-US', { style: 'currency', currency: cur || 'INR', minimumFractionDigits: 2 }).format(v || 0); }
  catch { return `${cur} ${(v || 0).toFixed(2)}`; }
};
const num = (v) => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(v || 0);
const day = (d) => new Date(d + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const when = (iso) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
const short = (e) => String((e && e.message) || e || '').replace(/access_token=[^&\s"]+/g, 'access_token=…').replace(/\s+/g, ' ').slice(0, 160);

const FIELDS = {
  meta: [['spend', 'spend', true], ['purchases', 'purchases', false], ['revenue', 'sales value', true], ['leads', 'leads', false]],
  google: [['spend', 'spend', true], ['purchases', 'purchases', false], ['revenue', 'sales value', true], ['leads', 'leads', false]],
  shopify: [['orders', 'orders', false], ['netSales', 'net sales', true], ['totalSales', 'total sales', true]],
};

// Compares stored day rows with the platform's rows, field by field. For a client page that shows
// only one segment of an account (Berkowits), the segment's own figures are what get compared.
export function compareDays(platform, stored, live, { since, until, currency, side = '' }) {
  const view = (r) => {
    if (!r) return {};
    if (!side || platform === 'shopify') return r;
    const g = r.seg || {};
    if (side === 'seg') return g;
    const out = {}; for (const [f] of FIELDS[platform]) out[f] = (r[f] || 0) - (g[f] || 0);
    return out;
  };
  const by = (rows) => Object.fromEntries(rows.map((r) => [r.date, r]));
  const s = by(stored), t = by(live);
  const out = [];
  for (const [field, label, isMoney] of FIELDS[platform]) {
    const days = []; let have = 0, real = 0;
    for (let d = since; d <= until; d = addDays(d, 1)) {
      const a = view(s[d])[field] || 0, b = view(t[d])[field] || 0;
      have += a; real += b;
      // Total sales is only compared once it has been stored for that day.
      if (field === 'totalSales' && !a) continue;
      if (Math.abs(a - b) > (isMoney ? RUPEE : 0.01)) days.push({ d, a, b });
    }
    if (!days.length) continue;
    const show = (v) => (isMoney ? money(v, currency) : num(v));
    const first = days[0];
    // Spend and order counts should never drift. Conversions and sales value are restated by the
    // platforms for days after the fact, so those are a "look", not a "fix now".
    const level = field === 'spend' || (platform === 'shopify' && field === 'orders') ? 'red' : 'amber';
    out.push({
      level, area: 'numbers',
      text: `${SOURCE[platform]} ${label} does not match on ${days.length} day${days.length > 1 ? 's' : ''}. ${day(first.d)}: Garuda ${show(first.a)}, ${SOURCE[platform]} ${show(first.b)}.`
        + (days.length > 1 && field !== 'totalSales' ? ` ${day(since)} to ${day(until)} total: Garuda ${show(have)}, ${SOURCE[platform]} ${show(real)}.` : ''),
    });
  }
  return out;
}

export function syncItems(client, sync, now = Date.now()) {
  const out = [];
  for (const src of ['meta', 'google', 'shopify']) {
    const on = src === 'shopify' ? client.accounts?.shopify?.shop : client.accounts?.[src];
    if (!on) continue;
    const v = (sync || {})[src];
    if (!v || !v.at) { out.push({ level: 'amber', area: 'update', text: `${SOURCE[src]} is connected but has never synced.` }); continue; }
    if (v.ok === false) out.push({ level: v.mode === 'waiting' ? 'amber' : 'red', area: 'update', text: `${SOURCE[src]} is not updating: ${short(v.error) || 'unknown error'} (last try ${when(v.at)}).` });
    else if (now - new Date(v.at).getTime() > STALE_HOURS * 3600000) out.push({ level: 'red', area: 'update', text: `${SOURCE[src]} has not updated since ${when(v.at)}.` });
  }
  return out;
}

const localDay = (at, tz) => new Date(at).toLocaleDateString('en-CA', { timeZone: tz });
const localHour = (at, tz) => Number(new Date(at).toLocaleString('en-US', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }));

// The last day that was already over, by a few hours, when this source was last read. An account on
// US time is still spending on "yesterday" until the afternoon here, so a sync from the morning
// holds only part of that day and must not be compared with the finished number.
const SETTLE_HOURS = 3;
export const settledDay = (syncAt, tz) => addDays(localDay(new Date(syncAt).getTime() - SETTLE_HOURS * 3600000, tz), -1);

// "No spend today" only means something once the ad account's own day is well under way and is the
// same date as the desk's. Otherwise it is just an account whose day has not started yet.
const dayUnderWay = (at, tz) => localDay(at, tz) === localDay(at, config.tz) && localHour(at, tz) >= 10;

export function signalItems(doc, now = Date.now(), { tz = config.tz, sync = {} } = {}) {
  if (!doc || !doc.computedAt || now - new Date(doc.computedAt).getTime() > STALE_HOURS * 3600000) return [];
  // With an ad source not updating, orders look unattributed. That is the sync, not the pixel.
  const adsBroken = sync.meta?.ok === false || sync.google?.ok === false;
  return (doc.items || []).filter((i) => BROKEN.has(i.type))
    .filter((i) => !(i.type === 'no-spend' && !dayUnderWay(doc.computedAt, tz)))
    .filter((i) => !(i.type === 'tracking-drop' && adsBroken))
    .map((i) => ({ level: i.severity === 'critical' ? 'red' : 'amber', area: 'tracking', text: i.message }));
}

export function rank(items, notChecked) {
  if (items.some((i) => i.level === 'red')) return 'red';
  if (items.length) return 'amber';
  return notChecked.length ? 'unchecked' : 'ok';
}

async function accountTz(store, c) {
  if (c.tz) return c.tz;
  try { const tz = (await store.get('entities', c.id))?.account?.timezone; if (tz) { localDay(Date.now(), tz); return tz; } }
  catch { /* unknown or unreadable: use the desk's */ }
  return config.tz;
}

async function checkClient(store, c, deps) {
  const { meta, google, shopify } = deps;
  const items = [], notChecked = [], checked = [];
  const tz = await accountTz(store, c);
  let sync = {};
  try {
    sync = (await store.get('syncs', c.id)) || {};
    items.push(...syncItems(c, sync));
    items.push(...signalItems(await store.get('signals', c.id), Date.now(), { tz, sync }));
  } catch (e) { notChecked.push(`Sync status (${short(e)})`); }

  const ended = await doneUntil(store, c, addDays(todayStr(), -1));
  // Each source is compared only up to the last day its own latest sync could have read in full.
  const lastDay = (src) => { const at = sync[src]?.at; if (!at) return ended; const d = settledDay(at, tz); return d < ended ? d : ended; };
  const range = (src) => { const until = lastDay(src); return { since: addDays(until, -(CHECK_DAYS - 1)), until }; };
  const side = c.segment && ['seg', 'other'].includes(c.segment.only) ? c.segment.only : '';
  const sources = [];
  if (c.accounts?.meta) sources.push(['meta', (r) => meta.fetchDailyLight(c, r.since, r.until)]);
  if (c.accounts?.google) sources.push(['google', (r) => google.fetchDaily(c, r.since, r.until)]);
  if (c.accounts?.shopify?.shop && shopifyTokenFor(c)) {
    sources.push(['shopify', async (r) => {
      const truth = await shopify.salesByDay(c, r.since, r.until);
      return truth ? Object.entries(truth).map(([date, v]) => ({ date, ...v })) : null;
    }]);
  }
  const done = (extra = {}) => ({ items, notChecked, checked, tz, since: '', until: ended, ...extra });
  if (!sources.length) return done({ since: addDays(ended, -(CHECK_DAYS - 1)) });
  const ranges = Object.fromEntries(sources.map(([src]) => [src, range(src)]));
  const all = Object.values(ranges);
  const since = all.map((r) => r.since).sort()[0];
  const until = all.map((r) => r.until).sort().at(-1);
  let rows = [];
  try { rows = (await store.list('daily', dailyIdRange(c.id, since, until))).filter((r) => r.clientId === c.id); }
  catch (e) { notChecked.push(`Stored numbers (${short(e)})`); return done({ since, until }); }
  for (const [platform, fetchLive] of sources) {
    const r = ranges[platform];
    try {
      const live = await fetchLive(r);
      if (!live) { notChecked.push(`${SOURCE[platform]} (reports not available for this store)`); continue; }
      items.push(...compareDays(platform, rows.filter((x) => x.platform === platform), live, { ...r, currency: c.currency, side: platform === 'shopify' ? '' : side }));
      checked.push(platform);
    } catch (e) {
      notChecked.push(`${SOURCE[platform]} (${short(e)})`);
      log(`checkup ${c.id}/${platform}: could not check (${short(e)})`);
    }
  }
  // The dates shown are the ones every compared source covers.
  const used = (checked.length ? checked : Object.keys(ranges)).map((p) => ranges[p]);
  return done({ since: used.map((x) => x.since).sort().at(-1), until: used.map((x) => x.until).sort()[0] });
}

// Accounts that are spending but belong to no client on Garuda, so a new or forgotten brand shows up.
async function unlistedAccounts(clients, deps) {
  const { meta, google } = deps;
  const found = [], notChecked = [];
  const used = (k) => new Set(clients.flatMap((c) => String(c.accounts?.[k] || '').split(/[\s,]+/).map((x) => x.replace(/^act_/, '').replace(/-/g, '')).filter(Boolean)));
  try {
    const have = used('meta');
    for (const a of await meta.listAccountsSpend()) {
      if (a.spend > 0 && !have.has(a.id)) found.push({ platform: 'Meta', id: a.id, name: a.name || a.id, spend: money(a.spend, a.currency), period: 'last 7 days' });
    }
  } catch (e) { notChecked.push(`Meta account list (${short(e)})`); }
  try {
    const have = used('google');
    for (const a of await google.listAccounts()) {
      if (a.manager || have.has(String(a.id))) continue;
      const cost = await google.recentSpend(a.id).catch(() => 0);
      // The amount is in the account's own currency, which this list does not carry.
      if (cost >= 1000) found.push({ platform: 'Google', id: String(a.id), name: a.descriptiveName || String(a.id), spend: num(Math.round(cost)), period: 'last 30 days, account currency' });
    }
  } catch (e) { notChecked.push(`Google account list (${short(e)})`); }
  return { found, notChecked };
}

const ORDER = { red: 0, amber: 1, unchecked: 2, ok: 3 };

export async function runCheckup(store, clients, deps = { meta: metaApi, google: googleApi, shopify: shopifyApi }) {
  const started = Date.now();
  const list = clients.filter((c) => c.active !== false && !c.sample);
  const rows = [];
  for (const c of list) {
    let r;
    try { r = await checkClient(store, c, deps); }
    catch (e) { r = { items: [], notChecked: [`Whole client (${short(e)})`], checked: [] }; }
    r.items.sort((a, b) => ORDER[a.level] - ORDER[b.level]);
    rows.push({ id: c.id, name: c.name, status: rank(r.items, r.notChecked), items: r.items.slice(0, 12), notChecked: r.notChecked, checked: r.checked, since: r.since || '', until: r.until || '', tz: r.tz || '' });
  }
  rows.sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.items.filter((i) => i.level === 'red').length - a.items.filter((i) => i.level === 'red').length || a.name.localeCompare(b.name));
  const unlisted = await unlistedAccounts(clients, deps);
  const summary = { red: 0, amber: 0, unchecked: 0, ok: 0, clients: rows.length, unlisted: unlisted.found.length };
  for (const r of rows) summary[r.status]++;
  const report = { at: nowIso(), tookSec: Math.round((Date.now() - started) / 1000), days: CHECK_DAYS, summary, clients: rows, unlisted: unlisted.found, unlistedNotChecked: unlisted.notChecked };
  await store.set('health', 'latest', report);
  log(`checkup: ${summary.red} to fix, ${summary.amber} to look at, ${summary.ok} fine, ${summary.unchecked} not checked, ${summary.unlisted} unlisted account(s), ${report.tookSec}s`);
  return report;
}
