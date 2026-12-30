import crypto from 'node:crypto';
// Entry point. Run as:  node src/index.js <command>
//   daily [N]    full sync: last DESK_RESTATE_DAYS days re-pulled (first run: DESK_HISTORY_DAYS), entities, products, signals
//                N re-pulls that many days instead, for a one-off backfill (also /run?mode=daily&days=N)
//   hourly       today + yesterday only, then signals
//   sitewatch    synthetic site checks for every client with a site url
//   seed         write the two sample clients and their sample data (dashboard works before any token exists)
//   test-tokens  call each configured API once per client and print what came back
//   status       print sync status per client

import { config, has, shopifyTokenFor } from './config.js';
import { db, dailyId, dailyIdRange } from './db.js';
import { syncClientsFromFile, loadClients, normalizeClient } from './clients.js';
import { todayStr, addDays, log, nowIso, emptyDaily } from './util.js';
import * as meta from './fetchers/meta.js';
import * as google from './fetchers/google.js';
import * as shopify from './fetchers/shopify.js';
import * as ga4 from './fetchers/ga4.js';
import * as social from './fetchers/social.js';
import { runSitewatch } from './sitewatch.js';
import { computeSignals } from './signals.js';
import { ensureReportTokens, listLinks, reportPayload, reportUrl, resolveToken, rotateReportToken, videoPreviewFor, videoUrlFor } from './report.js';
import { weeklyReports } from './gamma.js';
import { computeCreatorScores } from './creators.js';
import { createUpload, listMine, listToday, istToday } from './creatorPortal.js';
import { raise } from './alerts.js';
import { handleChat, notesApi } from './chat/index.js';
import { verifyShopify, verifyMeta, verifyGoogle } from './verify.js';
import { auditClient } from './audit.js';
import { runCheckup } from './checkup.js';
import { cachedChanges } from './changes.js';
import { packedKb } from './entpack.js';
import { buildLeadgen } from './leadgen.js';
import { buildSourceFeed } from './orderSources.js';
import { handleShopifyInstall, loadShopTokens } from './shopifyInstall.js';
import { handleYouTubeConnect, ytEnabled, TOKENS as YT_TOKENS } from './ytConnect.js';
import { saveTarget, remind as remindTargets, withMonthTargets } from './targets.js';
import { saveWeekNote } from './weeknotes.js';
import { catDiag } from './catdiag.js';
import { spyApi } from './spy.js';
import Sample from './sample.cjs';
import zlib from 'node:zlib';
// Client report feeds are a few MB of JSON each and every open report tab reloads them. Sent raw,
// that used up Render's 5 GB free bandwidth and the workspace was suspended (Dec 2026). Gzipped
// they are a fraction of the size; every browser asks for gzip.
function sendJsonZ(req, res, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Vary', 'Accept-Encoding');
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '') && body.length > 1024) {
    res.setHeader('Content-Encoding', 'gzip');
    res.end(zlib.gzipSync(body, { level: 6 }));
  } else res.end(body);
}

const SAMPLE_FALLBACK = /^(1|true|yes)$/i.test(process.env.DESK_SAMPLE_FALLBACK || '');

function sourceState(client, source) {
  const a = client.accounts || {};
  if (source === 'meta') return !a.meta ? 'not-configured' : has('meta') ? 'ready' : 'no-token';
  if (source === 'google') return !a.google ? 'not-configured' : has('google') ? 'ready' : 'no-token';
  if (source === 'shopify') return !a.shopify?.shop ? 'not-configured' : shopifyTokenFor(client) ? 'ready' : 'no-token';
  if (source === 'ga4') return !a.ga4 ? 'not-configured' : has('ga4') ? 'ready' : 'no-token';
  return 'not-configured';
}

// Order sources live in orderdays/{clientId}_{date}: the grouped orders of that day from Shopify
// plus each ad platform's spend per campaign that day. The three parts are written by three
// different steps of the sync, so each writes only its own fields (merge), and every day of the
// window is written, empty days included, so a stale figure is always overwritten. Arrays rather
// than maps on purpose: a merge replaces an array whole, where it would deep-merge a map and keep
// a campaign that has since dropped to zero.
// A creatives pull that failed inside a sync (kept the old tree) is reported in /sync's failures,
// so a scheduled run can tell it apart from a clean one and try again.
const CREATIVES_ERR = new Map();
async function taskClientFor(key) {
  if (!key || !/^[A-Za-z0-9_-]{24,80}$/.test(key)) return null;
  const h = crypto.createHash('sha256').update(key).digest('hex');
  const c = (await loadClients()).find((x) => x.taskKeyHash && x.taskKeyHash === h);
  return c ? c.id : null;
}

async function writeOrderDays(store, client, since, until, byDate, pick) {
  const rows = [];
  for (let d = since; d <= until; d = addDays(d, 1)) rows.push({ id: `${client.id}_${d}`, data: { clientId: client.id, date: d, ...pick(byDate[d]), updatedAt: nowIso() } });
  await store.batchSet('orderdays', rows);
}
const tracksOrders = (client) => client.type !== 'lead' && !!client.accounts?.shopify?.shop;

// Meta and Google only return days that had activity. A day they leave out is a zero day, and it is
// written as one, so a row from an earlier pull (a wrong ad account later corrected, a refund of
// spend) can never linger behind a day that now has nothing.
function withZeroDays(rows, clientId, platform, since, until) {
  const have = new Set(rows.map((r) => r.date)); const out = rows.slice();
  for (let d = since; d <= until; d = addDays(d, 1)) if (!have.has(d)) out.push(emptyDaily(clientId, d, platform));
  return out;
}
async function writeDaily(store, rows) {
  await store.batchSet('daily', rows.map((r) => ({ id: dailyId(r.clientId, r.date, r.platform), data: { ...r, updatedAt: nowIso() } })), { whole: true });
}

// "Has this client ever had a real row for this source?" needs one row, not the whole history. It
// used to read every row ever written (about 120 per source) on every sync of every client, which
// made it one of the larger lines in the daily read bill for a question with a one word answer.
// A handful is fetched rather than exactly one so a stray sample row sorting first cannot hide a
// real one behind it.
async function firstRun(store, client, platform) {
  const rows = await store.list('daily', [['clientId', '==', client.id], ['platform', '==', platform]], { limit: 10 });
  return rows.filter((r) => !r.sample).length === 0;
}

async function markSync(store, client, source, patch) {
  await store.merge('syncs', client.id, { [source]: { at: nowIso(), ...patch }, clientId: client.id });
}

async function seedSampleFor(store, client, until, sources) {
  const { daily, entities, sitewatch } = Sample.build(client, until, config.historyDays);
  const rows = daily.filter((r) => sources.includes(r.platform));
  await writeDaily(store, rows);
  const prev = (await store.get('entities', client.id)) || {};
  const ent = { ...prev, clientId: client.id, since: entities.since, until: entities.until, updatedAt: nowIso() };
  if (sources.includes('meta')) { ent.campaigns = [...(prev.campaigns || []).filter((c) => c.platform !== 'meta'), ...entities.campaigns.filter((c) => c.platform === 'meta')]; ent.adsets = entities.adsets; ent.ads = entities.ads; }
  if (sources.includes('google')) ent.campaigns = [...(ent.campaigns || prev.campaigns || []).filter((c) => c.platform !== 'google'), ...entities.campaigns.filter((c) => c.platform === 'google')];
  if (sources.includes('shopify')) { ent.products = entities.products; ent.recentOrders = entities.recentOrders; }
  if (sources.includes('meta')) { ent.issues = entities.issues; ent.account = entities.account; }
  ent.sources = { ...(prev.sources || {}), ...Object.fromEntries(sources.map((s) => [s, 'sample'])) };
  await store.set('entities', client.id, ent);
  if (client.sample) {
    await store.set('sitewatch', client.id, sitewatch);
    const intra = Sample.buildIntraday(client, until);
    for (const doc of intra) await store.set('intraday', `${client.id}_${doc.date}`, doc);
  }
  for (const s of sources) await markSync(store, client, s, { ok: true, mode: 'sample', error: '' });
  return ent;
}

// The campaign / ad set / ad pull is the expensive part of a daily run, a dozen API calls against
// one ad account. Daily rows are cheap and always refresh. So if the entity tree was pulled within
// the last hour, a second daily run in that hour reuses it instead of burning the platform's rate
// limit budget again. DESK_ENTITY_MIN_MINUTES=0 turns this off.
const MIN_HISTORY = 30;
const ENTITY_MIN_MIN = Number(process.env.DESK_ENTITY_MIN_MINUTES ?? 60);
const creativesBusy = new Set();   // clients a creatives run is pulling right now
function entitiesDue(ent, source) {
  if (!ENTITY_MIN_MIN) return true;
  const at = ent?.entitiesAt?.[source];
  if (!at) return true;
  const mins = (Date.now() - new Date(at).getTime()) / 60000;
  if (mins < ENTITY_MIN_MIN) { log(`${source}: entity tree pulled ${Math.round(mins)} min ago, reusing it`); return false; }
  return true;
}

