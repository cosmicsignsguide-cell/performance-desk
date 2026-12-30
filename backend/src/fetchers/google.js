// Google Ads API fetcher (REST, GAQL). Read-only.
// Needs: developer token (Basic access), OAuth client id/secret + refresh token for a Google account
// that is a user on the MCC, the MCC id as login customer id, and the client's customer id in clients.json.

import { catOf, UNTAGGED, addDetail, trimDetail } from '../categories.js';
import { config } from '../config.js';
import { fetchJson, emptyDaily, log, num, nowIso, round, addDays } from '../util.js';

let cachedToken = null; // {token, exp}
export const ENTITY_DAYS = 60; // campaigns only: two months of per-day history (was 95)

export async function accessToken() {
  if (cachedToken && cachedToken.exp > Date.now() + 60000) return cachedToken.token;
  const body = await fetchJson('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: config.google.clientId, client_secret: config.google.clientSecret, refresh_token: config.google.refreshToken, grant_type: 'refresh_token' }),
  }, { retries: 1, label: 'google-oauth' });
  cachedToken = { token: body.access_token, exp: Date.now() + (body.expires_in || 3600) * 1000 };
  return cachedToken.token;
}

export async function gaql(customerId, query) {
  const token = await accessToken();
  const url = `https://googleads.googleapis.com/${config.google.apiVersion}/customers/${customerId}/googleAds:searchStream`;
  const headers = { Authorization: `Bearer ${token}`, 'developer-token': config.google.developerToken, 'Content-Type': 'application/json' };
  if (config.google.loginCustomerId) headers['login-customer-id'] = config.google.loginCustomerId;
  const body = await fetchJson(url, { method: 'POST', headers, body: JSON.stringify({ query }) }, { label: 'google-ads' });
  const chunks = Array.isArray(body) ? body : [body];   // searchStream returns an array of chunks with results[]
  return chunks.flatMap((c) => c.results || []);
}

const micros = (v) => num(v) / 1e6;
const DAY_METRICS = ['costMicros', 'impressions', 'clicks', 'conversions', 'conversionsValue', 'conversionsByConversionDate', 'conversionsValueByConversionDate'];

// A client with a segment on Google gets, on every day row, the share of that day that belongs to
// the matching campaigns (row.seg), so the dashboard can show All, the segment, or the rest.
const segText = (client) => { const m = client.segment?.match?.google; return m && m !== '*' ? String(m).toLowerCase() : ''; };
const SEG_METRICS = ['costMicros', 'impressions', 'clicks', 'conversions', 'conversionsValue', 'conversionsByConversionDate', 'conversionsValueByConversionDate'];

// googleAdsColumns (Berkowits Products): sales and orders exactly as the Google Ads screen shows them,
// the "Conv. value" and "Conversions" columns (by click time, two decimals). Without it, sales come
// from "Conv. value (by conv. time)" and order counts are whole numbers, as before.
const salesValue = (client, m) => round(num(client.googleAdsColumns ? m.conversionsValue : m.conversionsValueByConversionDate));
const orderCount = (client, v) => (client.googleAdsColumns ? round(num(v), 2) : Math.round(num(v)));

