// PG Scout: the team's own ad spy tool (competitor Meta ads, winner flags, AI breakdown).
//
// desk-api only books searches and keeps results. The searching itself runs on a free GitHub
// Actions runner (spy/scrape.cjs), because reading the Meta Ad Library needs a full browser that
// a free Render instance cannot hold. The flow:
//
//   page  POST /spy/search {query, country, pageId?, fresh?}  -> a request id, runner dispatched
//   runner GET /spy/job?id=                                    -> what to search (sync key only)
//   runner POST /spy/result {...}                              -> progress, then ads and AI (sync key only)
//   page  GET /spy/get?id=  and  GET /spy/list                 -> results and recent searches
//
// Requests live in spyreq/{id} (small, listed), results in spyres/{id} (packed when big, see
// entpack.js). A search for the same brand and country inside 6 hours reuses the last result,
// so the team does not spend runner time and Gemini's small free quota twice.
import { log } from './util.js';

const COUNTRIES = ['IN', 'AE', 'US', 'GB', 'CA', 'AU', 'LK', 'SA', 'SG', 'ALL'];
const REUSE_HOURS = 6;
const keyOf = (q, c, p) => `${String(p || '').trim() || String(q || '').trim().toLowerCase().replace(/\s+/g, ' ')}|${c}`;
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const okId = (id) => /^[a-z0-9]{8,24}$/.test(String(id || ''));

