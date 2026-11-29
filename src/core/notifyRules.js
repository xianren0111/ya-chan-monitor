'use strict';
/**
 * Pure notification policy (no Electron) so the rules are unit-testable:
 * quiet hours, per-kind switches, keyword escalation, burst coalescing.
 */

function parseHM(s, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || fallback));
  if (!m) return Number(fallback.split(':')[0]) * 60;
  return Number(m[1]) * 60 + Number(m[2]);
}

function inQuietHours(quiet, now = new Date()) {
  if (!quiet || !quiet.enabled) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  const from = parseHM(quiet.from, '23:00');
  const to = parseHM(quiet.to, '07:00');
  return from <= to ? cur >= from && cur <= to : cur >= from || cur <= to;
}

function matchesKeyword(item, words) {
  const hay = `${item.title || ''} ${item.text || ''} ${item.author || ''} ${item.extra?.topics || ''}`.toLowerCase();
  return (words || []).filter(Boolean).some((w) => hay.includes(String(w).toLowerCase()));
}

const isLiveKind = (item) => String(item.kind || '').startsWith('live') || !!item.live;

/** 「本场 4 小时 1 分」 style duration, or null when the session was never observed */
function formatSpan(ms) {
  const m = Math.max(0, Math.round((ms || 0) / 60000));
  if (!m) return '';
  return m >= 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${m} 分`;
}

/** human session line for live_end items, honest about unknown end times */
function liveEndLine(item) {
  const ex = (item && item.extra) || {};
  const start = Number(ex.startTs) || 0;
  const end = Number(ex.endTs) || 0;
  const hm = (t) => {
    const d = new Date(t);
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  if (ex.endApprox && !ex.endUnknown) {
    // we were asleep: we know it ended by now, not exactly when
    return start ? `本场 ${hm(start)} 开播，最后确认直播中 ${hm(end)}（实际结束时间未监测到）` : `直播已结束（最后确认 ${hm(end)}）`;
  }
  if (ex.endUnknown || !end) {
    return start ? `本场 ${hm(start)} 开播，结束时间未监测到` : '本场直播结束（时间未监测到）';
  }
  const dur = Number(ex.durationMin) ? `${ex.durationMin >= 60 ? `${Math.floor(ex.durationMin / 60)} 小时 ${ex.durationMin % 60} 分` : `${ex.durationMin} 分`}` : formatSpan(end - start);
  return `${start ? `本场 ${hm(start)} - ${hm(end)}` : `结束 ${hm(end)}`}${dur ? ` · ${dur}` : ''}`;
}

function titleFor(item) {
  const who = item.accountLabel || item.author || item.source;
  if (item.kind === 'live_start') return `🔴 开播 · ${who}`;
  if (item.kind === 'live_end') {
    const line = liveEndLine(item);
    return `⏹ 已下播 · ${who}${line ? `（${line.replace(/^本场 /, '').replace(/^结束 /, '')}）` : ''}`;
  }
  if (item.kind === 'live_update') return `📣 直播信息更新 · ${who}`;
  if (item.kind === 'live_upcoming') return `📅 直播预告 · ${who}`;
  if (item.kind === 'video') return `▶️ 新视频 · ${who}`;
  if (item.source === 'twitter') return `𝕏 新推文 · ${who}`;
  if (item.source === 'bilibiliDynamic') return `📝 B站动态 · ${who}`;
  if (item.source === 'qq') return `🐧 QQ 频道 · ${who}`;
  return who;
}

/**
 * decide(item, settings, {now, recent}) -> {send, reason, urgent, quiet}
 * `recent` is a mutable Map used to coalesce bursts per source+kind+account.
 */
function decide(item, settings, { now = Date.now(), recent = new Map(), coalesceMs = 90000 } = {}) {
  const g = settings.general || {};
  if (!g.notifications) return { send: false, reason: 'notifications off' };
  const live = isLiveKind(item);
  if (live && g.notifyOnLive === false) return { send: false, reason: 'live alerts off' };
  if (item.kind === 'live_start' && g.notifyOnLiveStart === false) return { send: false, reason: 'start alerts off' };
  if (item.kind === 'live_end' && g.notifyOnLiveEnd === false) return { send: false, reason: 'end alerts off' };
  if (item.kind === 'video' && g.notifyOnUpload === false) return { send: false, reason: 'upload alerts off' };
  if (item.kind === 'post' && g.notifyOnPosts === false) return { send: false, reason: 'post alerts off' };
  const isEnd = item.kind === 'live_end';
  // 开播 is always urgent (it is the whole point of the app); 下播 carries information but
  // must not scream, so it is normal urgency, optionally silent, and honours quiet hours
  const urgent = !isEnd && (matchesKeyword(item, g.keywordAlerts) || String(item.kind) === 'live_start');
  const quietHoursAppliesToThis = !isEnd || g.liveEndQuietHours !== false;
  const quiet = quietHoursAppliesToThis && inQuietHours(g.quietHours, new Date(now));
  if (quiet && !urgent) return { send: false, reason: 'quiet hours', quiet: true };
  if (isEnd) return { send: true, urgent: false, quiet, silent: g.liveEndSilent !== false, important: true };
  const key = `${item.source}:${live ? 'live' : item.kind}:${item.accountId}`;
  const last = recent.get(key) || 0;
  if (!live && !urgent && now - last < coalesceMs) return { send: false, reason: 'coalesced' };
  recent.set(key, now);
  return { send: true, urgent, quiet };
}

module.exports = {
  formatSpan,
  liveEndLine, decide, inQuietHours, matchesKeyword, isLiveKind, titleFor, parseHM };