// opts.light (the page-open refresh): totals and segment only; the funnel and the category split
// are left to the hourly sync, and the stored ones are kept.
export async function fetchDaily(client, since, until, opts = {}) {
  const light = !!opts.light;
  const rows = await gaql(client.accounts.google, `
    SELECT segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value,
           metrics.conversions_by_conversion_date, metrics.conversions_value_by_conversion_date
    FROM customer WHERE segments.date BETWEEN '${since}' AND '${until}'`);
  const segByDay = {};
  if (segText(client)) {
    const camp = await gaql(client.accounts.google, `
      SELECT campaign.name, campaign.advertising_channel_type, segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value,
             metrics.conversions_by_conversion_date, metrics.conversions_value_by_conversion_date
      FROM campaign WHERE segments.date BETWEEN '${since}' AND '${until}'`);
    const ex = (client.segment?.excludeChannels || []).map((x) => String(x).toUpperCase());
    for (const r of camp) {
      if (!String(r.campaign?.name || '').toLowerCase().includes(segText(client))) continue;
      if (ex.includes(String(r.campaign?.advertisingChannelType || '').toUpperCase())) continue;
      const d = (segByDay[r.segments.date] = segByDay[r.segments.date] || {});
      for (const k of SEG_METRICS) d[k] = num(d[k]) + num(r.metrics[k]);
    }
  }
  const isE = client.type !== 'lead';
  const funnel = isE && !light ? await funnelByDay(client, since, until) : {};
  const cats = !light && client.categories?.length ? await catsByDay(client, since, until).catch((e) => { log(`google ${client.id}: category spend failed: ${String(e.message || e).slice(0, 160)}`); return null; }) : null;
  return rows.map((r) => {
    const row = emptyDaily(client.id, r.segments.date, 'google');
    row.spend = round(micros(r.metrics.costMicros)); row.impressions = num(r.metrics.impressions); row.clicks = num(r.metrics.clicks);
    const conv = num(r.metrics.conversions);
    if (isE) { row.purchases = orderCount(client, conv); row.revenue = salesValue(client, r.metrics); } else { row.leads = Math.round(conv); }
    // Revenue (and so Google ROAS everywhere) is Google's "Conv. value (by conv. time)", the column
    // the team reports ROAS by; conversion counts stay on the default (by click time) column.
    // Google's "by conversion time" columns: each conversion is put on the day it happened, not on
    // the day of the ad click behind it (the default above). Kept apart in gConvT and gValT.
    row.gConvT = round(num(r.metrics.conversionsByConversionDate), 2); row.gValT = round(num(r.metrics.conversionsValueByConversionDate));
    if (segText(client)) {
      const m = segByDay[r.segments.date] || {}, sc = num(m.conversions);
      row.seg = { spend: round(micros(m.costMicros)), impressions: num(m.impressions), clicks: num(m.clicks),
        purchases: isE ? orderCount(client, sc) : 0, revenue: isE ? salesValue(client, m) : 0, leads: isE ? 0 : Math.round(sc),
        gConvT: round(num(m.conversionsByConversionDate), 2), gValT: round(num(m.conversionsValueByConversionDate)) };
    }
    // Explicit zeros on days without funnel actions, so a merge never leaves a stale count behind.
    if (isE && !light) Object.assign(row, { gLpv: 0, gAtc: 0, gIc: 0 }, funnel[r.segments.date] || {});
    if (cats) { row.cats = cats.out[r.segments.date] || {}; row.catd = trimDetail(cats.det[r.segments.date] || {}); }
    return row;
  });
}

// Spend by product category per day. Shopping and Performance Max spend is split by the product
// that was shown (shopping_performance_view: product title, then product type); whatever a campaign
// spent that the product report does not cover (PMax video and display, Search, Demand Gen) goes by
// the campaign name, and failing that to "Untagged / mixed". The total always equals campaign spend.
async function catsByDay(client, since, until) {
  const [camps, prods] = await Promise.all([
    gaql(client.accounts.google, `SELECT campaign.id, campaign.name, segments.date, metrics.cost_micros FROM campaign WHERE segments.date BETWEEN '${since}' AND '${until}' AND metrics.cost_micros > 0`),
    gaql(client.accounts.google, `SELECT campaign.id, segments.date, segments.product_title, segments.product_type_l1, segments.product_type_l2, metrics.cost_micros FROM shopping_performance_view WHERE segments.date BETWEEN '${since}' AND '${until}' AND metrics.cost_micros > 0`),
  ]);
  const out = {}, det = {}, covered = {}, miss = {}, campName = {};
  for (const r of camps) campName[r.campaign.id] = r.campaign.name;
  const add = (d, k, v) => { const o = (out[d] = out[d] || {}); o[k] = (o[k] || 0) + v; };
  for (const r of prods) {
    const d = r.segments.date, v = micros(r.metrics.costMicros), t = r.segments.productTitle;
    const k = catOf(client, r.segments.productTypeL1, t, r.segments.productTypeL2) || (!t ? catOf(client, campName[r.campaign.id]) : null) || UNTAGGED; add(d, k, v);
    addDetail((det[d] = det[d] || {}), client, k, t || ('Campaign: ' + (campName[r.campaign.id] || '?')), v);
    if (k === UNTAGGED) miss[t || '(no title)'] = (miss[t || '(no title)'] || 0) + v;
    const ck = d + '|' + r.campaign.id; covered[ck] = (covered[ck] || 0) + v;
  }
  for (const r of camps) {
    const d = r.segments.date, left = micros(r.metrics.costMicros) - (covered[d + '|' + r.campaign.id] || 0);
    if (left > 0.5) { const k = catOf(client, r.campaign.name) || UNTAGGED; add(d, k, left); addDetail((det[d] = det[d] || {}), client, k, 'Campaign: ' + r.campaign.name, left); }
  }
  const top = Object.entries(miss).sort((a, b) => b[1] - a[1]).slice(0, 10);
  if (top.length) log(`google ${client.id}: feed products with no category: ${top.map(([t, v]) => `${t} (${Math.round(v)})`).join('; ')}`);
  for (const d in out) for (const k in out[d]) out[d][k] = round(out[d][k]);
  return { out, det };
}

