'use strict';
/**
 * History (backfill) window math — pure, so it is unit-testable.
 *
 * Model:
 *  - general.backfillDays = how far back the FIRST load reaches, and also the size
 *    of every "load more" chunk (the user asked for exactly this behaviour)
 *  - per account we remember `coveredFromTs` (the oldest timestamp we have fetched)
 *    and a cursor bag (bilibili offset/page, X next_token/cursor, YouTube continuation)
 *  - a pull asks each adapter for one more chunk older than coveredFromTs
 */

const DAY = 86400000;
const { normTs } = require('./timefmt');
const MAX_PAGES = 8; // hard safety cap per pull
const MAX_ITEMS_PER_PULL = 240;

const clampDays = (v) => Math.max(1, Math.min(365, Math.round(Number(v) || 7)));

/** window the initial load should cover */
function initialWindow(days, now = Date.now()) {
  return { from: now - clampDays(days) * DAY, to: now, days: clampDays(days) };
}

/** next window: one more chunk strictly older than what we already have */
function nextWindow(coveredFromTs, days, now = Date.now()) {
  const d = clampDays(days);
  const anchor = coveredFromTs && coveredFromTs < now ? coveredFromTs : now;
  const from = anchor - d * DAY;
  return { from, to: anchor, days: d, first: !coveredFromTs };
}

/** item inside the requested window (inclusive-ish on both ends) */
function inWindow(ts, win) {
  if (!ts) return false;
  return ts >= win.from - 60000 && ts <= win.to + 60000;
}

/** oldest ts among items, ignoring obviously bogus values */
function oldestTs(items) {
  let oldest = 0;
  for (const i of items || []) {
    const ms = normTs(i.ts);
    if (ms && (!oldest || ms < oldest)) oldest = ms;
  }
  return oldest;
}

/**
 * YouTube's channel browse API only exposes relative labels ("2天前", "3 weeks ago",
 * "1か月前"). Turn one into an approximate timestamp.
 */
const REL = [
  [/(刚刚|现在|just now|今さっき)/i, 0],
  [/(\d+)\s*(分钟|分|minutes?|min|分前)/i, 60000],
  [/(\d+)\s*(小时|hours?|hr|時間|時間前)/i, 3600000],
  [/(\d+)\s*(天|日|days?|天前|日前|days ago)/i, DAY],
  [/(\d+)\s*(周|星期|weeks?|週間|週前)/i, 7 * DAY],
  [/(\d+)\s*(个月|個月|months?|個月|か月前|月前)/i, 30 * DAY],
  [/(\d+)\s*(年|years?|年前)/i, 365 * DAY],
];

function parseRelative(text, now = Date.now()) {
  const s = String(text || '').trim();
  if (!s) return 0;
  const abs = Date.parse(s);
  if (!Number.isNaN(abs) && /\d{4}/.test(s)) return abs; // an absolute date wins
  for (const [re, unit] of REL) {
    const m = s.match(re);
    if (m) {
      const n = Number(m[1] || 0);
      const offset = unit === 0 ? 0 : n * unit;
      // keep it monotonic-ish: an approximation is fine for grouping/window maths
      return now - offset;
    }
  }
  return 0;
}

/** how many pages a pull may walk at an assumed page size */
function planPages(itemsPerPage, daysToCover, maxPages = MAX_PAGES) {
  const per = Math.max(1, Number(itemsPerPage) || 20);
  const need = Math.max(1, Math.ceil((clampDays(daysToCover) * 1) / Math.max(0.02, per / 20))); // heuristic; real stop is date-based
  return Math.min(maxPages, Math.max(2, need));
}

/** human summary shown in the UI after a pull */
function summarize(label, added, oldest, hasMore, err) {
  if (err) return { ok: false, label, text: `${label} 回溯失败：${err}` };
  const d = oldest ? new Date(oldest).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) : '—';
  return {
    ok: true,
    label,
    added,
    oldestTs: oldest || 0,
    hasMore: !!hasMore,
    text: `${label}：新增 ${added} 条，已覆盖到 ${d}${hasMore ? '（还有更早的）' : '（已到底）'}`,
  };
}

/** newest ts among items (0 when nothing has a real time) */
function newestTs(items) {
  let newest = 0;
  for (const i of items || []) {
    const ms = normTs(i.ts);
    if (ms && ms > newest) newest = ms;
  }
  return newest;
}

/**
 * What the user actually asked for: "I set 7 days - is that covered?"
 *
 * `covered` is true only when the stored data reaches continuously back to the
 * window floor, i.e. the oldest item we hold has a real timestamp at or before
 * now - days. Anything else (a library full of years-old rows, a source that
 * only returned one page) is reported as NOT covered so the UI stops implying
 * the recent window was fetched when it was not.
 */
function windowStatus(items, days, now = Date.now(), extra = {}) {
  const d = clampDays(days);
  const floor = now - d * DAY;
  const all = items || [];
  const known = all.filter((i) => !(i.extra && i.extra.timeUnknown));
  const inside = known.filter((i) => {
    const ms = normTs(i.ts);
    return ms && ms >= floor && ms <= now + 2 * DAY;
  }).length;
  const oldest = oldestTs(known);
  // A page that walked past the floor proves continuity even when its overshoot
  // rows were not inserted (a quiet week has no rows to show).
  const frontier = Number(extra.fetchedFrontier) || 0;
  return {
    days: d,
    fetchedFrontier: frontier,
    floor,
    total: all.length,       // rows we hold for this source/account
    inside,                  // rows inside the window
    unknown: all.length - known.length,
    oldest,
    newest: newestTs(known),
    covered: (!!oldest && oldest <= floor) || (!!frontier && frontier <= floor),
  };
}

/** oldest real timestamp a source has actually walked back to (stored or not) */
function fetchedFrontier(state) {
  // deliberately NOT coveredFromTs: that number also moves through backfills whose
  // rows were trimmed away, which is what made the sidebar claim 2021 coverage
  return (state && Number(state.windowFrontierTs)) || 0;
}

/** true when the per-window auto-fill should run again */
function needsWindowFill(state, days, now = Date.now(), reFillMs = 30 * 60000) {
  if (state.windowDaysApplied !== clampDays(days)) return true; // setting changed
  if (!state.windowCoveredAt) return true; // never filled since launch / setting change
  return now - state.windowCoveredAt > reFillMs;
}

module.exports = {
  DAY,
  MAX_PAGES,
  MAX_ITEMS_PER_PULL,
  clampDays,
  initialWindow,
  nextWindow,
  inWindow,
  oldestTs,
  newestTs,
  windowStatus,
  fetchedFrontier,
  needsWindowFill,
  parseRelative,
  planPages,
  summarize,
};