// days: a one-off backfill window that overrides the usual 7-day restate. This exists because a
// fetcher bug is only half fixed when new rows are right and the stored history still carries the
// old wrong numbers, and every window the dashboard shows (this month, last month, 90-day trend)
// reads that history. Passing ?days=95 re-pulls the whole visible past in one run instead of
// editing DESK_RESTATE_DAYS on the host and waiting out two redeploys.
async function syncClient(store, client, { mode, days, sources: onlySources = null }) {
  const today = todayStr();
  const untilFull = addDays(today, -1);            // last complete day for entity/product windows
  const backfill = Number.isFinite(days) && days > 0 ? Math.min(Math.round(days), 365) : 0;
  const restateSince = addDays(today, -(backfill || config.restateDays));
  const isE = client.type !== 'lead';
  const ent = (await store.get('entities', client.id)) || { clientId: client.id, campaigns: [], adsets: [], ads: [], products: [], sources: {} };
  ent.sources = ent.sources || {};
  // Every source must have at least MIN_HISTORY days behind it. A client added today only has
  // yesterday and today from an hourly run, so the first sync of each source after it is added
  // (or after this check was introduced) pulls the full history window once and records where that
  // reached in syncs/{client}.{source}.histSince. One read per client, and it is not repeated.
  const syncDoc = (await store.get('syncs', client.id)) || {};
  const histOk = (source) => { const h = syncDoc[source]?.histSince; return !!h && h <= addDays(today, -MIN_HISTORY); };

  if (client.sample) { // pure sample client: regenerate so dates keep rolling
    const s = await seedSampleFor(store, client, today, ['meta', 'google', 'shopify', 'ga4']);
    return { entities: s };
  }

  const platforms = { meta: ['meta'], google: ['google'], shopify: ['shopify'], ga4: ['ga4'] };
  // A client whose every source is skipped used to produce no output at all. A run of 44 such
  // clients finished in under a minute and wrote nothing to the log, which reads exactly like a
  // run that never happened. Say what was skipped and why, once per client.
  const skipped = [];
  for (const source of ['meta', 'google', 'shopify', 'ga4'].filter((x) => !onlySources || onlySources.includes(x))) {
    // metaPause: Meta syncs for this client are held (Berkowits, while its creatives pull gets the
    // account's whole hourly allowance). Only the creatives run still asks Meta.
    if (source === 'meta' && client.metaPause && mode !== 'creatives') { skipped.push('meta: paused on the client'); continue; }
    const state = sourceState(client, source);
    if (state === 'not-configured') { skipped.push(`${source}: no account id on the client`); continue; }
    if (state === 'no-token') {
      skipped.push(`${source}: account id present, token missing`);
      await markSync(store, client, source, { ok: false, mode: 'waiting', error: 'no token configured yet' });
      if (SAMPLE_FALLBACK && mode === 'daily') await seedSampleFor(store, client, today, platforms[source]);
      continue;
    }
    try {
      const needHist = !backfill && !histOk(source);
      // Google's by-click-time columns keep changing for past days as late conversions come in, so a
      // client shown in those columns has a longer stretch re-read than the usual 1 or 7 days.
      const lateDays = source === 'google' && client.googleAdsColumns ? (mode === 'hourly' ? 35 : 95)
        // A campaign renamed into or out of a segment moves past days too (Berkowits Meta).
        : source === 'meta' && client.metaPurchaseEvent && mode === 'daily' ? 35 : 0;
      const since = backfill ? restateSince
        : lateDays ? addDays(today, -lateDays)
        : needHist ? addDays(today, -Math.max(config.historyDays, MIN_HISTORY + 1))
        : mode === 'hourly' ? addDays(today, -1)
        : (await firstRun(store, client, source)) ? addDays(today, -config.historyDays) : restateSince;
      if (source === 'meta') {
        if (mode !== 'creatives') {
        // Pages on one Meta account (Berkowits Products and Services + Grow) share one daily pull
        // for ten minutes, so the hourly sync asks Meta once for the account, not once per page.
        const dk = `${client.accounts.meta}|${since}|${today}|${(client.metaPurchaseTypes || []).join(',')}|${client.metaPurchase || ''}|${client.metaLead || ''}|${client.segment?.match?.meta || ''}`;
        const dh = DAILY_CACHE.get(dk);
        let fetched;
        if (dh && Date.now() - dh.at < 10 * 60 * 1000) { fetched = dh.rows.map((r) => ({ ...structuredClone(r), clientId: client.id })); log(`${client.id}/meta: daily rows reused from the same account's pull`); }
        else { fetched = await meta.fetchDaily(client, since, today); DAILY_CACHE.set(dk, { at: Date.now(), rows: structuredClone(fetched) }); }
        const rows = withZeroDays(fetched, client.id, 'meta', since, today);
        await writeDaily(store, rows);
        }
        if (mode !== 'creatives' && tracksOrders(client)) {
          try { const sp = await meta.fetchCampaignSpend(client, since, today); await writeOrderDays(store, client, since, today, sp, (x) => ({ spendMeta: (x || []).flat() })); }
          catch (e) { log(`${client.id}/meta: campaign spend for order sources skipped: ${String(e.message || e).slice(0, 120)}`); }
        }
        // Campaigns, ad sets and ads (the creatives) are pulled in the nightly run. A big account can
        // run out of Meta's hourly insights allowance there (Mackly Store did, night after night, and
        // its creatives never arrived), so a failure here no longer fails the whole Meta sync. A
        // separate background run (mode=creatives, started by the keeper at :35) pulls the trees that
        // are missing or over a day old. It used to happen inside the hourly sync, where one slow
        // account (Firvt) held the hourly run up and the clients after it went hours without data.
        if ((mode === 'daily' && entitiesDue(ent, source)) || mode === 'creatives') {
          try {
            // Two pages on one Meta account (Berkowits Products and Services + Grow) share one pull:
            // the second page reuses the first one's tree from the last six hours instead of asking
            // Meta again, which kept the account throttled and left both without creatives.
            const ck = `${client.accounts.meta}|${untilFull}|${(client.metaPurchaseTypes || []).join(',')}|${client.metaPurchase || ''}`;
            const hit = ENT_CACHE.get(ck);
            let e = hit && Date.now() - hit.at < 6 * 3600 * 1000 ? structuredClone(hit.e) : null;
            if (e) log(`${client.id}/meta: creatives reused from the same account's pull ${Math.round((Date.now() - hit.at) / 60000)} min ago`);
            else {
              e = mode === 'creatives' ? await meta.runPatiently(() => meta.fetchEntities(client, untilFull)) : await meta.fetchEntities(client, untilFull);
              if (!(e.failed || []).length) ENT_CACHE.set(ck, { at: Date.now(), e: structuredClone(e) });
            }
            // A page pinned to one side of a campaign split keeps only that side's campaigns, ad sets
            // and ads, so its tree is the size of what it shows (and fits Firestore's 1 MB).
            e = segFilterEntities(client, e);
            const failed = new Set(e.failed || []);
            const keep = (list) => (failed.size ? (list || []).filter((x) => failed.has(x.acct)) : []);
            ent.campaigns = [...(ent.campaigns || []).filter((c) => c.platform !== 'meta'), ...keep((ent.campaigns || []).filter((c) => c.platform === 'meta')), ...e.campaigns];
            // When a budget last changed, by comparing with the previous pull, for the rules' 48 to 72
            // hour gap between budget actions. Unknown until a change has been seen once.
            { const prevB = {}; for (const x of [...(ent.adsets || []), ...(ent.campaigns || [])]) prevB[x.id] = x;
              const bKey = (x) => `${x.dailyBudget || ''}|${x.lifetimeBudget || ''}`;
              for (const x of [...e.adsets, ...e.campaigns]) { const p = prevB[x.id]; if (!p) continue;
                if (bKey(p) !== bKey(x) && (p.dailyBudget || p.lifetimeBudget)) { x.budgetChangedAt = nowIso(); x.budgetPrev = p.dailyBudget || p.lifetimeBudget; }
                else if (p.budgetChangedAt) { x.budgetChangedAt = p.budgetChangedAt; x.budgetPrev = p.budgetPrev; } } }
            ent.adsets = [...keep(ent.adsets), ...e.adsets]; ent.ads = [...keep(ent.ads), ...e.ads]; ent.since = e.since; ent.until = e.until;
            ent.issues = e.issues; ent.account = e.account;
            // A partial pull is not marked fresh, so the missing account is tried again in an hourly run.
            if (!failed.size) ent.entitiesAt = { ...(ent.entitiesAt || {}), meta: nowIso() };
          } catch (e) { CREATIVES_ERR.set(client.id, String(e.message || e).slice(0, 160)); log(`${client.id}/meta: creatives skipped this run, kept the previous ones (${String(e.message || e).slice(0, 120)})`); }
        } else if (mode === 'hourly' && (ent.ads || []).length) {
          // Keep today's per-day tuples fresh between daily runs. Failure here must not fail the sync.
          try {
            const t = await meta.fetchTodayDays(client, today);
            const merge = (list, map) => { for (const x of list || []) { const d = map[x.id]; x.days = { ...(x.days || {}) }; if (d && d[today]) x.days[today] = d[today]; else if (x.days[today]) x.days[today] = [0, 0, 0, 0, 0, 0, 0]; } };
            merge((ent.campaigns || []).filter((c) => c.platform === 'meta'), t.campaign);
            merge(ent.adsets, t.adset);
            merge(ent.ads, t.ad);
          } catch (e) { log(`${client.id}/meta: today top-up skipped: ${(e.message || e).toString().slice(0, 120)}`); }
        }
      } else if (source === 'google') {
        const rows = withZeroDays(await google.fetchDaily(client, since, today), client.id, 'google', since, today);
        await writeDaily(store, rows);
        if (tracksOrders(client)) {
          try { const sp = await google.fetchCampaignSpend(client, since, today); await writeOrderDays(store, client, since, today, sp, (x) => ({ spendGoogle: (x || []).flat() })); }
          catch (e) { log(`${client.id}/google: campaign spend for order sources skipped: ${String(e.message || e).slice(0, 120)}`); }
        }
        if (mode === 'daily' && entitiesDue(ent, source)) {
          const e = await google.fetchEntities(client, untilFull);
          ent.campaigns = [...(ent.campaigns || []).filter((c) => c.platform !== 'google'), ...e.campaigns];
          ent.entitiesAt = { ...(ent.entitiesAt || {}), google: nowIso() };
        }
      } else if (source === 'shopify' && isE) {
        const { rows, recentOrders, orderDays } = await shopify.fetchDaily(client, since, today);
        await writeDaily(store, rows);
        if (orderDays) await writeOrderDays(store, client, since, today, orderDays, (x) => ({ g: (x?.g || []).flat(), gw: 12, test: x?.test || { n: 0, v: 0 }, cancelled: x?.cancelled || { n: 0, v: 0 } }));
        // On a backfill, one line per day of what the order sources came to, so a run can be checked
        // against Shopify or an export without opening the dashboard. Private service log only.
        if (orderDays && backfill) for (const d of Object.keys(orderDays).sort()) {
          const g = orderDays[d].g || []; const by = { Meta: 0, Google: 0, Other: 0 }, ch = {};
          for (const r of g) { by[r[0]] += r[8]; ch[r[1]] = (ch[r[1]] || 0) + r[8]; }
          log(`${client.id}/sources ${d}: G${by.Google} M${by.Meta} O${by.Other} test ${orderDays[d].test.n} cancelled ${orderDays[d].cancelled.n} | ${Object.entries(ch).map(([k, v]) => k + ' ' + v).join(', ')}`);
        }
        if (orderDays && backfill) {
          // How well orders tie back to ad platform campaigns over the window: matched campaigns with
          // their spend and store ROAS, and the paid order value that could not be tied to a campaign.
          try {
            const docs = (await store.list('orderdays', dailyIdRange(client.id, since, today))).filter((x) => x.clientId === client.id);
            const f = buildSourceFeed(docs, { internal: true, entities: ent });
            const agg = {};
            for (const r of f.rows) { if (!/\(paid\)/.test(r[2])) continue; const a2 = agg[r[3]] || (agg[r[3]] = { n: 0, v: 0, s: 0 }); a2.n += r[4]; a2.v += r[5]; }
            for (const r of f.spend) { const a2 = agg[r[1]] || (agg[r[1]] = { n: 0, v: 0, s: 0 }); a2.s += r[2]; }
            const list = Object.entries(agg).map(([k, x]) => ({ k, ...x, name: f.camps[k]?.name || '', matched: !!f.camps[k]?.id })).sort((a2, b2) => b2.v - a2.v);
            const um = list.filter((x) => !x.matched);
            log(`${client.id}/sources campaigns: ${list.filter((x) => x.matched).length} matched, paid order value unmatched ${Math.round(um.reduce((t, x) => t + x.v, 0))} of ${Math.round(list.reduce((t, x) => t + x.v, 0))}`);
            // What Meta orders carry in utm_term and utm_content (ad set and ad, when the URL template
            // passes them), so the category split can be checked against real values.
            const tc = {}; for (const r of (f.ledger || [])) { if (r[1] !== 'Meta') continue; const k2 = `term "${String(r[6] || '').slice(0, 40)}" content "${String(r[7] || '').slice(0, 40)}"`; tc[k2] = (tc[k2] || 0) + (r[9] || 0); }
            log(`${client.id}/sources meta utm: ${Object.entries(tc).sort((a2, b2) => b2[1] - a2[1]).slice(0, 8).map(([k2, n]) => `${k2} x${n}`).join(' | ') || 'none'}`);
            for (const x of list.slice(0, 12)) log(`${client.id}/sources camp ${x.matched ? 'OK ' : 'NO '}${x.k.slice(0, 60)} "${String(x.name).slice(0, 50)}" orders ${x.n} value ${Math.round(x.v)} spend ${Math.round(x.s)} roas ${x.s ? (x.v / x.s).toFixed(2) : '-'}`);
          } catch (e) { log(`${client.id}/sources campaigns check failed: ${String(e.message || e).slice(0, 120)}`); }
        }
        ent.recentOrders = recentOrders;
        if (mode === 'daily' && entitiesDue(ent, source)) {
          ent.products = await shopify.fetchProducts(client, untilFull); ent.entitiesAt = { ...(ent.entitiesAt || {}), shopify: nowIso() };
          const p0 = ent.products[0];
          log(`${client.id}/products: ${ent.products.length}, ${ent.products.filter((p) => p.title).length} with a name, ${ent.products.filter((p) => p.url).length} with a link${p0 ? `, top ${JSON.stringify({ id: p0.id, title: p0.title, url: p0.url, image: !!p0.image, price: p0.price }).slice(0, 300)}` : ''}`);
        }
      } else if (source === 'ga4') {
        const rows = await ga4.fetchDaily(client, since, today);
        await writeDaily(store, rows);
      }
      ent.sources[source] = 'live';
      await markSync(store, client, source, { ok: true, mode: 'live', error: '', since, until: today, ...(needHist ? { histSince: since } : {}) });
      log(`${client.id}/${source}: synced ${since} to ${today}`);
    } catch (e) {
      const msg = (e.message || String(e)).slice(0, 300);
      await markSync(store, client, source, { ok: false, mode: 'error', error: msg });
      log(`${client.id}/${source}: FAILED ${msg}`);
      if (mode === 'daily') await raise(client, `sync-${source}`, 'warning', `${source} sync failed: ${msg}`);
    }
  }
  if (skipped.length === 4) log(`${client.id}: nothing to sync (${skipped.join('; ')})`);
  else if (skipped.length) log(`${client.id}: skipped ${skipped.join('; ')}`);
  ent.updatedAt = nowIso();
  // Firestore refuses a document over 1 MB, and then nothing for this client is saved. Its size
  // counts every field name and value with some overhead, so a tree whose JSON is 955 KB was
  // 1.13 MB to Firestore (Firvt), and Firvt's creatives were never saved. The JSON is held to
  // 760 KB (in bytes, not characters), trimmed in steps that cost the dashboard least first:
  // zero days, the history of ads that spent nothing, ads that spent nothing and are not running,
  // then the per-day history of ads and ad sets beyond 62 days (last month still fits), then 35.
  // The tree is now saved gzipped (entpack.js), split into pieces when needed, so the trim below
  // only runs if even the packed tree would pass ~3 MB. Measured on the packed size.
  const size = () => packedKb(ent);
  const LIMIT = 3000;
  let entKb = size();
  if (entKb > LIMIT) {
    const before = entKb;
    const zero = (t) => !t || !t.some((v) => Number(v) > 0);
    const cut = (list, keepDays) => { const from = addDays(today, -keepDays); for (const x of list || []) if (x.days) for (const k of Object.keys(x.days)) if (k < from) delete x.days[k]; };
    const steps = [
      () => { for (const x of [...(ent.ads || []), ...(ent.adsets || []), ...(ent.campaigns || [])]) if (x.days) for (const k of Object.keys(x.days)) if (zero(x.days[k])) delete x.days[k]; },
      () => { for (const a of ent.ads || []) if (!(a.spend > 0)) { delete a.days; delete a.last7; delete a.prev7; } },
      () => { ent.ads = (ent.ads || []).filter((a) => a.spend > 0 || a.status === 'ACTIVE'); },
      () => cut(ent.ads, 62),
      () => cut(ent.adsets, 62),
      () => cut(ent.ads, 35),
      () => cut(ent.adsets, 35),
      () => { ent.ads = (ent.ads || []).filter((a) => a.spend > 0); },
      // Still too big (Berkowits: hundreds of lead-gen ads): shorter history, then only the biggest.
      () => { ent.recentOrders = (ent.recentOrders || []).slice(0, 50); ent.products = (ent.products || []).slice(0, 100); },
      () => cut(ent.campaigns, 62),
      () => { cut(ent.ads, 14); cut(ent.adsets, 14); },
      () => { ent.adsets = (ent.adsets || []).filter((a) => a.spend > 0); },
      () => { ent.ads = (ent.ads || []).sort((a, b) => (b.spend || 0) - (a.spend || 0)).slice(0, 300); },
      () => { ent.ads = (ent.ads || []).slice(0, 150); for (const a of ent.ads) delete a.days; },
    ];
    for (const step of steps) { if (entKb <= LIMIT) break; step(); entKb = size(); }
    log(`${client.id}: entity tree trimmed from ${before} to ${entKb} KB packed`);
  }
  await store.set('entities', client.id, ent);
  log(`${client.id}: creatives tree saved, ${Math.round(Buffer.byteLength(JSON.stringify(ent)) / 1024)} KB, packed ${entKb} KB, ads ${(ent.ads || []).length}`);
  if (mode === 'hourly') await intradaySnapshot(store, client, today);
  await writeRollup(store, client, today);
  // Lead gen view (Berkowits Services): rebuilt at most every 50 minutes, never fatal to the sync.
  if (client.leadgen && client.accounts?.meta && ['hourly', 'daily', 'creatives'].includes(mode)) {
    try {
      const prev = await store.get('leadgen', client.id).catch(() => null);
      const gen = prev?.generated || prev?.meta?.generated; const age = gen ? Date.now() - Date.parse(gen) : Infinity;
      if (age > 50 * 60 * 1000) await store.set('leadgen', client.id, { clientId: client.id, ...(await buildLeadgen(client, prev)) });
    } catch (e) { log(`${client.id}/leadgen FAILED ${String(e.message || e).slice(0, 160)}`); }
  }
  return { entities: ent };
}

