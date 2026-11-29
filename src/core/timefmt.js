"use strict";
/**
 * Date/time helpers shared by every layer.
 *
 * Why this exists: the previous code fell back to `Number(dynamicId) * 1000`
 * when Bilibili omitted `pub_time`, turning ids like 880000001 into dates in
 * 1998 — unreadable and wrong. Here a timestamp is only produced when it is
 * plausible, otherwise the item keeps ts=0 and the UI prints 未知时间.
 */

const MIN_TS = Date.parse("2015-01-01T00:00:00Z"); // Bilibili existed, nothing legit is older
const HOUR = 3600000;
const DAY = 86400000;

const pad = (n) => String(n).padStart(2, "0");
/** the ONE display format the user asked for: 2026年11月27日 (optionally + 21:04) */
function fmtCN(ts, withTime = true) {
  // normalise first: raw 1|880000001 etc. used to print 1970年1月1日
  const t = normTs(ts) || ((typeof ts === "number" && ts > MIN_TS) ? ts : 0);
  if (!t) return "未知时间";
  const d = new Date(t);
  const date = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  return withTime ? `${date} ${pad(d.getHours())}:${pad(d.getMinutes())}` : date;
}

const DAY_ = 86400000;

/**
 * Magnitude-aware epoch normalisation: seconds | milliseconds | microseconds |
 * nanoseconds, as either numbers or digit strings.
 *
 * The shipped bug: QQ's desktop payload carries 16-digit MICROSECOND stamps. The
 * old "if bigger than 1e12 it must be ms" rule passed them through untouched and
 * the UI rendered 58876年1月18日. Digit strings were worse - they fell through to
 * Date.parse and came back 0, so valid dates silently became 时间未知.
 */
const FUTURE_LIMIT = 60 * DAY_; // scheduled premieres live here; beyond this it is junk

/** returns ms when the value looks like an epoch number of any unit, else null */
function parseEpochLike(value) {
  if (value == null || value === "" || value === 0 || value === "0") return 0;
  let n = null;
  if (typeof value === "number") n = Number.isFinite(value) ? value : null;
  else {
    const s = String(value).trim();
    if (/^\d{9,19}$/.test(s)) n = Number(s);
    else if (/^\d+\.\d+$/.test(s)) n = Number(s); // PS 5.1 Get-Date -UFormat %s
  }
  if (n == null || !Number.isFinite(n) || n <= 0) return null; // caller may try text parsing
  if (n < 1e9) return 0; // pre-2001 seconds: not a real timestamp for these platforms
  let ms;
  if (n < 1e11) ms = n * 1e3; // seconds (~1973-3365)
  else if (n < 1e14) ms = n; // milliseconds
  else if (n < 1e17) ms = n / 1e3; // microseconds
  else ms = n / 1e6; // nanoseconds
  ms = Math.round(ms);
  if (ms < MIN_TS || ms > Date.now() + FUTURE_LIMIT) return 0; // impossible -> unknown
  return ms;
}

/** always returns ms or 0 (never null) - the safe public helper */
function normTs(value) {
  const r = parseEpochLike(value);
  return r === null ? 0 : r;
}

/** normalise seconds|ms|µs|ns|ISO|relative label into ms, or 0 when implausible */
/**
 * Parse a NAIVE datetime string that a site publishes in ITS OWN zone.
 *
 * Bilibili/Missevan print Beijing wall time ("2026-11-28 20:37:24"). Appending 'Z' turns
 * that into UTC and shifts every stream by +8h on a CST machine - the user's cards showed
 * 04:37 for a 20:37 start. The offset is therefore explicit, and the result is a plain
 * epoch that the OS-local formatters render in the user's own timezone.
 */
function zoneTime(value, offsetMinutes = 480) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return 0;
  const m = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (m) {
    const [y, mo, d, h, mi, se] = m.slice(1).map((x) => Number(x || 0));
    return Date.UTC(y, mo - 1, d, h, mi, se || 0) - offsetMinutes * 60000;
  }
  const t = Date.parse(raw);
  return Number.isNaN(t) ? 0 : t;
}

/** Beijing wall time */
const cnTime = (value) => zoneTime(value, 480);

function toTs(value, { allowFutureMin = 0 } = {}) {
  if (value == null || value === "") return 0;
  // use the NULLABLE helper here: normTs always returns a number, which used to
  // short-circuit every text date ("2020-01-01") to 0
  const direct = parseEpochLike(value);
  if (direct !== null) {
    if (direct && allowFutureMin && direct > Date.now() + DAY_) return 0;
    return direct;
  }
  let ms = 0;
  {
    const s = String(value).trim();
    const parsed = parseCNDate(s);
    if (parsed) ms = parsed;
    else {
      const d = Date.parse(s);
      if (!Number.isNaN(d)) ms = d;
    }
  }
  if (!ms || ms < MIN_TS) return 0;
  if (ms > Date.now() + DAY + allowFutureMin) return 0;
  return ms;
}