// The Google side of the funnel. Google Ads has no landing page view metric of its own, so these
// come from the account's conversion actions by category (page view, add to cart, begin checkout),
// counted with all_conversions because those steps are normally set as secondary actions and
// never show in "conversions". Kept in their own fields (gLpv, gAtc, gIc) so they never mix with
// Meta's pixel counts in lpv/atc/ic. An account with no such actions just reports zeros, and the
// dashboard says so instead of guessing.
async function funnelByDay(client, since, until) {
  try {
    const rows = await gaql(client.accounts.google, `
      SELECT segments.date, segments.conversion_action_category, metrics.all_conversions
      FROM customer WHERE segments.date BETWEEN '${since}' AND '${until}'`);
    const key = { PAGE_VIEW: 'gLpv', ADD_TO_CART: 'gAtc', BEGIN_CHECKOUT: 'gIc' };
    const out = {};
    for (const r of rows) {
      const k = key[r.segments.conversionActionCategory]; if (!k) continue;
      const d = (out[r.segments.date] = out[r.segments.date] || { gLpv: 0, gAtc: 0, gIc: 0 });
      d[k] += Math.round(num(r.metrics.allConversions));
    }
    return out;
  } catch (e) {
    log(`google ${client.id}: funnel actions unavailable (${String(e.message || e).slice(0, 120)})`);
    return {};
  }
}

// Spend per campaign per day, for the Order sources view (see meta.fetchCampaignSpend).
export async function fetchCampaignSpend(client, since, until) {
  const rows = await gaql(client.accounts.google, `
    SELECT campaign.id, campaign.name, segments.date, metrics.cost_micros
    FROM campaign WHERE segments.date BETWEEN '${since}' AND '${until}' AND metrics.cost_micros > 0`);
  const out = {};
  for (const r of rows) { const sp = round(micros(r.metrics.costMicros)); if (!sp) continue; (out[r.segments.date] = out[r.segments.date] || []).push([String(r.campaign.id), r.campaign.name || '', sp]); }
  return out;
}

export async function fetchEntities(client, until) {
  const since = addDays(until, -29);
  const isE = client.type !== 'lead';
  const [camp, campDaily] = await Promise.all([
    gaql(client.accounts.google, `
      SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign_budget.amount_micros,
             metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value, metrics.conversions_value_by_conversion_date
      FROM campaign WHERE segments.date BETWEEN '${since}' AND '${until}' AND campaign.status != 'REMOVED'`),
    gaql(client.accounts.google, `
      SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value, metrics.conversions_value_by_conversion_date
      FROM campaign WHERE segments.date BETWEEN '${addDays(until, -(ENTITY_DAYS - 1))}' AND '${addDays(until, 1)}' AND metrics.cost_micros > 0`),
  ]);
  const days = {};
  for (const r of campDaily) {
    const id = String(r.campaign.id); const m = (days[id] = days[id] || {}); const conv = num(r.metrics.conversions);
    m[r.segments.date] = [round(micros(r.metrics.costMicros)), num(r.metrics.impressions), num(r.metrics.clicks), isE ? orderCount(client, conv) : 0, isE ? salesValue(client, r.metrics) : 0, isE ? 0 : Math.round(conv)];
  }
  // Campaigns that spent only before the last 30 days (last month) come from the per-day rows.
  const seen = new Set(camp.map((r) => String(r.campaign.id)));
  for (const r of campDaily) { const id = String(r.campaign.id); if (seen.has(id)) continue; seen.add(id); camp.push({ campaign: r.campaign, campaignBudget: {}, metrics: {} }); }
  const campaigns = camp.map((r) => {
    const spend = round(micros(r.metrics.costMicros)), imp = num(r.metrics.impressions), clicks = num(r.metrics.clicks), conv = num(r.metrics.conversions);
    const id = String(r.campaign.id);
    return {
      id, name: r.campaign.name, platform: 'google', status: r.campaign.status === 'ENABLED' ? 'ACTIVE' : r.campaign.status, channel: r.campaign.advertisingChannelType, dailyBudget: round(micros(r.campaignBudget?.amountMicros)), budgetLevel: 'campaign',
      spend, impressions: imp, clicks, purchases: isE ? orderCount(client, conv) : 0, revenue: isE ? salesValue(client, r.metrics) : 0, leads: isE ? 0 : Math.round(conv),
      ctr: imp ? round(clicks / imp * 100, 2) : 0, cpm: imp ? round(spend / imp * 1000, 2) : 0, days: days[id] || {},
    };
  });
  return { campaigns, since, until, updatedAt: nowIso() };
}

