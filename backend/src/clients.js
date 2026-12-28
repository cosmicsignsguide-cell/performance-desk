// Client registry. Source of truth is the `clients` collection in the store.
// `clients.json` next to the backend is the way to add or edit clients from the repo:
// every run upserts it into the store, so editing the file + redeploy = new client live.

import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';
import { log, nowIso } from './util.js';

const FILE = path.resolve(process.env.DESK_CLIENTS_FILE || './clients.json');

// Says out loud what it found. The bare `catch { return [] }` this replaces made a missing file,
// a file sitting in the wrong folder and a file with a stray comma all look exactly like "no
// clients to add", and the run carried on as if nothing had happened. That silence cost two
// rounds of guessing at why 41 clients in the repo were still showing up as 2 on the server.
export function readClientsFile() {
  let text;
  try {
    text = fs.readFileSync(FILE, 'utf8');
  } catch (e) {
    log(`clients.json NOT FOUND at ${FILE} (${e.code || e.message}). Nothing will be added or updated from the file.`);
    return [];
  }
  try {
    const rows = JSON.parse(text);
    if (!Array.isArray(rows)) { log(`clients.json at ${FILE} is not a JSON array, ignoring it`); return []; }
    log(`clients.json: read ${rows.length} entr${rows.length === 1 ? 'y' : 'ies'} from ${FILE}`);
    return rows;
  } catch (e) {
    log(`clients.json at ${FILE} is not valid JSON (${e.message}). Fix the file; nothing was added or updated.`);
    return [];
  }
}