const DAILY_CACHE = new Map(); // same idea for the daily Meta rows, ten minutes
const ENT_CACHE = new Map();   // account ids + day -> { at, e }: one Meta entity pull serves every page of that account
function segFilterEntities(client, e) {
  const only = client.segment?.only, rule = client.segment?.match?.meta;
  if (!['seg', 'other'].includes(only) || !rule || rule === '*') return e;
  const r = String(rule).toLowerCase();
  const keep = (name) => { const hit = String(name || '').toLowerCase().includes(r); return only === 'seg' ? hit : !hit; };
  const campaigns = (e.campaigns || []).filter((c) => keep(c.name)), ids = new Set(campaigns.map((c) => String(c.id)));
  const inCamp = (x) => (x.campaignId ? ids.has(String(x.campaignId)) : keep(x.campaignName));
  return { ...e, campaigns, adsets: (e.adsets || []).filter(inCamp), ads: (e.ads || []).filter(inCamp) };
}

// One document per client holding the daily rows the dashboard needs, so opening the page costs
// one read per client instead of one per row.
//
// The numbers here are not recomputed. The rows are read back from the store exactly as they were
// written and packed as they are, so the rollup cannot disagree with the source: it is the source,
// in a different shape. Anything else would be a second version of the truth, which is the one
// thing this desk is not allowed to have.
//
// Why it matters: the dashboard was reading 31 clients x 35 days x 3 platforms, about 3,300
// documents, every single time anyone opened it. Firestore's free tier allows 50,000 reads a day,
// so the whole team shared roughly thirteen page loads before the dashboard simply stopped
// loading. This makes the same page cost 31.
// Lifetime history for clients with "lifetime" on (Hokipo): one lean day row per platform for
// every day older than the 95 days the rollup and the report feed carry, kept in history/{clientId}
// (gzipped when big, see entpack.js). Up to 3 years back (Meta keeps insights for 37 months).
// Old days do not change, so after the first full pull each night only adds the days that have
// just left the 95-day window. The history ends 90 days back, a few days inside the rollup's
// window, so a missed night leaves no gap; the dashboard uses a history row only for dates older
// than the newest-stored rows of that platform, so the overlap is never counted twice.
const HISTORY_MAX_DAYS = 1095;
const lean = (r) => { const o = { date: r.date, platform: r.platform }; for (const [k, v] of Object.entries(r)) if (typeof v === 'number' && v) o[k] = v; return o; };
async function syncHistory(store, client, { full = false } = {}) {
  const today = todayStr(), until = addDays(today, -90);
  const maxDays = Math.min(Number(client.lifetime?.days) || HISTORY_MAX_DAYS, HISTORY_MAX_DAYS);
  const start = addDays(today, -(maxDays - 1));
  const cur = full ? null : await store.get('history', client.id).catch(() => null);
  const keep = cur && Array.isArray(cur.rows) && cur.from <= start ? cur.rows.filter((r) => r.date >= start && r.date <= until) : [];
  const done = {};
  for (const r of keep) if (!done[r.platform] || r.date > done[r.platform]) done[r.platform] = r.date;
  const rows = [...keep], report = { client: client.id, from: start, to: until };
  for (const source of ['meta', 'google', 'shopify']) {
    if (sourceState(client, source) !== 'ready') continue;
    const since = done[source] ? addDays(done[source], 1) : start;
    if (since > until) { report[source] = 0; continue; }
    try {
      const got = source === 'meta' ? await meta.fetchHistory(client, since, until)
        : source === 'google' ? await google.fetchHistory(client, since, until)
        : await shopify.fetchHistory(client, since, until);
      const fresh = (got || []).filter((r) => r.date >= since && r.date <= until).map(lean);
      rows.push(...fresh); report[source] = fresh.length;
    } catch (e) {
      report[source] = 'failed: ' + String(e.message || e).slice(0, 100);
      log(`history ${client.id}/${source}: ${report[source]}`);
    }
  }
  rows.sort((a, b) => (a.date === b.date ? String(a.platform).localeCompare(b.platform) : a.date < b.date ? -1 : 1));
  await store.set('history', client.id, { clientId: client.id, from: start, to: until, rows, count: rows.length, updatedAt: nowIso() });
  log(`history ${client.id}: ${rows.length} day rows kept (${JSON.stringify(report)})`);
  return { ...report, rows: rows.length };
}

// Stock for clients with "stock" on (Hokipo): every active product's live stock, merged with its
// units sold over the last 30 and 7 days so the client page can show days left. Stock is a cheap
// products-only query and runs hourly; the sales pace needs an order pull, so it is redone only
// when the stored one is over 20 hours old. Kept in its own document, read only by the stock route.
async function syncStock(store, client) {
  const prev = await store.get('stock', client.id).catch(() => null);
  let sold = prev?.sold || null, soldAt = prev?.soldAt || '', soldUntil = prev?.soldUntil || '';
  if (!sold || !soldAt || Date.now() - Date.parse(soldAt) > 20 * 3600e3) {
    try {
      const r = await shopify.soldByProduct(client, todayStr());
      sold = r.sold; soldAt = nowIso(); soldUntil = r.until;
      log(`${client.id}/stock: sales pace from ${r.orders} orders, ${r.since} to ${r.until}, ${Object.keys(sold).length} products sold`);
    } catch (e) { log(`${client.id}/stock: sales pace failed ${String(e.message || e).slice(0, 160)}`); }
  }
  const items = await shopify.fetchStock(client);
  const sl = sold || {};
  const products = items.map((p) => { const x = sl[p.id] || [0, 0, 0]; return { ...p, u30: x[0], u7: x[1], r30: x[2] }; });
  await store.set('stock', client.id, { clientId: client.id, updatedAt: nowIso(), soldAt, soldUntil, sold: sl, products, count: products.length });
  const out = products.filter((p) => p.tr && p.inv !== null && p.inv <= 0).length;
  log(`${client.id}/stock: ${products.length} active products, ${out} out of stock, ${products.filter((p) => p.u30 > 0).length} sold in 30 days`);
  return { client: client.id, products: products.length, outOfStock: out, paced: Object.keys(sl).length };
}

export const ROLLUP_DAYS = 95;   // the dashboard's 95: Last month plus the month before it, for the comparison
// Yesterday and today, read again from Meta and Google when someone opens a client page. Meta keeps
// adding small amounts to yesterday's spend for many hours after midnight (Hokipo, 23 Dec: 53,076
// at 3:08 PM, 53,083 at 3:57 PM), so an hourly copy can sit a few rupees behind Ads Manager. This
// pulls the account-level numbers (one call per platform), writes only the rows that changed, and
// patches the client's rollup in place, so the page and every later load show what the platforms
// say now. The slow parts (catalog and category splits, funnel) stay with the hourly sync and are
// kept as stored. One pull per client per two minutes, however many people open the page.
const FRESH = new Map();
const FRESH_KEEP = { meta: ['catx', 'catxd'], google: ['cats', 'catd', 'gLpv', 'gAtc', 'gIc'] };
async function freshToday(store, client) {
  const hit = FRESH.get(client.id);
  if (hit && Date.now() - hit.at < 120e3) return hit.promise;
  const promise = (async () => {
    const today = todayStr(), y = addDays(today, -1), got = [], errors = [];
    if (sourceState(client, 'meta') === 'ready' && !client.metaPause) {
      try { got.push(...withZeroDays(await meta.fetchDailyLight(client, y, today), client.id, 'meta', y, today)); }
      catch (e) { errors.push('meta: ' + String(e.message || e).slice(0, 140)); }
    }
    if (sourceState(client, 'google') === 'ready') {
      try { got.push(...withZeroDays(await google.fetchDaily(client, y, today, { light: true }), client.id, 'google', y, today)); }
      catch (e) { errors.push('google: ' + String(e.message || e).slice(0, 140)); }
    }
    const rows = [], changed = [];
    for (const r of got) {
      const old = (await store.get('daily', dailyId(client.id, r.date, r.platform)).catch(() => null)) || {};
      const row = { ...old, ...r };
      for (const k of FRESH_KEEP[r.platform] || []) if (old[k] !== undefined) row[k] = old[k];
      delete row.id; delete row.updatedAt;
      const before = { ...old }; delete before.id; delete before.updatedAt;
      rows.push(row);
      if (JSON.stringify(row) !== JSON.stringify(Object.fromEntries(Object.keys(row).map((k) => [k, before[k]])))) changed.push(row);
    }
    if (changed.length) {
      await writeDaily(store, changed);
      const roll = await store.get('rollup', client.id).catch(() => null);
      if (roll && Array.isArray(roll.rows)) {
        const at = nowIso(), key = (x) => x.date + '|' + x.platform, by = new Map(changed.map((x) => [key(x), { ...x, updatedAt: at }]));
        const next = roll.rows.map((x) => by.get(key(x)) || x);
        for (const [k, v] of by) if (!roll.rows.some((x) => key(x) === k) && v.date >= (roll.from || '')) next.push(v);
        await store.set('rollup', client.id, { ...roll, rows: next, count: next.length, updatedAt: at });
      }
      log(`${client.id}/fresh: ${changed.map((x) => `${x.platform} ${x.date} ${x.spend}`).join(', ')}`);
    }
    return { at: nowIso(), rows: rows.map((r) => ({ ...r, updatedAt: nowIso() })), changed: changed.length, errors };
  })();
  FRESH.set(client.id, { at: Date.now(), promise });
  promise.catch(() => FRESH.delete(client.id));
  return promise;
}