/**
 * Parse the timestamps Bilibili / QQ / YouTube actually render:
 *   刚刚 · 3分钟前 · 2小时前 · 20小时前 · 3天前 · 昨天 21:04 · 前天
 *   01月05日 · 2026-01-05 · 2026-01-05 21:04 · 01-05 21:04
 *   1 か月前 · 2 週間前 · 3 days ago · 5 hours ago
 * Returns ms, or 0 when the text carries no usable date.
 */
function parseCNDate(text, now = Date.now()) {
  const s = String(text || "").trim();
  if (!s) return 0;
  let m;
  if ((m = s.match(/^(刚刚|现在|just now|今さっき)$/i))) return now;
  if ((m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/))) {
    const t = new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)).getTime();
    return Number.isFinite(t) ? t : 0;
  }
  if ((m = s.match(/^(\d{1,2})[-/月](\d{1,2})日?(?: (\d{1,2}):(\d{2}))?$/))) {
    // month-day only: assume this year, roll back a year if that lands in the future
    const y = new Date(now).getFullYear();
    let t = new Date(y, +m[1] - 1, +m[2], +(m[3] || 0), +(m[4] || 0)).getTime();
    if (t > now + HOUR * 6) t = new Date(y - 1, +m[1] - 1, +m[2], +(m[3] || 0), +(m[4] || 0)).getTime();
    return Number.isFinite(t) ? t : 0;
  }
  if ((m = s.match(/^(昨天|前天)\s*(\d{1,2}):(\d{2})?/))) {
    const back = m[1] === "昨天" ? 1 : 2;
    const d = new Date(now - back * DAY);
    d.setHours(+(m[2] || 0), +(m[3] || 0), 0, 0);
    return d.getTime();
  }
  if ((m = s.match(/^(\d+)\s*(分钟|分|minutes?|mins?|分前|分鐘)/)))
    return now - Number(m[1]) * 60000;
  if ((m = s.match(/^(\d+)\s*(小时|小時|hours?|hrs?|時間前|小时前)/))) return now - Number(m[1]) * HOUR;
  if ((m = s.match(/^(\d+)\s*(天前|days?|日|天前)/))) return now - Number(m[1]) * DAY;
  if ((m = s.match(/^(\d+)\s*(周|星期|weeks?|週間前|週前)/))) return now - Number(m[1]) * 7 * DAY;
  if ((m = s.match(/^(\d+)\s*(个月|個月|个月|months?|か月前|月前)/))) return now - Number(m[1]) * 30 * DAY;
  if ((m = s.match(/^(\d+)\s*(年|years?|年前)/))) return now - Number(m[1]) * 365 * DAY;
  const iso = Date.parse(s);
  return Number.isNaN(iso) ? 0 : iso;
}

/** "2026-11-27 21:04" — what the cards show now instead of a bare relative string */
function fmtDateTime(ts) {
  return fmtCN(ts, true);
}
/** true only when the value is a real, plausible instant */
function hasTime(ts) {
  return !!fmtValid(ts);
}
function fmtValid(ts) {
  const t = normTs(ts) || (typeof ts === "number" && ts > MIN_TS && ts < Date.now() + FUTURE_LIMIT ? ts : 0);
  return t ? t : 0;
}

/** same fixed format everywhere - the user asked for no abbreviated variants */
function fmtShort(ts) {
  return fmtValid(ts) ? fmtCN(ts, true) : "时间未知";
}

/** group header label: 今天 / 昨天 / 11月25日 / 2025年11月25日 */
function dayLabel(ts, now = Date.now()) {
  const t = Number(ts) || 0;
  if (!t) return "时间未知";
  const a = new Date(t);
  const b = new Date(now);
  const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((startOf(b) - startOf(a)) / DAY);
  if (diff === 0) return "今天";
  if (diff === 1) return "昨天";
  if (diff === 2) return "前天";
  return fmtCN(ts, false);
}

function rel(ts, now = Date.now()) {
  const t = Number(ts) || 0;
  if (!t) return "";
  const mins = Math.round((now - t) / 60000);
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins} 分钟前`;
  const h = Math.round(mins / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d} 天前`;
  return `${Math.round(d / 30)} 个月前`;
}

module.exports = {
  zoneTime,
  cnTime, normTs, parseEpochLike, hasTime, toTs, parseCNDate, fmtCN, fmtDateTime, fmtShort, dayLabel, rel, MIN_TS, DAY, HOUR };
