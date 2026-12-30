// Change log: who changed what in a client's ad accounts, so the dashboard can mark it on the graphs.
// Read only. Meta: the account's activity log. Google: change_event, which only goes back 30 days.
import * as meta from './fetchers/meta.js';
import * as google from './fetchers/google.js';
import { config } from './config.js';
import { addDays, log, todayStr } from './util.js';

const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');
const words = (s) => String(s || '').toLowerCase().replace(/_/g, ' ');

/* ---------- Meta ---------- */

// Billing, delivery, review and audience-refresh rows are the platform talking to itself.
const META_SKIP = /billing|payment|delivery|review|audience|pixel|catalog|report|image|video|user|draft|rule|account_add|account_remove/i;
export function metaKind(type) {
  const t = String(type || '');
  if (!t || META_SKIP.test(t)) return null;
  if (/budget|spend_cap|spend_limit/i.test(t)) return 'budget';
  if (/run_status/i.test(t)) return 'status';
  if (/^create_(campaign|ad_set|adset|ad$|ad_creative)/i.test(t)) return 'new';
  if (/bid|optimi[sz]ation/i.test(t)) return 'bid';
  if (/target/i.test(t)) return 'audience';
  if (/creative/i.test(t)) return 'creative';
  if (/schedule|duration|update_campaign_name|update_ad_set_name|update_ad_name/i.test(t)) return 'edit';
  return null;
}

// extra_data is a JSON string whose old_value / new_value are sometimes wrapped one level deeper.
function unwrap(v, key) {
  for (let i = 0; i < 3 && v && typeof v === 'object'; i++) v = v[key] ?? v.value ?? v.amount ?? null;
  return v === null || typeof v === 'object' ? '' : v;
}
export function metaValues(extra) {
  let x = extra;
  if (typeof x === 'string') { try { x = JSON.parse(x); } catch { return { from: '', to: '' }; } }
  if (!x || typeof x !== 'object') return { from: '', to: '' };
  return { from: unwrap(x.old_value, 'old_value'), to: unwrap(x.new_value, 'new_value') };
}

// Meta stamps events in UTC; the graphs run on the ad account's own days.
export function localStamp(at, tz = config.tz) {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return { date: '', time: '' };
  const opt = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  let p;
  try { p = new Intl.DateTimeFormat('en-GB', { ...opt, timeZone: tz || config.tz }).formatToParts(d); }
  catch { p = new Intl.DateTimeFormat('en-GB', { ...opt, timeZone: config.tz }).formatToParts(d); }
  const x = Object.fromEntries(p.map((v) => [v.type, v.value]));
  return { date: `${x.year}-${x.month}-${x.day}`, time: `${x.hour}:${x.minute}` };
}

export function metaItem(a, tz) {
  const kind = metaKind(a.event_type);
  if (!kind) return null;
  let { from, to } = metaValues(a.extra_data);
  // Moves into and out of review are Meta's own, not somebody's decision.
  if (kind === 'status' && /pending|review|process/i.test(`${from} ${to}`)) return null;
  // Budgets come in the smallest unit of the currency (paise, cents).
  const money = kind === 'budget' && Number(from) >= 0 && Number(to) > 0 && from !== '' && to !== '';
  if (money) { from = Number(from) / 100; to = Number(to) / 100; }
  const label = a.translated_event_type || cap(words(a.event_type));
  const simple = (v) => (typeof v === 'number' || /^[\w %.,-]{1,40}$/.test(String(v)) ? v : '');
  const item = { ...localStamp(a.event_time, tz), platform: 'meta', kind, what: label, name: String(a.object_name || '').slice(0, 120), who: String(a.actor_name || '').slice(0, 60) };
  if (money) { item.from = from; item.to = to; item.money = true; }
  else if (kind !== 'new' && simple(to) !== '') { item.from = simple(from); item.to = simple(to); }
  return item;
}

/* ---------- Google ---------- */

const RES = { CAMPAIGN: 'campaign', CAMPAIGN_BUDGET: 'budget', AD_GROUP: 'ad group', AD_GROUP_AD: 'ad', AD: 'ad', AD_GROUP_CRITERION: 'keyword or audience', CAMPAIGN_CRITERION: 'campaign targeting', AD_GROUP_BID_MODIFIER: 'bid adjustment', ASSET: 'asset', CAMPAIGN_ASSET: 'campaign asset', AD_GROUP_ASSET: 'ad group asset', CUSTOMER_ASSET: 'account asset', ASSET_GROUP: 'asset group', ASSET_GROUP_ASSET: 'asset group asset' };
const RES_KEY = { CAMPAIGN: 'campaign', CAMPAIGN_BUDGET: 'campaignBudget', AD_GROUP: 'adGroup', AD_GROUP_AD: 'adGroupAd' };