// Every account under the manager (MCC) login, for the access check. Read only.
// Who changed what, from Google's change history (it only keeps 30 days). Read only.
export async function fetchChanges(client, since, until) {
  const rows = await gaql(client.accounts.google, `SELECT change_event.change_date_time, change_event.user_email, change_event.change_resource_type, change_event.resource_change_operation, change_event.changed_fields, change_event.old_resource, change_event.new_resource, campaign.name FROM change_event WHERE change_event.change_date_time >= '${since}' AND change_event.change_date_time <= '${until} 23:59:59' ORDER BY change_event.change_date_time DESC LIMIT 2000`);
  return rows.map((r) => ({ ...(r.changeEvent || {}), campaignName: r.campaign?.name || '' }));
}

export async function listAccounts() {
  const rows = await gaql(config.google.loginCustomerId, 'SELECT customer_client.id, customer_client.descriptive_name, customer_client.status, customer_client.manager, customer_client.level FROM customer_client');
  return rows.map((r) => r.customerClient || {});
}
// Cost over the last 30 days for one account, for the access check. Read only.
export async function recentSpend(customerId) {
  const rows = await gaql(String(customerId), 'SELECT metrics.cost_micros FROM customer WHERE segments.date DURING LAST_30_DAYS');
  return rows.reduce((t, r) => t + num(r.metrics?.costMicros) / 1e6, 0);
}
// The last week day by day plus today, per campaign, for the access check. Read only.
export async function dayCampaigns(customerId, since, until) {
  const rows = await gaql(String(customerId), `SELECT segments.date, campaign.name, campaign.status, metrics.cost_micros, customer.currency_code FROM campaign WHERE segments.date BETWEEN '${since}' AND '${until}' AND metrics.cost_micros > 0 ORDER BY segments.date`);
  return rows.map((r) => ({ date: r.segments?.date, campaign: r.campaign?.name, status: r.campaign?.status, cost: Math.round(num(r.metrics?.costMicros) / 1e4) / 100, currency: r.customer?.currencyCode }));
}
export async function testToken(client) {
  const rows = await gaql(client.accounts.google, 'SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone FROM customer LIMIT 1');
  const c = rows[0]?.customer || {};
  log(`google ads ok: ${c.descriptiveName} (${c.currencyCode}, ${c.timeZone})`);
  return c;
}

// Lifetime history: day totals for the whole Google Ads account, nothing per campaign. Same value
// column as fetchDaily (conv. value by conv. time) so ROAS means the same thing in both.
export async function fetchHistory(client, since, until) {
  if (since > until) return [];
  const rows = await gaql(client.accounts.google, `
    SELECT segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value,
           metrics.conversions_by_conversion_date, metrics.conversions_value_by_conversion_date
    FROM customer WHERE segments.date BETWEEN '${since}' AND '${until}'`);
  const isE = client.type !== 'lead';
  return rows.map((r) => {
    const row = emptyDaily(client.id, r.segments.date, 'google');
    row.spend = round(micros(r.metrics.costMicros)); row.impressions = num(r.metrics.impressions); row.clicks = num(r.metrics.clicks);
    const conv = num(r.metrics.conversions);
    if (isE) { row.purchases = orderCount(client, conv); row.revenue = salesValue(client, r.metrics); } else row.leads = Math.round(conv);
    row.gConvT = round(num(r.metrics.conversionsByConversionDate), 2); row.gValT = round(num(r.metrics.conversionsValueByConversionDate));
    return row;
  });
}