async function writeRollup(store, client, today) {
  try {
    const since = addDays(today, -(ROLLUP_DAYS - 1));
    // Range on the document id, so Firestore returns only the 40 days wanted. This used to read
    // the client's entire history and discard everything older than 40 days in JavaScript, and it
    // ran for every client on every sync: the line that spent the day's read quota.
    const rows = (await store.list('daily', dailyIdRange(client.id, since, today)))
      .filter((r) => r.clientId === client.id && r.date >= since && r.date <= today)
      .sort((a, b) => (a.date === b.date ? String(a.platform).localeCompare(b.platform) : a.date < b.date ? -1 : 1));
    // 95 days of rows is normally a few hundred KB. If a client ever gets near Firestore's 1 MB
    // document limit, the oldest days go first so the recent ones are always saved.
    let kept = rows, from = since;
    while (kept.length && JSON.stringify(kept).length > 900 * 1024) { from = addDays(from, 7); kept = kept.filter((r) => r.date >= from); }
    if (from !== since) log(`rollup ${client.id}: trimmed to start ${from} to stay under 1 MB`);
    await store.set('rollup', client.id, {
      clientId: client.id, from, to: today, days: ROLLUP_DAYS,
      rows: kept, count: kept.length, updatedAt: nowIso(),
    });
  } catch (e) {
    // A rollup that fails is a slower dashboard, not a wrong one: the page falls back to reading
    // the daily rows. So it must never take the sync down with it.
    log(`rollup ${client.id}: FAILED (${String(e.message || e).slice(0, 120)})`);
  }
}

// Hourly snapshot of today's cumulative numbers, so the dashboard can draw "today so far" against the same weekday last week.
async function intradaySnapshot(store, client, today) {
  const rows = await store.list('daily', [['clientId', '==', client.id], ['date', '==', today]]);
  if (!rows.length) return;
  const hour = new Date().toLocaleString('en-US', { timeZone: config.tz, hour: '2-digit', hour12: false }).padStart(2, '0');
  // A client pinned to a campaign segment (segment.only, Berkowits ecomm) counts only that segment's
  // ad numbers: a platform matched with '*' in full, a platform matched by name through row.seg.
  // segment.only 'other' is the reverse (Berkowits services + grow): everything outside the segment.
  const segOnly = ['seg', 'other'].includes(client.segment?.only) ? client.segment.match || {} : null, segOther = client.segment?.only === 'other';
  const val = (r, k) => { const rule = segOnly && segOnly[r.platform]; if (!rule || !['spend', 'purchases', 'revenue', 'leads'].includes(k)) return r[k] || 0;
    if (rule === '*') return segOther ? 0 : r[k] || 0;
    return segOther ? Math.max(0, (r[k] || 0) - ((r.seg || {})[k] || 0)) : (r.seg || {})[k] || 0; };
  const sum = (k, plats) => rows.filter((r) => !plats || plats.includes(r.platform)).reduce((s, r) => s + val(r, k), 0);
  const snap = { spend: Math.round(sum('spend', ['meta', 'google'])), purchases: sum('purchases', ['meta', 'google']), revenue: Math.round(sum('revenue', ['meta', 'google'])), leads: sum('leads', ['meta', 'google']), orders: sum('orders', ['shopify']), netSales: Math.round(sum('netSales', ['shopify'])), checkoutsStarted: sum('checkoutsStarted', ['shopify']) };
  const id = `${client.id}_${today}`;
  const prev = (await store.get('intraday', id)) || { clientId: client.id, date: today, hours: {} };
  prev.hours[hour] = snap; prev.updatedAt = nowIso();
  await store.set('intraday', id, prev);
}