async function dispatch(id) {
  const token = String(process.env.GITHUB_DISPATCH_TOKEN || '').trim();
  const repo = String(process.env.SCOUT_REPO || 'cosmicsignsguide-cell/performance-desk').trim();
  if (!token) return 'The search server is not connected yet: GITHUB_DISPATCH_TOKEN is missing on desk-api (Render).';
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/spy.yml/dispatches`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json', 'User-Agent': 'pg-scout' },
      body: JSON.stringify({ ref: 'main', inputs: { id } }),
    });
    if (r.status === 204) return '';
    const t = (await r.text()).slice(0, 160);
    log(`scout: dispatch HTTP ${r.status} ${t}`);
    return r.status === 401 || r.status === 403 ? 'GitHub refused to start the search: the dispatch token is wrong or has expired.' : `GitHub could not start the search (HTTP ${r.status}).`;
  } catch (e) {
    return 'Could not reach GitHub to start the search.';
  }
}

const slim = (r) => ({ id: r.id, query: r.query, country: r.country, pageId: r.pageId || '', by: r.by, at: r.at, status: r.status, stage: r.stage, message: r.message || '', pageName: r.pageName || '', adCount: r.adCount || 0, winners: r.winners || 0, aiDone: r.aiDone || 0, aiTotal: r.aiTotal || 0, updatedAt: r.updatedAt || r.at });

export async function spyApi(store, who, method, path, params, payload) {
  const team = who.includes('@'), runner = who === 'sync key';

  if (path === '/spy/search') {
    if (method !== 'POST') return { status: 405, body: 'method not allowed' };
    if (!team) return { status: 403, body: 'sign in with your own account' };
    const query = String(payload.query || '').trim().slice(0, 300);
    const country = COUNTRIES.includes(String(payload.country || '').toUpperCase()) ? String(payload.country).toUpperCase() : 'IN';
    const pageId = /^\d{5,25}$/.test(String(payload.pageId || '')) ? String(payload.pageId) : '';
    if (!query && !pageId) return { status: 400, body: { ok: false, error: 'Type a brand name or paste a page link.' } };
    const key = keyOf(query, country, pageId);
    if (!payload.fresh) {
      const since = new Date(Date.now() - REUSE_HOURS * 3600e3).toISOString();
      const recent = (await store.list('spyreq', [['at', '>=', since]])).filter((r) => r.key === key && ['done', 'running', 'queued'].includes(r.status));
      recent.sort((a, b) => String(b.at).localeCompare(String(a.at)));
      if (recent[0]) return { status: 200, body: { ok: true, id: recent[0].id, reused: true } };
    }
    const id = newId(), at = new Date().toISOString();
    const req = { id, key, query: query || pageId, country, pageId, by: who, at, status: 'queued', stage: 'queued', message: '', updatedAt: at };
    await store.set('spyreq', id, req);
    const err = await dispatch(id);
    if (err) { await store.merge('spyreq', id, { status: 'error', stage: 'done', message: err }); return { status: 502, body: { ok: false, id, error: err } }; }
    log(`scout: search ${id} booked by ${who}`);
    return { status: 200, body: { ok: true, id } };
  }

  if (path === '/spy/list') {
    if (!team) return { status: 403, body: 'sign in with your own account' };
    const since = new Date(Date.now() - 30 * 86400e3).toISOString();
    const rows = (await store.list('spyreq', [['at', '>=', since]])).map(slim).sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 60);
    return { status: 200, body: { ok: true, rows } };
  }

  if (path === '/spy/get') {
    if (!team) return { status: 403, body: 'sign in with your own account' };
    const id = String(params.get('id') || '');
    if (!okId(id)) return { status: 400, body: { ok: false, error: 'bad id' } };
    const req = await store.get('spyreq', id);
    if (!req) return { status: 404, body: { ok: false, error: 'not found' } };
    // A search stuck in "queued" for 15 minutes never started on GitHub (or the runner died).
    if (['queued', 'running'].includes(req.status) && Date.now() - Date.parse(req.updatedAt || req.at) > 15 * 60e3) {
      req.status = 'error'; req.stage = 'done'; req.message = 'The search stopped without finishing. Try again.';
      await store.merge('spyreq', id, { status: req.status, stage: req.stage, message: req.message });
    }
    const res = req.stage === 'queued' ? null : await store.get('spyres', id);
    return { status: 200, body: { ok: true, req: slim(req), res: res || null } };
  }

  if (path === '/spy/job') {
    if (!runner) return { status: 403, body: 'runner only' };
    const id = String(params.get('id') || '');
    const req = okId(id) ? await store.get('spyreq', id) : null;
    if (!req) return { status: 404, body: { ok: false } };
    await store.merge('spyreq', id, { status: 'running', stage: 'opening', updatedAt: new Date().toISOString() });
    return { status: 200, body: { ok: true, id, query: req.pageId ? '' : req.query, country: req.country, pageId: req.pageId || '' } };
  }

  if (path === '/spy/result') {
    if (method !== 'POST') return { status: 405, body: 'method not allowed' };
    if (!runner) return { status: 403, body: 'runner only' };
    const id = String(payload.id || '');
    const req = okId(id) ? await store.get('spyreq', id) : null;
    if (!req) return { status: 404, body: { ok: false } };
    const now = new Date().toISOString();
    const status = ['running', 'done', 'blocked', 'notfound', 'error'].includes(payload.status) ? payload.status : 'running';
    const patch = { status, stage: String(payload.stage || 'collecting').slice(0, 20), message: String(payload.message || '').slice(0, 300), updatedAt: now };
    if (Array.isArray(payload.ads)) {
      const ads = payload.ads.slice(0, 600);
      const ai = payload.ai && typeof payload.ai === 'object' ? payload.ai : { ads: {} };
      await store.set('spyres', id, {
        id, query: req.query, country: req.country, page: payload.page || null,
        candidates: Array.isArray(payload.candidates) ? payload.candidates.slice(0, 10) : [],
        ads, ai, total: String(payload.total || '').slice(0, 40), limited: !!payload.limited, updatedAt: now,
      });
      Object.assign(patch, {
        pageName: String((payload.page && payload.page.name) || '').slice(0, 120), pageId: String((payload.page && payload.page.id) || req.pageId || ''),
        adCount: ads.length, winners: ads.filter((a) => a.tier === 'Proven winner' || a.tier === 'Winner').length,
        aiDone: Object.keys(ai.ads || {}).length, aiTotal: Number(ai.total) || 0,
      });
    } else {
      if (Number.isFinite(Number(payload.adCount))) patch.adCount = Number(payload.adCount);
      if (Number.isFinite(Number(payload.aiDone))) patch.aiDone = Number(payload.aiDone);
      if (Number.isFinite(Number(payload.aiTotal))) patch.aiTotal = Number(payload.aiTotal);
    }
    await store.merge('spyreq', id, patch);
    if (status !== 'running') log(`scout: search ${id} ${status}, ${patch.adCount ?? '?'} ads`);
    return { status: 200, body: { ok: true } };
  }

  return { status: 404, body: 'not found' };
}