export function googleItem(e) {
  const type = e.changeResourceType, op = e.resourceChangeOperation;
  if (!RES[type]) return null;
  const changed = String(e.changedFields?.paths || e.changedFields || '');
  const key = RES_KEY[type];
  const old = (key && e.oldResource?.[key]) || {}, neu = (key && e.newResource?.[key]) || {};
  let kind = 'edit', from, to, money = false;
  if (type === 'CAMPAIGN_BUDGET') {
    kind = 'budget';
    if (neu.amountMicros !== undefined) { to = Number(neu.amountMicros) / 1e6; from = old.amountMicros !== undefined ? Number(old.amountMicros) / 1e6 : ''; money = true; }
  } else if (op !== 'UPDATE' && /CRITERION/.test(type)) kind = 'audience';
  else if (op === 'CREATE') kind = 'new';
  else if (/(^|[,.])status\b/.test(changed)) { kind = 'status'; from = cap(words(old.status)); to = cap(words(neu.status)); }
  else if (/bid|target_?(cpa|roas)|maximize/i.test(changed)) kind = 'bid';
  else if (/CRITERION/.test(type)) kind = 'audience';
  else if (type === 'AD_GROUP_AD' || type === 'AD' || /ASSET/.test(type)) kind = 'creative';
  const verb = op === 'CREATE' ? 'added' : op === 'REMOVE' ? 'removed' : 'changed';
  const when = String(e.changeDateTime || '');
  const item = { date: when.slice(0, 10), time: when.slice(11, 16), platform: 'google', kind, what: `${cap(RES[type])} ${kind === 'status' ? 'status changed' : verb}`, name: String(e.campaignName || '').slice(0, 120), who: String(e.userEmail || '').split('@')[0].slice(0, 60) };
  if (to !== undefined && to !== '') { item.from = from; item.to = to; if (money) item.money = true; }
  return item;
}

// Forty keywords added in one sitting is one decision, so it reads as one line.
export function fold(items) {
  const groups = new Map();
  for (const it of items) {
    const k = [it.date, it.platform, it.kind, it.what, it.who, it.kind === 'budget' || it.kind === 'status' ? it.name : ''].join('|');
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  const out = [];
  for (const g of groups.values()) {
    if (g.length <= 3 || g[0].kind === 'budget') { out.push(...g); continue; }
    const names = [...new Set(g.map((x) => x.name).filter(Boolean))];
    const { from, to, money, ...first } = g[0];
    out.push({ ...first, count: g.length, name: names.length <= 1 ? names[0] || '' : `${names[0]} and ${names.length - 1} more` });
  }
  const stamp = (x) => `${x.date} ${x.time || ''}`;
  return out.sort((a, b) => stamp(b).localeCompare(stamp(a)));
}

/* ---------- one client ---------- */

const shortError = (e) => String(e?.message || e).replace(/access_token=[^&\s]+/g, 'access_token=…').slice(0, 160);

export async function changesFor(client, { tz, deps = { meta: meta.fetchActivities, google: google.fetchChanges } } = {}) {
  const today = todayStr();
  const since = addDays(today, -29);
  const items = [], errors = {};
  if (client.accounts?.meta) {
    try { for (const a of await deps.meta(client, since, today)) { const it = metaItem(a, tz); if (it) items.push(it); } }
    catch (e) { errors.meta = shortError(e); log(`changes meta ${client.id}: ${errors.meta}`); }
  }
  if (client.accounts?.google) {
    try { for (const e of await deps.google(client, since, today)) { const it = googleItem(e); if (it) items.push(it); } }
    catch (e) { errors.google = shortError(e); log(`changes google ${client.id}: ${errors.google}`); }
  }
  return { since, until: today, items: fold(items).slice(0, 400), errors };
}

// A page that is reloaded a few times must not ask the ad platforms a few times.
const cache = new Map();
export async function cachedChanges(client, { tz, ttl = 30 * 60 * 1000 } = {}) {
  const hit = cache.get(client.id);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = changesFor(client, { tz }).then((v) => {
    if (Object.keys(v.errors).length) setTimeout(() => cache.delete(client.id), 2 * 60 * 1000).unref?.();
    return { ...v, checkedAt: new Date().toISOString() };
  });
  cache.set(client.id, { at: Date.now(), value });
  value.catch(() => cache.delete(client.id));
  return value;
}