async function main() {
  const cmd = process.argv[2] || 'status';
  const store = await db();
  meta.setPartStore(store);
  log(`performance desk: ${cmd} (store: ${store.kind}${store.root ? ' ' + store.root : ''}, tz ${config.tz})`);

  if (cmd === 'seed') {
    for (const c of Sample.SAMPLE_CLIENTS) await store.merge('clients', c.id, normalizeClient(c));
    await syncClientsFromFile();
    const clients = await loadClients();
    for (const c of clients) {
      if (c.sample) { await seedSampleFor(store, c, todayStr(), ['meta', 'google', 'shopify', 'ga4']); log(`seeded sample data for ${c.id}`); }
      else if (SAMPLE_FALLBACK) { const src = ['meta', 'google', 'shopify', 'ga4'].filter((s) => sourceState(c, s) === 'no-token'); if (src.length) { await seedSampleFor(store, c, todayStr(), src); log(`seeded sample fallback for ${c.id}: ${src.join(', ')}`); } }
      const ent = await store.get('entities', c.id);
      await computeSignals(c, ent, { mode: 'daily' });
    }
    log('seed done');
    return;
  }

  if (cmd === 'daily' || cmd === 'hourly') {
    const days = cmd === 'daily' ? parseInt(process.argv[3] || '', 10) : NaN;   // node src/index.js daily 95
    await syncClientsFromFile();
    const clients = await loadClients();
    for (const c of clients) {
      const { entities } = await syncClient(store, c, { mode: cmd, days });
      await computeSignals(c, entities, { mode: cmd });
    }
    await store.set('meta', 'lastRun', { [cmd]: nowIso(), clients: clients.length });
    log(`${cmd} done for ${clients.length} clients`);
    return;
  }

  if (cmd === 'sitewatch') {
    await syncClientsFromFile();
    await runSitewatch(await loadClients());
    await store.merge('meta', 'lastRun', { sitewatch: nowIso() });
    return;
  }

  if (cmd === 'test-tokens') {
    await syncClientsFromFile();
    for (const c of await loadClients()) {
      if (c.sample) continue;
      log(`--- ${c.name}`);
      for (const [src, mod] of [['meta', meta], ['google', google], ['shopify', shopify], ['ga4', ga4]]) {
        const st = sourceState(c, src);
        if (st !== 'ready') { log(`${src}: ${st}`); continue; }
        try { await mod.testToken(c); } catch (e) { log(`${src}: FAILED ${e.message}`); }
      }
    }
    return;
  }

  if (cmd === 'serve') {
    // One always-available HTTP service. Two jobs:
    //   POST /sync?mode=hourly|daily   the dashboard's "Sync now" button (waits for the result)
    //   GET|POST /run?mode=...         an external scheduler (cron-job.org and the like) kicks off a
    //                                  run and gets 202 straight back, so it never hits a timeout.
    // Both need DESK_SYNC_KEY, as a Bearer token or as ?key= for schedulers that cannot set headers.
    const http = await import('node:http');
    const port = parseInt(process.env.PORT || '10000', 10);
    const running = new Set();
    loadShopTokens(store).then((n) => { if (n) log(`shopTokens: ${n} store${n > 1 ? 's' : ''} connected through the install link`); });
    // Report links point at the dashboard host, which serves report.html; that page then calls
    // this API for the data. Falls back to this host so /links still returns something usable
    // before DESK_REPORT_BASE is set.
    const SOCIAL_HOURS = new Set([7, 13, 19]);
    const istHour = () => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', hourCycle: 'h23' }).format(new Date()));
    // ?since=&until= for PG Social's reach for a range: real dates, in order, at most 400 days.
    const socialRange = (url) => {
      const a = String(url.searchParams.get('since') || ''), b = String(url.searchParams.get('until') || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(a) || !/^\d{4}-\d{2}-\d{2}$/.test(b) || a > b) return null;
      if ((Date.parse(b) - Date.parse(a)) / 86400000 > 400) return null;
      return { since: a, until: b };
    };
    const reportBase = (req) => (process.env.DESK_REPORT_BASE || '').replace(/\/$/, '') || `https://${req.headers.host}`;

    // One Health Check at a time; a second request waits for the one already running.
    let checkupRun = null;
    const checkupOnce = (clients) => checkupRun || (checkupRun = runCheckup(store, clients).finally(() => { checkupRun = null; }));

    async function runMode(mode, days, url = new URL('http://x/')) {
      await syncClientsFromFile();
      await loadShopTokens(store);   // stores connected through the install link since the last run
      const clients = await loadClients();
      // A new client gets its report link the first time it syncs. Existing links are never
      // regenerated here, so a link already sent to a client keeps working across deploys.
      const made = await ensureReportTokens(store, clients);
      if (made) log(`reports: created ${made} client link${made > 1 ? 's' : ''}`);
      if (mode === 'sitewatch') {
        await runSitewatch(clients);
        await store.merge('meta', 'lastRun', { sitewatch: nowIso() });
        return { mode, clients: clients.length };
      }
      if (mode === 'social') {
        // PG Social: organic Facebook, Instagram and YouTube numbers for brands with a social block.
        // &full=1 re-pulls a year of account numbers and 200 days of posts instead of the last week.
        const only = String(url.searchParams.get('client') || '').trim().toLowerCase();
        const pick = clients.filter((c) => c.active !== false && c.social && (!only || c.id === only));
        const out = [];
        for (const c of pick) { try { out.push(await social.syncSocial(store, c, { full: url.searchParams.get('full') === '1' })); } catch (e) { const m = String(e.message || e).slice(0, 200); log(`${c.id}/social: FAILED ${m}`); out.push({ client: c.id, error: m }); } }
        return { mode, clients: out };
      }
      if (mode === 'stock') {
        const only = String(url.searchParams.get('client') || '').trim().toLowerCase();
        const pick = clients.filter((c) => c.active !== false && c.stock && c.accounts?.shopify?.shop && (!only || c.id === only));
        const out = [];
        for (const c of pick) { try { out.push(await syncStock(store, c)); } catch (e) { log(`${c.id}/stock: FAILED ${String(e.message || e).slice(0, 200)}`); out.push({ client: c.id, error: String(e.message || e).slice(0, 200) }); } }
        return { mode, clients: out };
      }
      if (mode === 'history') {
        const only = String(url.searchParams.get('client') || '').trim().toLowerCase();
        const pick = clients.filter((c) => c.active !== false && (only ? c.id === only : c.lifetime));
        const out = [];
        for (const c of pick) out.push(await syncHistory(store, c, { full: url.searchParams.get('full') === '1' }));
        return { mode, clients: out };
      }
      if (mode === 'verify') {
        const r = await verifyShopify(store, clients, { only: String(url.searchParams.get('client') || '').trim().toLowerCase() });
        await store.merge('meta', 'lastRun', { verify: nowIso(), verifySummary: `${r.clean} clean, ${r.mismatched} mismatched, ${r.skipped} skipped` });
        return { mode, ...r };
      }
      if (mode === 'purge') {
        // Removes one client's stored Shopify data: daily store rows, order sources and the product
        // and recent order lists. Used when a store was connected to the wrong client (Mackly had
        // the Sri Lanka store on the India client). It only runs for a client that no longer has a
        // store in clients.json, so a slip of the client id cannot wipe a live store's history.
        const id = String(url.searchParams.get('client') || '').trim().toLowerCase();
        const c = clients.find((x) => x.id === id);
        if (!c) return { mode, error: 'client id needed (exact id)' };
        if (c.accounts?.shopify?.shop) return { mode, client: id, error: 'client still has a store in clients.json; remove it there first' };
        const daily = (await store.list('daily', dailyIdRange(id, '2000-01-01', '2999-12-31'))).filter((r) => r.clientId === id && r.platform === 'shopify').map((r) => r.id);
        const od = (await store.list('orderdays', dailyIdRange(id, '2000-01-01', '2999-12-31'))).filter((r) => r.clientId === id).map((r) => r.id);
        await store.batchDelete('daily', daily);
        await store.batchDelete('orderdays', od);
        const ent = await store.get('entities', id);
        if (ent) await store.set('entities', id, { ...ent, products: [], recentOrders: [], sources: {} });
        const sy = await store.get('syncs', id);
        if (sy && sy.shopify) { const { shopify: _s, ...rest } = sy; await store.set('syncs', id, rest); }
        log(`purge: ${id} shopify data removed (${daily.length} daily rows, ${od.length} order days)`);
        return { mode, client: id, daily: daily.length, orderdays: od.length };
      }
      if (mode === 'access') {
        // Which ad accounts the dashboard's own credentials can read, filtered by ?q=. Names and
        // ids go to the server log only; the answer carries counts, because the Actions log that
        // prints it is public.
        const q = String(url.searchParams.get('q') || url.searchParams.get('client') || '').trim().toLowerCase();
        const hit = (s) => !q || String(s || '').toLowerCase().includes(q);
        const out = { mode, q, meta: 0, metaMatch: 0, google: 0, googleMatch: 0 };
        try { const ma = await meta.listAccounts(); out.meta = ma.length; for (const a of ma) if (hit(a.name) || hit(a.business_name) || hit(a.account_id)) { out.metaMatch++; let sp = ''; if (q) { try { sp = ` spend30d ${Math.round(await meta.recentSpend(a.account_id))}`; } catch (e) { sp = ' spend30d ?'; } } log(`access meta: act_${a.account_id} "${a.name}" status ${a.account_status} ${a.currency || ''} bm "${a.business_name || ''}"${sp}`); if (q && /^\d+$/.test(q)) { try { const ac = await meta.recentActions(a.account_id); log(`access meta actions act_${a.account_id}: ${ac.slice(0, 40).map((x) => `${x.type} ${Math.round(x.n)}${x.v ? ' (' + Math.round(x.v) + ')' : ''}`).join(', ') || 'none'}`); } catch (e) { log(`access meta actions failed: ${String(e.message || e).slice(0, 120)}`); } try { const d = await meta.accountDetail(a.account_id); log(`access meta convs act_${a.account_id}: ${d.convs.map((c) => `${c.name} ${c.id || ''} ${c.custom_event_type || ''}${c.is_archived ? ' archived' : ''} ${String(c.rule || '').slice(0, 120)}`).join(' | ') || 'none'}`); for (const c of d.camps) { const vals = Object.fromEntries((c.action_values || []).map((x) => [x.action_type, Math.round(Number(x.value))])); log(`access meta camp act_${a.account_id}: "${c.campaign_name}" spend ${Math.round(Number(c.spend))} | ${(c.actions || []).filter((x) => /custom|purchase|lead|conversion/i.test(x.action_type)).map((x) => `${x.action_type} ${Math.round(Number(x.value))}${vals[x.action_type] ? ' (' + vals[x.action_type] + ')' : ''}`).join(', ')}`); } } catch (e) { log(`access meta detail failed: ${String(e.message || e).slice(0, 120)}`); } } } }
        catch (e) { out.metaError = String(e.message || e).slice(0, 120); log(`access meta FAILED ${out.metaError}`); }
        try { const ga = await google.listAccounts(); out.google = ga.length; for (const a of ga) if (hit(a.descriptiveName) || hit(a.id)) { out.googleMatch++; let sp = ''; if (q && !a.manager) { try { sp = ` cost30d ${Math.round(await google.recentSpend(a.id))}`; } catch (e) { sp = ' cost30d ?'; } } log(`access google: ${a.id} "${a.descriptiveName}" status ${a.status}${a.manager ? ' (manager)' : ''} level ${a.level}${sp}`); } }
        catch (e) { out.googleError = String(e.message || e).slice(0, 120); log(`access google FAILED ${out.googleError}`); }
        log(`access q="${q}": meta ${out.metaMatch} of ${out.meta}, google ${out.googleMatch} of ${out.google}`);
        // With a client id as the search, also list that client's campaigns from the stored tree
        // (name, platform, status, 30 day spend), to check naming before filtering on it.
        // q = "adsets": for every active client, its Meta ad set names by 30 day spend, to write the
        // product categories for the "Meta by category" view.
        // q = "unlisted": Meta ad accounts that spent in the last 7 days but are on no client, so a
        // missing brand can be found. Names are in the answer for this one question only.
        if (q === 'unlisted') {
          const used = new Set((await loadClients()).flatMap((c) => String(c.accounts?.meta || '').split(',').map((x) => x.trim().replace(/^act_/, ''))));
          try { out.unlisted = (await meta.listAccountsSpend()).filter((a) => a.spend > 0 && !used.has(a.id)); out.metaTotal = out.meta; }
          catch (e) { out.unlistedError = String(e.message || e).slice(0, 160); }
          try {
            const usedG = new Set((await loadClients()).map((c) => String(c.accounts?.google || '').replace(/-/g, '')));
            out.unlistedGoogle = [];
            for (const a of await google.listAccounts()) {
              if (a.manager || usedG.has(String(a.id))) continue;
              const cost = await google.recentSpend(a.id).catch(() => 0), own = /per4|guru/i.test(a.descriptiveName || '');
              if (cost > 0 || own) out.unlistedGoogle.push({ id: String(a.id), name: a.descriptiveName || '', status: a.status, cost30d: Math.round(cost) });
            }
          } catch (e) { out.unlistedGoogleError = String(e.message || e).slice(0, 160); }
        }
        // q = "gspend:<google id>": that account's last 7 days and today, by campaign.
        if (/^gspend:\d{10}$/.test(q)) {
          try { out.gspend = await google.dayCampaigns(q.slice(7), addDays(todayStr(), -7), todayStr()); }
          catch (e) { out.gspendError = String(e.message || e).slice(0, 160); }
        }
        // q = "tz": every active client's Meta ad account timezone (from the stored tree), to set
        // a client's day boundaries when its account is not on the desk's timezone.
        if (q === 'tz') {
          for (const cl of (await loadClients()).filter((x) => x.active !== false && x.accounts?.meta)) {
            const e = await store.get('entities', cl.id).catch(() => null);
            log(`access tz ${cl.id}: meta ${e?.account?.timezone || '?'}${cl.tz ? ' (set ' + cl.tz + ')' : ''}`);
          }
        }
        // q = "convs:<client>": which Meta action types that client's purchases resolve to.
        if (q.startsWith('convs:')) { const cl = (await loadClients()).find((x) => x.id === q.slice(6)); if (cl) out.convs = await meta.purchaseTypesFor(cl); }
        // q = "convdiag:<client>:<YYYY-MM-DD>:<name part>": custom conversions and the day's conversion types from Meta.
        if (q.startsWith('convdiag:')) { const [, cid, day, like] = q.split(':'); const cl = (await loadClients()).find((x) => x.id === cid); if (cl && /^\d{4}-\d{2}-\d{2}$/.test(day || '')) out.convdiag = await meta.diagConvs(cl, day, like || ''); }
        // q = "catdiag:<client>:<since>:<until>": where the client's ad spend lands by category.
        // q = "metamtd:<client>:<since>:<until>": Meta's own totals beside what Garuda stored.
        if (q.startsWith('metamtd:')) { const [, cid, a, b] = q.split(':'); const cl = (await loadClients()).find((x) => x.id === cid); if (cl && /^\d{4}-\d{2}-\d{2}$/.test(a || '') && /^\d{4}-\d{2}-\d{2}$/.test(b || '')) { const rows = (await store.list('daily', dailyIdRange(cl.id, a, b))).filter((r) => r.clientId === cl.id && r.platform === 'meta' && r.date >= a && r.date <= b); const st = rows.reduce((t, r) => { t.days++; t.spend += r.spend || 0; t.purchases += r.purchases || 0; t.revenue += r.revenue || 0; t.segSpend += (r.seg && r.seg.spend) || 0; t.segPurchases += (r.seg && r.seg.purchases) || 0; t.segRevenue += (r.seg && r.seg.revenue) || 0; return t; }, { days: 0, spend: 0, purchases: 0, revenue: 0, segSpend: 0, segPurchases: 0, segRevenue: 0 }); out.metamtd = { stored: st, storedKeys: rows[0] ? Object.keys(rows[0]) : [], live: await meta.diagRange(cl, a, b), purchaseTypes: await meta.purchaseTypesFor(cl) }; } }
        // q = "social:<name part>": what the Meta token can read for organic social (PG Social): the
        // matching Pages and Instagram accounts, and which insights metrics Meta answers for them.
        if (q.startsWith('social:')) out.social = await social.probe(q.slice(7));
        if (q.startsWith('socialfb:')) out.socialfb = await social.probeFb(q.slice(9));
        if (q.startsWith('socialig:')) out.socialig = await social.probeIg(q.slice(9));
        if (q.startsWith('catdiag:')) { const [, cid, a, b] = q.split(':'); const cl = (await loadClients()).find((x) => x.id === cid); if (cl && /^\d{4}-\d{2}-\d{2}$/.test(a || '') && /^\d{4}-\d{2}-\d{2}$/.test(b || '')) out.catdiag = await catDiag(store, cl, a, b); }
        if (q === 'adsets') {
          for (const cl of (await loadClients()).filter((x) => x.active !== false)) {
            const e = await store.get('entities', cl.id).catch(() => null); if (!e) continue;
            const sets = (e.adsets || []).slice().sort((a2, b2) => (b2.spend || 0) - (a2.spend || 0)).slice(0, 45);
            log(`access adsets ${cl.id}: ` + sets.map((x) => `"${String(x.name).slice(0, 70)}" ${Math.round(x.spend || 0)}`).join(' | '));
          }
        }
        const ce = q && await store.get('entities', q).catch(() => null);
        if (ce && Array.isArray(ce.campaigns)) {
          const list = ce.campaigns.slice().sort((a2, b2) => (b2.spend || 0) - (a2.spend || 0));
          for (let i = 0; i < list.length; i += 15) log(`access campaigns ${q}: ` + list.slice(i, i + 15).map((e) => `[${e.platform}] "${e.name}" ${e.status} ${Math.round(e.spend || 0)}`).join(' | '));
        }
        if (q) { const e = await store.get('entities', q).catch(() => null); if (e) log(`access entities ${q}: campaigns ${(e.campaigns || []).length} (meta ${(e.campaigns || []).filter((c) => c.platform === 'meta').length}), adsets ${(e.adsets || []).length}, ads ${(e.ads || []).length}, products ${(e.products || []).length}, size ${Math.round(JSON.stringify(e).length / 1024)} KB, entitiesAt ${JSON.stringify(e.entitiesAt || {})}, updatedAt ${e.updatedAt}`); }
        return out;
      }
      if (mode === 'leadgen' && url.searchParams.get('diag')) {
        // Read-only: every campaign in the account for a month, with spend and leads, to see how it was named.
        const c = clients.find((k) => k.id === String(url.searchParams.get('client') || '').toLowerCase());
        const m = String(url.searchParams.get('month') || '').slice(0, 7);
        if (!c || !/^\d{4}-\d{2}$/.test(m)) return { mode, error: 'client and month=YYYY-MM needed' };
        const { diagCampaigns } = await import('./leadgen.js');
        await diagCampaigns(c, m + '-01', addDays(addDays(m + '-28', 4).slice(0, 8) + '01', -1));
        return { mode, diag: true };
      }
      if (mode === 'leadgen') {
        const only = String(url.searchParams.get('client') || '').trim().toLowerCase();
        const list = clients.filter((c) => c.leadgen && c.active !== false && (!only || c.id === only));
        for (const c of list) { try { const prev = url.searchParams.get('full') ? null : await store.get('leadgen', c.id).catch(() => null); await store.set('leadgen', c.id, { clientId: c.id, ...(await buildLeadgen(c, prev)) }); } catch (e) { log(`${c.id}/leadgen FAILED ${String(e.message || e).slice(0, 160)}`); } }
        return { mode, clients: list.length };
      }
      if (mode === 'audit') {
        // Read-only 60 day check of one client (or every active client): stored vs platform, plus
        // creatives coverage. Details in the server log; the answer carries statuses only.
        const only = String(url.searchParams.get('client') || '').trim().toLowerCase();
        const n = Math.min(120, Math.max(1, parseInt(url.searchParams.get('days') || '60', 10) || 60));
        const list = clients.filter((c) => c.active !== false && !c.sample && (!only || c.id === only));
        const results = [];
        for (const c of list) results.push(await auditClient(store, c, { days: n }));
        return { mode, days: n, clients: list.length, results: results.map((r) => [r.client, r.meta, r.google, r.shopify, r.creatives].join(' ')) };
      }
      if (mode === 'checkup') {
        // Health Check: only counts go back, because a scheduler's log may be public. The report
        // itself is read by signed-in teammates from GET /checkup.
        const r = await checkupOnce(clients);
        return { mode, clients: r.summary.clients, summary: r.summary, tookSec: r.tookSec };
      }
      if (mode === 'verifymeta') {
        const r = await verifyMeta(store, clients, { only: String(url.searchParams.get('client') || '').trim().toLowerCase(), days: Math.min(120, Math.max(1, parseInt(url.searchParams.get('days') || '7', 10) || 7)) });
        await store.merge('meta', 'lastRun', { verifyMeta: nowIso(), verifyMetaSummary: `${r.clean} clean, ${r.mismatched} mismatched, ${r.skipped} skipped`, verifyMetaProblems: r.problems.slice(0, 60) });
        return { mode, ...r };
      }
      if (mode === 'verifygoogle') {
        const r = await verifyGoogle(store, clients, { only: String(url.searchParams.get('client') || '').trim().toLowerCase(), days: Math.min(120, Math.max(1, parseInt(url.searchParams.get('days') || '7', 10) || 7)) });
        await store.merge('meta', 'lastRun', { verifyGoogle: nowIso(), verifyGoogleSummary: `${r.clean} clean, ${r.mismatched} mismatched, ${r.skipped} skipped`, verifyGoogleProblems: r.problems.slice(0, 60) });
        return { mode, ...r };
      }
      if (mode === 'weekly') {
        // Built from the rows already in the store, not from a fresh pull, so the deck and the
        // dashboard are looking at exactly the same numbers.
        const r = await weeklyReports(store, clients, { force: url.searchParams.get('force') === '1', only: url.searchParams.get('client') || '' });
        await store.merge('meta', 'lastRun', { weekly: nowIso() });
        return { mode, clients: clients.length, ...r };
      }
      if (mode === 'creators') {
        // Creative-team incentive scorecard, built from the entity trees already synced today.
        // ?since=&until= overrides the default current-Monday-to-today window for a one-off
        // recompute of a past week; otherwise it is always "this week so far".
        const since = url.searchParams.get('since') || undefined;
        const until = url.searchParams.get('until') || undefined;
        const r = await computeCreatorScores(store, clients, { since, until });
        await store.merge('meta', 'lastRun', { creators: nowIso() });
        return { mode, weekId: r.weekId, creators: r.creators.length, teamAvgQty: r.teamAvgQty };
      }
      // ?client=<id> syncs one account instead of the whole book. Chasing a single failing client
      // through a 31 account run costs a few thousand Firestore writes and a real dent in the Meta
      // rate limit, and the other thirty were already fine. The run is not recorded as the day's
      // lastRun either, because one client is not the book.
      const only = String(url.searchParams.get('client') || '').trim().toLowerCase();
      let list = only ? clients.filter((c) => c.id === only) : clients;
      // mode=creatives: only clients on Meta whose creatives are missing or over 30 hours old (or the
      // one asked for), Meta only, entity tree only. Runs in the background through /run.
      if (mode === 'creatives') {
        const stale = [];
        for (const c of list) {
          if (!c.accounts?.meta || c.active === false) continue;
          const e = await store.get('entities', c.id).catch(() => null), at = e?.entitiesAt?.meta;
          if (only || !at || Date.now() - new Date(at).getTime() > 30 * 3600 * 1000) stale.push(c);
        }
        // Another creatives run may already be on a client (a one-client run started by hand while
        // the keeper's run reaches it); pulling the same big account twice at once only doubles the wait.
        list = stale.filter((c) => !creativesBusy.has(c.id));
      }
      if (only && !list.length) return { mode, clients: 0, error: `no client with id "${only}"` };

      const failures = [];
      log(`run ${mode}: ${list.length} client${list.length === 1 ? '' : 's'} to sync${only ? ` (only ${only})` : ''}`);
      if (!list.length) log(`run ${mode}: the store returned no clients, so nothing was synced`);
      for (const c of list) {
        // One client throwing used to end the whole run where it stood, so clients later in the
        // file silently never synced and the log gave no hint that the rest had been dropped.
        let entities;
        // ?sources=shopify (comma list) limits a run to those sources, e.g. a store-only restate
        // that should not spend any of the Meta rate limit.
        const onlySrc = String(url.searchParams.get('sources') || '').split(',').map((x) => x.trim()).filter(Boolean);
        if (mode === 'creatives') { if (creativesBusy.has(c.id)) continue; creativesBusy.add(c.id); }
        CREATIVES_ERR.delete(c.id);
        try { ({ entities } = await syncClient(store, c, { mode, days, sources: mode === 'creatives' ? ['meta'] : onlySrc.length ? onlySrc : null })); }
        catch (e) {
          const msg = String(e.message || e).slice(0, 300);
          log(`${c.id}: run aborted for this client, continuing with the rest (${msg})`);
          failures.push(`${c.id}: ${msg}`);
          continue;
        } finally { if (mode === 'creatives') creativesBusy.delete(c.id); }
        if (CREATIVES_ERR.has(c.id)) failures.push(`${c.id}/creatives: ${CREATIVES_ERR.get(c.id)}`);
        await computeSignals(c, entities, { mode });
        // The per source errors are already stored for the dashboard; surfacing them in the
        // response too means a one client run answers "why is this broken" without a log dive.
        const sy = (await store.get('syncs', c.id)) || {};
        for (const src of Object.keys(sy)) {
          const v = sy[src];
          if (v && typeof v === 'object' && v.ok === false && v.error) failures.push(`${c.id}/${src}: ${v.error}`);
        }
      }
      // PG Social rides the hourly run three times a day (organic numbers move slowly), after the
      // ads sync so it never holds that up. A failure costs PG Social only.
      if (mode === 'hourly' && !only && SOCIAL_HOURS.has(istHour())) {
        for (const c of clients.filter((x) => x.active !== false && x.social)) { try { await social.syncSocial(store, c); } catch (e) { log(`${c.id}/social: FAILED ${String(e.message || e).slice(0, 200)}`); } }
      }
      let verified;
      if (mode === 'daily' && !only) { try { verified = await verifyShopify(store, clients); await store.merge('meta', 'lastRun', { verify: nowIso(), verifySummary: `${verified.clean} clean, ${verified.mismatched} mismatched, ${verified.skipped} skipped` }); } catch (e) { log('verify after daily failed: ' + String(e.message || e).slice(0, 120)); } }
      // Creator scorecard rides the existing daily cron rather than needing a schedule of its
      // own: every full-book daily sync also refreshes "this week so far" from the entity trees
      // it just pulled. Wrapped so a scoring bug costs the scorecard, never the sync it rides on.
      if (mode === 'daily' && !only) { try { await computeCreatorScores(store, clients); } catch (e) { log('creator scores after daily failed: ' + String(e.message || e).slice(0, 120)); } }
      // touched moves on every run, a one-client run included: the dashboard polls only this one
      // document and reloads everything else only when it has moved.
      await store.merge('meta', 'lastRun', only ? { touched: nowIso() } : { [mode]: nowIso(), touched: nowIso() });
      return { mode, clients: list.length, ...(verified ? { verify: { clean: verified.clean, mismatched: verified.mismatched } } : {}), ...(only ? { client: only } : {}), ...(failures.length ? { failures } : {}) };
    }

    // Every request is wrapped, because until this existed a single Firestore failure took the
    // whole API down: the rejection went unhandled, node exited, Render restarted it, and the next
    // request killed it again. Health flapped between 200 and 502 and nothing said why. A broken
    // dependency should make the desk answer "I cannot reach the store", not disappear.
    let clientLogHits = [];
    http.createServer((req, res) => { handle(req, res).catch((e) => {
      const msg = String(e && e.message || e);
      log(`request ${req.method} ${String(req.url).split('?')[0]} FAILED: ${msg.slice(0, 300)}`);
      // ACCOUNT_STATE_INVALID, UNAUTHENTICATED and PERMISSION_DENIED from googleapis all mean the
      // service account itself has been rejected. That is a credential problem in the Google
      // project, not a bad request, so it is named rather than buried in a generic 500.
      const cred = /ACCOUNT_STATE_INVALID|UNAUTHENTICATED|PERMISSION_DENIED|invalid_grant/i.test(msg);
      try {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: cred ? 'datastore credential rejected' : 'request failed', detail: msg.slice(0, 400) }));
      } catch { /* response already gone */ }
    }); }).listen(port, () => log(`desk api listening on ${port} (/sync, /run, /health)`));

    // The server's own clock. The hourly and nightly syncs used to be started only by GitHub's
    // scheduler (keeper.yml, hokipo.yml), and GitHub silently stopped starting them: on 1-2 Dec no
    // keeper ran for 19 hours, so no client synced. Now the server runs them itself, in India time:
    //   every hour at :05    hourly sync for all clients, then creatives that are due (not 02:00-03:00)
    //   02:35                nightly daily sync
    //   09:22 and 16:22      Hokipo: creatives then hourly, retried after 30 minutes on a failure
    // It calls its own public URL every four minutes, which keeps the free instance awake all day,
    // so the clock never sleeps. The GitHub jobs stay as a backup: a sync already running answers 409.
    if (process.env.DESK_INTERNAL_CLOCK !== 'off') {
      const self = (process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
      if (self) setInterval(() => { fetch(`${self}/health`).catch(() => {}); }, 4 * 60 * 1000);
      const ist = () => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: config.tz, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date()).map((x) => [x.type, x.value])); return { h: Number(p.hour) % 24, m: Number(p.minute) }; };
      const job = (lock, fn) => { if (running.has(lock)) { log(`clock: ${lock} already running, skipped`); return Promise.resolve(null); } running.add(lock); return fn().catch((e) => { log(`clock ${lock} FAILED ${e.message || e}`); return null; }).finally(() => running.delete(lock)); };
      const forClient = (id) => new URL(`http://x/?client=${id}`);
      const hokipo = async (n = 1) => {
        const a = await job('creatives:hokipo', () => runMode('creatives', NaN, forClient('hokipo')));
        const b = await job('hourly:hokipo', () => runMode('hourly', NaN, forClient('hokipo')));
        const bad = !a || !b || a.failures?.length || b.failures?.length;
        log(`clock: hokipo review sync ${bad ? 'had a problem' : 'OK'} (attempt ${n})`);
        if (bad && n < 3) setTimeout(() => hokipo(n + 1), 30 * 60 * 1000);
      };
      let last = '';
      setInterval(() => {
        const { h, m } = ist(); const key = `${h}:${m}`; if (key === last) return; last = key;
        if (m === 5) job('hourly', () => runMode('hourly', NaN)).then((r) => { if (r) log(`clock: hourly done (${r.clients} clients)${r.failures?.length ? ', ' + r.failures.length + ' failure(s)' : ''}`); if (h !== 2) job('creatives', () => runMode('creatives', NaN)); });
        if (m === 45) job('stock', () => runMode('stock', NaN)).then((r) => { if (r && r.clients?.length) log(`clock: stock done (${r.clients.length} client${r.clients.length > 1 ? 's' : ''})`); });
        if (h === 2 && m === 35) job('daily', () => runMode('daily', NaN)).then((r) => { if (r) log(`clock: daily done (${r.clients} clients)`); return job('history', () => runMode('history', NaN)); });
        if ((h === 9 || h === 16) && m === 22) hokipo();
        // Health Check, ready before the team reaches the office.
        if (h === 8 && m === 35) job('checkup', () => runMode('checkup', NaN));
      }, 20 * 1000);
      log(`clock: internal schedule on (hourly at :05, daily 02:35, health check 08:35, Hokipo 09:22 and 16:22 ${config.tz})${self ? ', keeping awake via ' + self : ', no RENDER_EXTERNAL_URL so no self-ping'}`);
    }

    // The last line of defence. A background run started by /run has no request to answer to, so
    // a rejection inside it would otherwise still kill the process. These handlers log and carry
    // on: a failed sync must cost that sync, never the service. Deliberately not wrapped around
    // startup errors, which should still stop the process, because a desk that cannot read its
    // own clients file has nothing useful to serve.
    process.on('unhandledRejection', (e) => log(`unhandled rejection: ${String(e && e.message || e).slice(0, 300)}`));
    process.on('uncaughtException', (e) => log(`uncaught exception: ${String(e && e.message || e).slice(0, 300)}`));

    async function handle(req, res) {
      res.setHeader('Access-Control-Allow-Origin', process.env.DESK_ALLOWED_ORIGIN || '*');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      const url = new URL(req.url, 'http://x');
      // The deployed commit rides along, so a job can wait until a push is live before it runs.
      if (url.pathname === '/health' || url.pathname === '/') { res.end('ok ' + String(process.env.RENDER_GIT_COMMIT || '').slice(0, 7)); return; }

      // Browser error beacon. The dashboard reports its own script errors here so they show up in
      // the service logs. It accepts a tiny text body, stores nothing, and returns nothing, so it
      // cannot leak data. A per-minute cap keeps a broken page from flooding the log.
      if (url.pathname === '/clientlog' && req.method === 'POST') {
        const now = Date.now(); clientLogHits = clientLogHits.filter((t) => now - t < 60000);
        let body = ''; let over = false;
        req.on('data', (c) => { body += c; if (body.length > 2000) { over = true; req.destroy(); } });
        req.on('end', () => { if (!over && clientLogHits.length < 30) { clientLogHits.push(now); log('clientlog: ' + body.replace(/[\r\n]+/g, ' ').slice(0, 1500)); } res.writeHead(204); res.end(); });
        return;
      }

      // Shopify one-click store connection (see shopifyInstall.js). Public by design: Shopify's
      // signature and our own signed state are what protect it, not the sync key.
      if (await handleShopifyInstall(store, req, res, url, (process.env.RENDER_EXTERNAL_URL || `https://${req.headers.host}`).replace(/\/$/, ''))) return;

      // Connect YouTube (see ytConnect.js). Public by design: only a Google sign-in that owns the
      // brand's own channel is accepted, and the state is signed by this server.
      if (await handleYouTubeConnect({ store, res, url, loadClients,
        publicBase: (process.env.RENDER_EXTERNAL_URL || `https://${req.headers.host}`).replace(/\/$/, ''),
        channelIdOf: async (c) => (await store.get('social', c.id).catch(() => null))?.yt?.id || (await social.ytChannel(c.social.yt)).id,
        onConnected: (c) => { social.syncSocial(store, c).catch((e) => log(`${c.id}/social: FAILED ${String(e.message || e).slice(0, 200)}`)); },
      })) return;

      // GET /r/<token> — the client report feed. Public by design: the token is the credential.
      // A bad, unknown or revoked token gets the same flat 404 as a missing route, so the
      // endpoint cannot be used to find out which tokens exist.
      if (url.pathname.startsWith('/r/') || url.pathname.startsWith('/k/')) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        // /r/<token>            the report feed
        // /r/<token>/v/<adId>   a playable URL for one video creative of that client
        const [tok, kind, id] = url.pathname.slice(3).split('/');
        // /k/<key>/d is a task dashboard link: the key itself is never stored, only its SHA-256 in
        // clients.json (taskKeyHash), so the repo can be public without giving the link away.
        const isTask = url.pathname.startsWith('/k/');
        const clientId = isTask ? await taskClientFor(tok) : await resolveToken(store, tok);
        if (isTask && kind !== 'd' && kind !== 'p' && kind !== 'v') { res.writeHead(404); res.end('not found'); return; }
        if (!clientId) { res.writeHead(404); res.end('not found'); return; }

        if (kind === 'v') {
          // The Meta token is used here, on the server, and the browser is sent on to the signed
          // file. Nothing that identifies the account or authorises anything reaches the page.
          const src = await videoUrlFor(store, clientId, id);
          if (!src) { res.writeHead(404); res.end('not found'); return; }
          res.writeHead(302, { Location: src });
          res.end();
          return;
        }
        if (kind === 'p') {
          const src = await videoPreviewFor(store, clientId, id);
          if (!src) { res.writeHead(404); res.end('not found'); return; }
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ src }));
          return;
        }
        if (kind === 'd') {
          // The team's own client page, for the client. Everything the page needs for this one
          // client and nothing about any other: the client record (without the store token name
          // or the AM), its daily rows, entity tree, signals, sync state, intraday and order
          // sources. The token is the only key, exactly like the report link.
          const c0 = await store.get('clients', clientId);
          if (!c0 || c0.active === false) { res.writeHead(404); res.end('not found'); return; }
          const [c] = await withMonthTargets(store, [c0]);   // this month's targets form, if filled
          const until = todayStr(), since = addDays(until, -95);
          const roll = await store.get('rollup', clientId).catch(() => null);
          let daily = Array.isArray(roll?.rows) ? roll.rows : (await store.list('daily', [['clientId', '==', clientId]]));
          daily = daily.filter((r) => r.clientId === clientId && r.date >= since && !r.sample);
          const ent = (await store.get('entities', clientId)) || {};
          const { recentOrders, ...entOut } = ent;
          const [sig, sy, intra, lastRun, od] = await Promise.all([
            store.get('signals', clientId).catch(() => null), store.get('syncs', clientId).catch(() => null),
            store.list('intraday', dailyIdRange(clientId, addDays(until, -8), until)).catch(() => []),
            store.get('meta', 'lastRun').catch(() => null),
            (c.type !== 'lead' && c.accounts?.shopify?.shop) ? store.list('orderdays', dailyIdRange(clientId, since, until)).catch(() => []) : Promise.resolve([]),
          ]);
          const { am, accounts, taskKeyHash, ...rest } = c;
          const client = { ...rest, id: clientId, accounts: { meta: accounts?.meta || '', google: accounts?.google || '', ga4: accounts?.ga4 ? 'yes' : '', shopify: accounts?.shopify?.shop ? { shop: accounts.shopify.shop } : null } };
          const leadgen = await store.get('leadgen', clientId).catch(() => null);
          // Lifetime clients (Hokipo): older days ride along, lean, so the client can pick Lifetime
          // or any custom dates on their own link. Only for those clients, to keep every other
          // report as light as it was.
          const hist = c.lifetime ? await store.get('history', clientId).catch(() => null) : null;
          const odDocs = od.filter((x) => x.clientId === clientId);
          const sources = odDocs.some((x) => Array.isArray(x.g)) ? { client: { id: clientId, name: c.name, currency: c.currency || 'INR' }, since, until, ...buildSourceFeed(odDocs, { internal: true, entities: ent }) } : null;
          sendJsonZ(req, res, ({ today: until, client, daily, entities: { ...entOut, clientId }, signals: sig || { clientId, items: [] }, syncs: sy || {}, intraday: intra.filter((x) => x.clientId === clientId), leadgen: leadgen || null, lastRun: lastRun ? { hourly: lastRun.hourly || '', daily: lastRun.daily || '' } : {}, sources, history: hist && Array.isArray(hist.rows) ? hist.rows : null }));
          return;
        }
        if (kind === 'f' && !isTask) {
          const c1 = (await loadClients()).find((x) => x.id === clientId && x.active !== false);
          if (!c1) { res.writeHead(404); res.end('not found'); return; }
          const r = await freshToday(store, c1);
          sendJsonZ(req, res, { at: r.at, rows: r.rows.map(({ catxd, catd, ...x }) => x), errors: r.errors.length ? ['some numbers could not be refreshed'] : [] });
          return;
        }
        if ((kind === 'g' || kind === 'gr') && !isTask) {
          // PG Social for the client: the brand's organic numbers (no ids beyond the public page
          // and account links, nothing about how they are connected), and reach for a date range.
          const c1 = (await loadClients()).find((x) => x.id === clientId && x.active !== false && x.social);
          if (!c1) { res.writeHead(404); res.end('not found'); return; }
          if (kind === 'gr') {
            const rg = socialRange(url);
            if (!rg) { res.writeHead(400); res.end('bad range'); return; }
            sendJsonZ(req, res, await social.rangeReach(c1, rg.since, rg.until));
            return;
          }
          const doc = await store.get('social', clientId).catch(() => null);
          sendJsonZ(req, res, { brand: { name: c1.social.name || c1.name }, today: todayStr(), data: doc || null });
          return;
        }
        if (kind === 's' && !isTask) {
          // Stock for the client page, only for clients with stock on. Product names, stock and
          // sales pace; nothing about how the store is connected.
          const c0 = await store.get('clients', clientId);
          if (!c0 || c0.active === false || !c0.stock) { res.writeHead(404); res.end('not found'); return; }
          const doc = await store.get('stock', clientId).catch(() => null);
          sendJsonZ(req, res, doc ? { updatedAt: doc.updatedAt || '', soldAt: doc.soldAt || '', soldUntil: doc.soldUntil || '', products: Array.isArray(doc.products) ? doc.products : [] } : { updatedAt: '', products: [] });
          return;
        }
        if (kind) { res.writeHead(404); res.end('not found'); return; }

        const data = await reportPayload(store, clientId);
        if (!data) { res.writeHead(404); res.end('not found'); return; }
        sendJsonZ(req, res, data);
        return;
      }

      const isCreatorRoute = url.pathname.startsWith('/creator/');
      const isChatRoute = url.pathname === '/chat' || url.pathname.startsWith('/chat/');
      const isSpyRoute = url.pathname.startsWith('/spy/');
      if (!isCreatorRoute && !isChatRoute && !isSpyRoute && !['/sync', '/run', '/links', '/rotate', '/creators', '/creators/today', '/checkup', '/sources', '/targets', '/targets/remind', '/weeknotes', '/fresh', '/social', '/socialrange', '/changes'].includes(url.pathname)) { res.writeHead(404); res.end('not found'); return; }

      // Two ways in, and only one of them may ever reach a browser.
      //
      // DESK_SYNC_KEY is for server to server: a scheduler, or someone running curl. It is a
      // shared secret, so it belongs in an environment variable and nowhere else. It used to be
      // shipped in the dashboard's config.js, which a static host serves to anyone who asks for
      // it, logged in or not. That handed every visitor the ability to start a weekly run and
      // spend the workspace's Gamma credits, or to loop a 365 day backfill until Meta rate
      // limited every account.
      //
      // The dashboard now sends the signed-in user's Firebase ID token instead. It is short
      // lived, it is issued per person, and it cannot be used for anything the person could not
      // already do. The email must be verified and on the allow list, checked here and not in
      // the browser, because a check the browser performs is a check an attacker can skip.
      //
      // The allow list is a team domain OR a named address. Both are needed: the agency signs in
      // on per4mance.guru, but the owner's account is a personal gmail, and a domain rule alone
      // locked him out of his own dashboard. config.js carries the same list for the sign-in
      // screen, but that copy is advisory only. This one decides.
      const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const key = bearer || url.searchParams.get('key') || '';
      // DESK_CREATORS_KEY is a second, narrower shared key: read-only, /creators only, so the
      // scorecard can be pulled by a separate tool without handing out the main sync key, which
      // can also trigger a full daily/backfill run against every client's ad accounts.
      const creatorsKeyOk = url.pathname === '/creators' && !!process.env.DESK_CREATORS_KEY && key === process.env.DESK_CREATORS_KEY;
      const keyOk = (!!process.env.DESK_SYNC_KEY && key === process.env.DESK_SYNC_KEY) || creatorsKeyOk;
      let who = keyOk ? (creatorsKeyOk ? 'creators key' : 'sync key') : '';

      if (!keyOk && bearer.includes('.')) {           // a JWT has dots; a shared key does not
        try {
          const admin = (await import('firebase-admin')).default;
          const t = await admin.auth().verifyIdToken(bearer);
          const email = String(t.email || '').toLowerCase();
          const list = (v, d) => String(process.env[v] || d).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
          const domains = list('DESK_ALLOWED_DOMAINS', 'per4mance.guru');
          const emails = list('DESK_ALLOWED_EMAILS', '');
          const allowed = domains.some((d) => email.endsWith('@' + d)) || emails.includes(email);
          if (t.email_verified && allowed) who = email;
          else log(`auth: ${email || 'no email'} rejected (verified ${!!t.email_verified}, allowed ${allowed})`);
        } catch (e) {
          log(`auth: token rejected (${String(e.message || e).slice(0, 80)})`);
        }
      }

      if (!who) { res.writeHead(401); res.end('unauthorized'); return; }
      if (who !== 'sync key') log(`auth: ${url.pathname} requested by ${who}`);

      // Health Check report (team only). GET reads the last one; POST starts a fresh run in the
      // background, which the page then polls for.
      if (url.pathname === '/checkup') {
        if (req.method === 'POST') {
          if (!checkupRun) {
            await syncClientsFromFile(); await loadShopTokens(store);
            checkupOnce(await loadClients()).catch((e) => log(`checkup FAILED ${String(e.message || e).slice(0, 200)}`));
          }
          res.writeHead(202, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, running: true })); return;
        }
        sendJsonZ(req, res, { running: !!checkupRun, report: await store.get('health', 'latest') });
        return;
      }

      // Change log for one client's graphs (see changes.js). Team only, read only.
      if (url.pathname === '/changes') {
        if (req.method !== 'GET') { res.writeHead(405); res.end('method not allowed'); return; }
        const client = (await loadClients()).find((c) => c.id === url.searchParams.get('client'));
        if (!client) { res.writeHead(404); res.end('no such client'); return; }
        let tz = client.tz || '';
        if (!tz) { try { tz = (await store.get('entities', client.id))?.account?.timezone || ''; } catch { tz = ''; } }
        sendJsonZ(req, res, await cachedChanges(client, { tz }));
        return;
      }

      // Garuda chatbot. Team members only (a signed-in teammate, never a shared key), read-only:
      // it answers from the synced data and cannot touch an ad account.
      if (isChatRoute) {
        if (!who.includes('@')) { res.writeHead(403); res.end('sign in with your own account'); return; }
        const isGet = req.method === 'GET';
        if (!isGet && req.method !== 'POST') { res.writeHead(405); res.end('method not allowed'); return; }
        let payload = {};
        if (!isGet) {
          let body = ''; let over = false;
          await new Promise((resolve) => {
            req.on('data', (c) => { body += c; if (body.length > 100000) { over = true; req.destroy(); } });
            req.on('end', resolve); req.on('close', resolve);
          });
          if (over) { res.writeHead(413); res.end('too large'); return; }
          try { payload = body ? JSON.parse(body) : {}; } catch { res.writeHead(400); res.end('bad json'); return; }
        }
        const out = url.pathname === '/chat' && !isGet
          ? await handleChat(store, who, payload)
          : url.pathname.startsWith('/chat/notes') ? await notesApi(store, who, req.method, url.pathname, url.searchParams, payload)
          : { status: 404, body: 'not found' };
        res.writeHead(out.status, { 'Content-Type': typeof out.body === 'string' ? 'text/plain' : 'application/json' });
        res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body));
        return;
      }

      // GET /links — every client's report URL, for pasting into an email. Behind the sync key.
      // Monthly targets (see targets.js). POST /targets saves one client's form (a signed-in
      // teammate only, so the record says who filled it). POST /targets/remind emails the pending
      // list for next month; the keeper calls it on the 25th with the sync key.
      if (url.pathname === '/targets' || url.pathname === '/targets/remind') {
        if (req.method !== 'POST') { res.writeHead(405); res.end('method not allowed'); return; }
        let body = '';
        await new Promise((resolve) => { req.on('data', (ch) => { body += ch; if (body.length > 20000) req.destroy(); }); req.on('end', resolve); req.on('close', resolve); });
        let payload = {}; try { payload = body ? JSON.parse(body) : {}; } catch { res.writeHead(400); res.end('bad json'); return; }
        const clients = await loadClients();
        let out;
        if (url.pathname === '/targets') {
          if (!who.includes('@')) { res.writeHead(403); res.end('sign in with your own account'); return; }
          out = await saveTarget(store, who, payload, clients);
        } else {
          out = await remindTargets(store, clients, { force: url.searchParams.get('force') === '1', dashboardUrl: process.env.DASHBOARD_URL || 'https://desk-dashboard-q8io.onrender.com' });
        }
        res.writeHead(out.status, { 'Content-Type': typeof out.body === 'string' ? 'text/plain' : 'application/json' });
        res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body));
        return;
      }

      // PG Scout, the team's ad spy tool (see spy.js). Searches and results for signed-in
      // teammates; /spy/job and /spy/result for the GitHub runner, which holds the sync key.
      if (isSpyRoute) {
        let body = '';
        if (req.method === 'POST') {
          const cap = url.pathname === '/spy/result' ? 12e6 : 20000;
          await new Promise((resolve) => { req.on('data', (ch) => { body += ch; if (body.length > cap) req.destroy(); }); req.on('end', resolve); req.on('close', resolve); });
        }
        let payload = {}; try { payload = body ? JSON.parse(body) : {}; } catch { res.writeHead(400); res.end('bad json'); return; }
        const out = await spyApi(store, who, req.method, url.pathname, url.searchParams, payload);
        if (typeof out.body === 'string') { res.writeHead(out.status, { 'Content-Type': 'text/plain' }); res.end(out.body); return; }
        res.statusCode = out.status; sendJsonZ(req, res, out.body);
        return;
      }

      // Weekly tracker notes (see weeknotes.js): POST /weeknotes saves one client's week of
      // hand-filled rows. A signed-in teammate only, so the record says who filled it.
      if (url.pathname === '/weeknotes') {
        if (req.method !== 'POST') { res.writeHead(405); res.end('method not allowed'); return; }
        if (!who.includes('@')) { res.writeHead(403); res.end('sign in with your own account'); return; }
        let body = '';
        await new Promise((resolve) => { req.on('data', (ch) => { body += ch; if (body.length > 40000) req.destroy(); }); req.on('end', resolve); req.on('close', resolve); });
        let payload = {}; try { payload = body ? JSON.parse(body) : {}; } catch { res.writeHead(400); res.end('bad json'); return; }
        const out = await saveWeekNote(store, who, payload, await loadClients());
        res.writeHead(out.status, { 'Content-Type': typeof out.body === 'string' ? 'text/plain' : 'application/json' });
        res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body));
        return;
      }

      // GET /sources?client=<id>&days=95 — the team's Order sources view for one client: raw UTM
      // values, the ledger and the Direct bucket evidence. Same sign-in as Sync now.
      // PG Social (team). /social lists the brands on it; /social?client=<id> is one brand's stored
      // numbers and its client link; /socialrange?client=&since=&until= is reach for that range.
      if (url.pathname === '/social' || url.pathname === '/socialrange') {
        const brands = (await loadClients()).filter((c) => c.social);
        const id = String(url.searchParams.get('client') || '').trim().toLowerCase();
        if (url.pathname === '/social' && !id) { sendJsonZ(req, res, { brands: brands.map((c) => ({ id: c.id, name: c.social.name || c.name, fb: !!c.social.fb, ig: !!c.social.ig, yt: !!c.social.yt })) }); return; }
        const c = brands.find((x) => x.id === id);
        if (!c) { res.writeHead(404); res.end('not found'); return; }
        if (url.pathname === '/socialrange') {
          const rg = socialRange(url);
          if (!rg) { res.writeHead(400); res.end('bad range'); return; }
          sendJsonZ(req, res, await social.rangeReach(c, rg.since, rg.until));
          return;
        }
        const doc = await store.get('social', c.id).catch(() => null);
        const tokRow = (await store.list('reports', [['clientId', '==', c.id]]).catch(() => [])).find((r) => r.enabled !== false);
        const ytRow = c.social.yt ? await store.get(YT_TOKENS, c.id).catch(() => null) : null;
        sendJsonZ(req, res, { brand: { id: c.id, name: c.social.name || c.name }, today: todayStr(), data: doc || null, ytConnect: c.social.yt && ytEnabled() ? { connectedAt: ytRow?.connectedAt || '', link: `${(process.env.RENDER_EXTERNAL_URL || `https://${req.headers.host}`).replace(/\/$/, '')}/youtube/connect?client=${encodeURIComponent(c.id)}` } : null, link: tokRow ? `${reportBase(req)}/social.html#${tokRow.id}` : '' });
        return;
      }
      if (url.pathname === '/fresh') {
        const id = String(url.searchParams.get('client') || '').trim().toLowerCase();
        const c = id && (await loadClients()).find((x) => x.id === id && x.active !== false);
        if (!c) { res.writeHead(404); res.end('not found'); return; }
        sendJsonZ(req, res, await freshToday(store, c));
        return;
      }
      if (url.pathname === '/sources') {
        const id = String(url.searchParams.get('client') || '').trim().toLowerCase();
        const n = Math.min(Math.max(parseInt(url.searchParams.get('days') || '95', 10) || 95, 1), 120);
        const c = id && (await store.get('clients', id));
        if (!c) { res.writeHead(404); res.end('not found'); return; }
        const until = todayStr(), since = addDays(until, -(n - 1));
        const docs = (await store.list('orderdays', dailyIdRange(id, since, until))).filter((x) => x.clientId === id);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ client: { id, name: c.name, currency: c.currency || 'INR' }, since, until, ...buildSourceFeed(docs, { internal: true, entities: await store.get('entities', id) }) }));
        return;
      }

      if (url.pathname === '/links') {
        const clients = await loadClients();
        const rows = await listLinks(store, clients, reportBase(req));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(rows, null, 1));
        return;
      }

      // GET /creators?week=<id> — the full, every-creator leaderboard. Admin-only by design: a
      // creator's own Firebase sign-in (checked above, which is enough for /creator/* further
      // down) does NOT unlock this one, only the two shared keys do, so a teammate signed in
      // with an ordinary per4mance.guru account cannot see how everyone else scored. Read-only:
      // it never triggers a sync or a recompute, only /run?mode=creators does that. "current"
      // (the default) is always this week so far.
      if (url.pathname === '/creators') {
        if (!keyOk) { res.writeHead(403); res.end('admin only'); return; }
        const wid = url.searchParams.get('week') || 'current';
        const doc = await store.get('creatorScores', wid);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(doc || { error: `no scorecard for "${wid}" yet` }));
        return;
      }

      // GET /creators/today: admin view of the same live race /creator/today gives each
      // creator, raw submission counts for the current IST day, highest first.
      if (url.pathname === '/creators/today') {
        if (!keyOk) { res.writeHead(403); res.end('admin only'); return; }
        const rows = await listToday(store);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ day: istToday(), rows }));
        return;
      }

      // Creator Portal routes. These accept a signed-in teammate's own Firebase token (set
      // above as `who` = their email) but NOT the shared keys, because there is no "me" for a
      // shared key to mean — isCreator below is what actually enforces that.
      if (isCreatorRoute) {
        const isCreator = who.includes('@');
        if (!isCreator) { res.writeHead(403); res.end('sign in with your own account'); return; }

        // GET /creator/clients — the dropdown list for the upload form.
        if (url.pathname === '/creator/clients' && req.method === 'GET') {
          const clients = (await loadClients()).filter((c) => c.type === 'ecom' && !c.sample);
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(clients.map((c) => ({ id: c.id, name: c.name }))));
          return;
        }

        // GET /creator/mine — this person's own uploads, with live performance once linked.
        if (url.pathname === '/creator/mine' && req.method === 'GET') {
          const rows = await listMine(store, who);
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(rows));
          return;
        }

        // GET /creator/today: the live race, raw submission counts for everyone today, not
        // just this person's own. Deliberately open to any signed-in creator (unlike /creators,
        // which stays admin-only) because the whole point is that the team can see it moving.
        if (url.pathname === '/creator/today' && req.method === 'GET') {
          const rows = await listToday(store);
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ day: istToday(), rows }));
          return;
        }

        // POST /creator/upload — { clientId, format, note, fileName, contentType, fileBase64 }.
        // Body is read as JSON rather than multipart because this server has no framework and a
        // hand-rolled multipart parser is a worse place to get something subtly wrong than a
        // size-capped JSON read. Capped well above the file cap in creatorPortal.js so the cap
        // the uploader actually sees is the friendly one, not a raw socket cutoff.
        if (url.pathname === '/creator/upload' && req.method === 'POST') {
          let body = ''; let over = false;
          req.on('data', (c) => { body += c; if (body.length > 28 * 1024 * 1024) { over = true; req.destroy(); } });
          req.on('end', async () => {
            if (over) { try { res.writeHead(413); res.end('file too large'); } catch {} return; }
            let payload;
            try { payload = JSON.parse(body); } catch { res.writeHead(400); res.end('bad json'); return; }
            try {
              const clients = await loadClients();
              const client = clients.find((c) => c.id === payload.clientId);
              if (!client) { res.writeHead(400); res.end('unknown client'); return; }
              const fileBuffer = payload.fileBase64 ? Buffer.from(String(payload.fileBase64), 'base64') : null;
              const doc = await createUpload(store, {
                creatorEmail: who, creatorName: payload.creatorName || who,
                clientId: client.id, clientName: client.name,
                format: payload.format, note: payload.note,
                fileBuffer, fileName: payload.fileName, contentType: payload.contentType,
              });
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ ok: true, code: doc.code }));
            } catch (e) {
              log(`creator-portal upload FAILED (${who}): ${String(e.message || e).slice(0, 200)}`);
              res.writeHead(400); res.end(String(e.message || e).slice(0, 300));
            }
          });
          return;
        }

        res.writeHead(404); res.end('not found'); return;
      }

      // GET /rotate?client=<id> — kill the old link and issue a new one.
      if (url.pathname === '/rotate') {
        const id = url.searchParams.get('client') || '';
        if (!id) { res.writeHead(400); res.end('client required'); return; }
        const token = await rotateReportToken(store, id);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, client: id, url: reportUrl(reportBase(req), token) }));
        return;
      }

      const asked = url.searchParams.get('mode');
      const mode = ['daily', 'hourly', 'sitewatch', 'weekly', 'verify', 'verifymeta', 'verifygoogle', 'creators', 'access', 'purge', 'creatives', 'audit', 'leadgen', 'history', 'stock', 'social', 'checkup'].includes(asked) ? asked : 'hourly';
      // ?days=N restates N days of history instead of the usual 7. Ignored for hourly and
      // sitewatch, which have nothing to restate.
      const days = mode === 'daily' ? parseInt(url.searchParams.get('days') || '', 10) : NaN;
      // One client's run is keyed separately from the whole book's, so debugging a broken account
      // is not blocked by whichever cron happens to be mid-flight.
      const lockOn = String(url.searchParams.get('client') || '').trim().toLowerCase();
      const lock = mode + (lockOn ? ':' + lockOn : '');
      if (running.has(lock)) { res.writeHead(409); res.end(`${lock} is already running`); return; }

      if (url.pathname === '/run') {          // fire and forget, answer immediately
        running.add(lock);
        res.writeHead(202); res.end(JSON.stringify({ ok: true, started: lock, days: Number.isFinite(days) ? days : undefined }));
        // The free instance is put to sleep after about 15 minutes with no incoming request, and a
        // background run has none: it was being killed mid-way. While the run lasts, the service
        // calls its own public URL every four minutes, which counts as traffic and keeps it awake.
        const self = (process.env.RENDER_EXTERNAL_URL || `https://${req.headers.host}`).replace(/\/$/, '');
        const awake = setInterval(() => { fetch(`${self}/health`).catch(() => {}); }, 4 * 60 * 1000);
        runMode(mode, days, url).finally(() => clearInterval(awake)).then((r) => log(`run ${lock} done (${r.clients} clients)${r.failures ? ' with ' + r.failures.length + ' failure(s)' : ''}`))
          .catch((e) => log(`run ${lock} FAILED ${e.message || e}`))
          .finally(() => running.delete(lock));
        return;
      }

      running.add(lock);                       // /sync: the button waits for the answer
      try { const r = await runMode(mode, days, url); res.end(JSON.stringify({ ok: true, ...r })); }
      catch (e) { res.writeHead(500); res.end(String(e.message || e)); }
      finally { running.delete(lock); }
    }
    return;
  }

  if (cmd === 'status') {
    for (const s of await store.list('syncs')) log(JSON.stringify(s));
    return;
  }
  console.log('unknown command', cmd);
  process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
