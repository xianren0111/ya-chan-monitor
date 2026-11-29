'use strict';
/**
 * Browser copy of the date rules — loaded as a plain script BEFORE app.js so the
 * whole UI has exactly one implementation (the core module is duplicated here only
 * because the renderer is loaded as classic scripts, not bundled).
 *
 * Display format is fixed by request: 2026年11月27日 / 2026年11月27日 21:04.
 * normTs also repairs the seconds|ms|µs|ns mixups that produced 58876年1月18日.
 */
(function (global) {
  const DAY = 86400000;
  const MIN_TS = Date.parse('2015-01-01T00:00:00Z');
  const pad = (n) => String(n).padStart(2, '0');

  const FUTURE_LIMIT = 60 * DAY;
  function parseEpochLike(value) {
    if (value == null || value === '' || value === 0 || value === '0') return 0;
    let n = null;
    if (typeof value === 'number') n = Number.isFinite(value) ? value : null;
    else {
      const s = String(value).trim();
      if (/^\d{9,19}$/.test(s)) n = Number(s);
      else if (/^\d+\.\d+$/.test(s)) n = Number(s);
    }
    if (n == null || !Number.isFinite(n) || n <= 0) return null;
    if (n < 1e9) return 0;
    let ms;
    if (n < 1e11) ms = n * 1e3;
    else if (n < 1e14) ms = n;
    else if (n < 1e17) ms = n / 1e3;
    else ms = n / 1e6;
    ms = Math.round(ms);
    if (ms < MIN_TS || ms > Date.now() + FUTURE_LIMIT) return 0;
    return ms;
  }
  function normTs(value) {
    const r = parseEpochLike(value);
    return r === null ? 0 : r;
  }
  function fmtValid(ts) {
    return normTs(ts) || (typeof ts === 'number' && ts > MIN_TS && ts < Date.now() + FUTURE_LIMIT ? ts : 0);
  }

  const REL = [
    [/^(刚刚|现在|just now|今さっき)$/, 0],
    [/(\d+)\s*(秒钟?|seconds?|sec)/, 1000],
    [/(\d+)\s*(分钟|分鐘|分|minutes?|mins?)/, 60000],
    [/(\d+)\s*(小时|小時|hours?|hrs?|時間)/, 3600000],
    [/(\d+)\s*(天前|日天|days?)/, DAY],
    [/(\d+)\s*(周|星期|weeks?|週)/, 7 * DAY],
    [/(\d+)\s*(个月|個月|个月|months?|個月|か月前|月前)/, 30 * DAY],
    [/(\d+)\s*(年|years?)/, 365 * DAY],
  ];

  function parseCNDate(text, now = Date.now()) {
    const s = String(text || '').trim();
    if (!s) return 0;
    const viaNum = normTs(s);
    if (viaNum) return viaNum;
    let m;
    if ((m = s.match(/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?:\s*(\d{1,2}):(\d{2}))?/))) {
      return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)).getTime();
    }
    if ((m = s.match(/^(\d{1,2})[-/月](\d{1,2})日?(?:\s*(\d{1,2}):(\d{2}))?$/))) {
      const y = new Date(now).getFullYear();
      let t = new Date(y, +m[1] - 1, +m[2], +(m[3] || 0), +(m[4] || 0)).getTime();
      if (t > now + 6 * 3600000) t = new Date(y - 1, +m[1] - 1, +m[2], +(m[3] || 0), +(m[4] || 0)).getTime();
      return t;
    }
    if ((m = s.match(/^(昨天|前天)\s*(\d{1,2}):?(\d{2})?/))) {
      const d = new Date(now - (m[1] === '昨天' ? 1 : 2) * DAY);
      d.setHours(Number(m[2]) || 0, Number(m[3]) || 0, 0, 0);
      return d.getTime();
    }
    for (const [re, unit] of REL) {
      const mm = s.match(re);
      if (mm) return unit === 0 ? now : now - Number(mm[1]) * unit;
    }
    const iso = Date.parse(s);
    return Number.isNaN(iso) ? 0 : iso;
  }

  function toTs(value) {
    const n = normTs(value);
    if (n !== null) return n;
    return parseCNDate(String(value == null ? '' : value));
  }

  function fmtCN(ts, withTime = true) {
    const t = fmtValid(ts);
    if (!t) return '未知时间';
    const d = new Date(t);
    const date = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
    return withTime ? `${date} ${pad(d.getHours())}:${pad(d.getMinutes())}` : date;
  }
  const fmtDateTime = (ts) => fmtCN(ts, true);
  const fmtShort = (ts) => (fmtValid(ts) ? fmtCN(ts, true) : '时间未知');

  function dayLabel(ts) {
    const t = fmtValid(ts);
    if (!t) return '时间未知';
    const sod = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((sod(new Date()) - sod(new Date(t))) / DAY);
    if (diff === 0) return '今天';
    if (diff === 1) return '昨天';
    if (diff === 2) return '前天';
    return fmtCN(t, false);
  }

  function rel(ts) {
    const t = fmtValid(ts);
    if (!t) return '';
    const m = Math.round((Date.now() - t) / 60000);
    // only a real future gap is a scheduled item; clock skew must not print 预约中
    if (m < -1440) return '预约中';
    if (m < -2) return '即将开始';
    if (m < 1) return '刚刚';
    if (m < 60) return `${m} 分钟前`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h} 小时前`;
    const d = Math.round(h / 24);
    return d < 30 ? `${d} 天前` : `${Math.round(d / 30)} 个月前`;
  }

  function formatSpan(ms) {
    const m = Math.max(0, Math.round((ms || 0) / 60000));
    if (!m) return '';
    return m >= 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${m} 分`;
  }

  // mirrors core/notifyRules.liveEndLine so the card, the desktop popup and the
  // Telegram caption cannot drift apart in wording
  function liveEndLine(item) {
    const ex = (item && item.extra) || {};
    const start = Number(ex.startTs) || 0;
    const end = Number(ex.endTs) || (item && item.ts) || 0;
    const hm = (t) => {
      const d = new Date(t);
      return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    };
    if (ex.endApprox && !ex.endUnknown) {
      return start ? `开播 ${hm(start)}，最后确认直播中 ${hm(end)}（实际结束时间未监测到）` : `最后确认直播中 ${hm(end)}（实际结束时间未监测到）`;
    }
    if (ex.endUnknown || !end) return start ? `开播 ${hm(start)}，结束时间未监测到` : '直播结束（时间未监测到）';
    const mins = Number(ex.durationMin) || (start ? Math.max(1, Math.round((end - start) / 60000)) : 0);
    return `${start ? `本场 ${hm(start)} - ${hm(end)}` : `结束 ${hm(end)}`}${mins ? ` · ${formatSpan(mins * 60000)}` : ''}`;
  }

  global.YWT = { formatSpan, liveEndLine, normTs, parseEpochLike, fmtValid, parseCNDate, toTs, fmtCN, fmtDateTime, fmtShort, dayLabel, rel, MIN_TS, DAY };
})(typeof window !== 'undefined' ? window : globalThis);
