// Weekly tracker notes: the rows of a client's weekly tracker that no platform can report.
//
// The Weekly tracker tab on a client page builds its Meta and Google rows from the synced daily
// figures. What only a person knows (GA4 sessions and engagement read off GA, Microsoft Clarity
// observations, drop-off points, creatives made, landing page load times, issues and fixes, the
// minutes of the weekly call, and the sessions actually booked) is typed in per week and saved
// here as weeknotes/<clientId>_<weekStart>, weekStart being that week's Monday.
//
// Writes come only through POST /weeknotes from a signed-in teammate, so every save records who
// made it. Every value is plain text, trimmed and capped; nothing here feeds a calculation except
// `bookings`, which the tab reads as a number.

import { nowIso } from './util.js';

const WEEK_RE = /^\d{4}-\d{2}-\d{2}$/;
// Free-text fields and their length caps. Page speed and Clarity notes are per landing page, so
// they arrive as small maps keyed by the page name the client's tracker config lists.
const TEXT = { gaSessions: 40, engagement: 40, gaObs: 1500, dropoffs: 1500, creatives: 1500, issues: 1500, fixes: 1500, minutes: 8000, bookings: 12 };
const MAPS = { speed: 40, clarity: 1500 };

const clean = (v, n) => String(v == null ? '' : v).replace(/\r\n/g, '\n').trim().slice(0, n);
const isMonday = (d) => new Date(`${d}T00:00:00Z`).getUTCDay() === 1;

export async function saveWeekNote(store, who, payload, clients) {
  const clientId = String(payload.clientId || '').trim().toLowerCase();
  const week = String(payload.week || '').trim();
  const c = clients.find((x) => x.id === clientId);
  if (!c) return { status: 404, body: 'unknown client' };
  if (!WEEK_RE.test(week) || !isMonday(week)) return { status: 400, body: 'week must be the Monday that starts it, YYYY-MM-DD' };
  const doc = { clientId, week };
  for (const [k, n] of Object.entries(TEXT)) doc[k] = clean(payload[k], n);
  if (doc.bookings && !/^\d+$/.test(doc.bookings)) return { status: 400, body: 'booked sessions must be a whole number' };
  const pages = (c.tracker && Array.isArray(c.tracker.pages) ? c.tracker.pages : []).map(String).slice(0, 6);
  for (const [k, n] of Object.entries(MAPS)) {
    const src = payload[k] && typeof payload[k] === 'object' ? payload[k] : {};
    doc[k] = Object.fromEntries(pages.map((p) => [p, clean(src[p], n)]));
  }
  const id = `${clientId}_${week}`;
  const prev = (await store.get('weeknotes', id)) || {};
  doc.filledBy = prev.filledBy || who; doc.filledAt = prev.filledAt || nowIso();
  doc.updatedBy = who; doc.updatedAt = nowIso();
  await store.set('weeknotes', id, doc);
  return { status: 200, body: { id, ...doc } };
}