export function normalizeClient(c) {
  const id = String(c.id || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
  if (!id) throw new Error('client needs an id');
  // Three kinds of account. 'app' is for install campaigns, where the outcome Meta reports is an
  // install rather than a purchase or a lead, so it is priced per install.
  const type = c.type === 'lead' ? 'lead' : c.type === 'app' ? 'app' : 'ecom';
  return {
    id,
    name: c.name || id,
    type,
    active: c.active !== false,
    currency: c.currency || 'INR',
    budget: Number(c.budget) || 0,               // monthly ads budget across platforms
    // An unset target is null, not a stand-in. It used to default to 3x ROAS or 500 CPL, which
    // read everywhere as a number the client had agreed to: the desk raised "KPI miss" against
    // it and, now that the target is shown on the client's own report, it would have appeared
    // there as a commitment nobody made. A target has to be entered to exist.
    target: type === 'ecom'
      ? { roas: Number(c.target?.roas) > 0 ? Number(c.target.roas) : null }
      : type === 'app'
        ? { cpi: Number(c.target?.cpi) > 0 ? Number(c.target.cpi) : null }
        : { cpl: Number(c.target?.cpl) > 0 ? Number(c.target.cpl) : null },
    am: c.am || '',
    // Accounts in a restricted category (health and wellness) cannot report Meta purchases, so the
    // brand counts sales with a custom conversion instead. metaPurchase names it (Berkowits:
    // ConfmPageView); its count is used as Meta's purchases, it carries no value, so the dashboard
    // shows Meta CAC (spend per conversion) in place of ROAS, and Meta sales from Shopify UTMs.
    metaPurchase: c.metaPurchase ? String(c.metaPurchase).trim() : '',
    // 'conversations': Meta leads also count WhatsApp/Messenger conversations started (chat-led brands).
    metaLead: c.metaLead === 'conversations' ? 'conversations' : '',
    // Product categories read from ad set, ad and campaign names (and from order UTMs), for the
    // "Meta by category" view: [name, [keywords...]], first match wins, so put specific ones first.
    rules: c.rules || null, taskKeyHash: c.taskKeyHash || '', tz: c.tz || '',
    // Weekly tracker tab: the landing pages its page speed and Clarity rows are kept for, the label
    // and price of one booked result (Astro: Sessions at 2999). Absent means no tracker tab.
    // Lifetime range and history pull (Hokipo): { days } back, at most 3 years. reportCustom lets the
    // client's own report link pick custom dates too (the team's dashboard always can).
    lifetime: c.lifetime ? { days: Math.min(Number(c.lifetime.days) || 1095, 1095) } : null,
    reportCustom: !!c.reportCustom,
    // Stock on the client page (Hokipo first): live Shopify stock per product, refreshed hourly.
    stock: !!c.stock,
    tracker: c.tracker && typeof c.tracker === 'object' ? { pages: (c.tracker.pages || []).map(String).slice(0, 6), resultLabel: String(c.tracker.resultLabel || ''), price: Number(c.tracker.price) || 0 } : null,
    categories: Array.isArray(c.categories) ? c.categories.filter((x) => Array.isArray(x) && x[0] && Array.isArray(x[1])) : [],
    // No advice on this client's page: explanatory notes, "What to fix" and the Scale / Watch calls on
    // creatives are hidden, for clients who want the numbers only (Berkowits).
    noAdvice: c.noAdvice === true,
    hide: Array.isArray(c.hide) ? c.hide.map(String) : [],   // page sections to leave out for this client, e.g. ['funnel']
    // Two kinds of campaign in one account (Berkowits Google: clinic lead gen next to "Products"
    // shopping). The dashboard gets a switch: All / <name> / <other>. match says, per platform,
    // which campaigns are <name>: text in the campaign name (case-insensitive), or '*' for all.
    // { name: 'Products', other: 'Lead gen', match: { google: 'products', meta: '*' } }
    segment: c.segment && typeof c.segment === 'object' && c.segment.match ? c.segment : null,
    // Meta action types counted as purchases and their value as revenue, given outright (Berkowits
    // Product Ad: offsite_conversion.fb_pixel_custom, the value behind the account's PG_ROAS column).
    // Shorter per-day history for a very large Meta account (see meta.fetchEntitiesOne).
    metaPause: c.metaPause === true,
    // Lead gen view (Berkowits Services): campaigns whose name contains this text, on Meta and Google.
    leadgen: c.leadgen && typeof c.leadgen === 'object' ? { match: String(c.leadgen.match || 'Service'), also: Array.isArray(c.leadgen.also) ? c.leadgen.also.map(String).filter(Boolean) : [], since: /^\d{4}-\d{2}-\d{2}$/.test(c.leadgen.since || '') ? c.leadgen.since : '' } : null,
    campaignDays: Number(c.campaignDays) || 0, entityDays: Number(c.entityDays) || 0,
    googleAdsColumns: c.googleAdsColumns === true,   // Google sales and orders as the Google Ads screen shows them
    metaPurchaseEvent: c.metaPurchaseEvent ? String(c.metaPurchaseEvent).trim() : '',
    exactMoney: c.exactMoney === true,               // money in full to the paisa, never rounded to L or Cr
    metaPurchaseTypes: Array.isArray(c.metaPurchaseTypes) ? c.metaPurchaseTypes.map(String).filter(Boolean) : [],
    // A sister page for the same brand (Berkowits Products <-> Services + Grow): [id, button label].
    pair: c.pair && c.pair.id ? { id: String(c.pair.id), label: String(c.pair.label || c.pair.id) } : null,
    metaPurchaseId: c.metaPurchaseId ? String(c.metaPurchaseId).trim() : '',   // the custom conversion's id, when its name cannot be looked up
    contact: c.contact || '',                     // the client's own person, greeted on their report
    // PG Social (organic): the brand's Facebook Page id, Instagram account id and YouTube channel
    // (UC id, @handle or legacy username), and the brand name PG Social shows. null = not on PG Social.
    social: c.social && typeof c.social === 'object' && (c.social.fb || c.social.ig || c.social.yt)
      ? { name: String(c.social.name || ''), fb: String(c.social.fb || ''), ig: String(c.social.ig || ''), yt: String(c.social.yt || '') } : null,
    accounts: {
      meta: c.accounts?.meta ? String(c.accounts.meta).split(/[\s,]+/).map((x) => x.replace(/^act_/, '')).filter(Boolean).join(',') : '',   // one id, or several separated by commas
      google: c.accounts?.google ? String(c.accounts.google).replace(/-/g, '') : '',
      shopify: c.accounts?.shopify ? {
        shop: String(c.accounts.shopify.shop || '').replace(/^https?:\/\//, '').replace(/\/$/, ''),
        tokenEnv: c.accounts.shopify.tokenEnv || '',
      } : null,
      ga4: c.accounts?.ga4 ? String(c.accounts.ga4) : '',
    },
    site: {
      url: c.site?.url || (c.accounts?.shopify?.shop ? `https://${c.accounts.shopify.shop}` : ''),
      productPath: c.site?.productPath || '',      // optional: /products/handle to test add to cart on
      leadFormPath: c.site?.leadFormPath || '',    // lead-gen: landing page path that must show a form
      expectText: c.site?.expectText || '',        // optional: text that must be on the homepage
    },
    sample: c.sample !== false && !c.accounts?.meta && !c.accounts?.google && !c.accounts?.shopify,  // no accounts at all = pure sample client
    updatedAt: nowIso(),
  };
}

export async function syncClientsFromFile() {
  const rows = readClientsFile();
  if (!rows.length) return [];
  const store = await db();
  const out = [];
  for (const raw of rows) {
    const c = normalizeClient(raw);
    await store.merge('clients', c.id, c);
    out.push(c);
  }
  log(`clients: upserted ${out.length} from clients.json`);
  return out;
}

export async function loadClients() {
  const store = await db();
  const rows = await store.list('clients');
  // This month's targets form (budget, ROAS) replaces the clients.json values for the month.
  const { withMonthTargets } = await import('./targets.js');
  return withMonthTargets(store, rows.filter((c) => c.active !== false).map((c) => ({ ...c, id: c.id })));
}
