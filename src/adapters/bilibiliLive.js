'use strict';
/**
 * Bilibili live room monitor (https://live.bilibili.com/25760587).
 * Supports the desktop browser's hydrated room page and the public room API:
 *   /room/v1/Room/get_info  -> live_status 0=offline 1=live 2=round
 *   /room/v1/Room/getStatus is retired; /xlive/web-room/v1/index/getInfoByRoom
 *   is risk-controlled (-352), so get_info is the reliable poll target.
 * Emits kind=live_start / live_end items and keeps a live-session record.
 */
const { makeItem } = require('../core/item');
const { biliData } = require('../core/util');
const { cnTime, normTs } = require('../core/timefmt');

const SOURCE = 'bilibiliLive';

const ROOM_SCRIPT = `(() => {
  const page = window.__NEPTUNE_IS_MY_WAIFU__;
  return JSON.stringify({ init: page && page.roomInitRes, room: page && page.roomInfoRes });
})()`;

async function fetchBrowserRoom(ctx, roomId) {
  if (!(ctx.browser && ctx.browser.available)) {
    const err = new Error('Bilibili browser-only mode requires the desktop browser session');
    err.hint = '请启用桌面版的内置浏览器会话，并登录 Bilibili。网页版、安卓和无界面模式暂不支持此策略；不会自动改用 API。';
    throw err;
  }
  const res = await ctx.browser.read(`https://live.bilibili.com/${roomId}`, {
    partition: 'persist:bilibili',
    preventPlayback: true,
    waitSelector: '#live-player, .room-info-ctnr',
    script: ROOM_SCRIPT,
  });
  if (!res || res.error) throw new Error((res && res.error) || 'Bilibili room page read failed');
  const init = res.init && res.init.code === 0 && res.init.data;
  const info = res.room && res.room.code === 0 && res.room.data && res.room.data.room_info;
  if (!init || !info) throw new Error('Bilibili room page metadata unavailable; live state was not changed');
  if (![init.room_id, init.short_id, info.room_id, info.short_id].some((id) => Number(id) === roomId)) {
    throw new Error('Bilibili room page ID mismatch; live state was not changed');
  }
  const status = Number(init.live_status);
  if (![0, 1, 2, '0', '1', '2'].includes(init.live_status)) {
    throw new Error('Bilibili room page live status unavailable; live state was not changed');
  }
  const start = info.live_start_time || init.live_time || '';
  const epoch = normTs(start);
  const anchor = res.room.data.anchor_info?.base_info || {};
  return {
    ...info,
    face: anchor.face || '',
    live_status: status,
    // The state machine consumes Beijing wall time, not an unzoned epoch string.
    live_time: epoch ? new Date(epoch + 480 * 60000).toISOString().slice(0, 19).replace('T', ' ') : start,
    user_cover: info.cover || info.user_cover || '',
  };
}

async function fetchRoom(http, roomId, cookies) {
  const res = await http(`https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${roomId}`, {
    headers: cookies ? { cookie: cookies } : {},
  });
  const data = biliData(res);
  if (!data) {
    const err = new Error(res.json?.message || res.error || 'room api failed');
    err.hint =
      res.status === 412 || res.json?.code === -412
        ? 'Bilibili risk control: add a cookie in Settings (or run the browser check).'
        : '';
    throw err;
  }
  return data;
}

module.exports = {
  _internal: { ROOM_SCRIPT, fetchBrowserRoom },
  source: SOURCE,
  label: 'Bilibili 直播',
  kind: 'live',
  icon: '🔴',
  // 直播间没有公开的历史记录接口（getRecord / getHistoryRecord 均已下线，实测
  // code 1000003 「方法未找到」），往期的开播记录在 B站动态里，由 bilibiliDynamic 回溯
  history: false,
  historyHow: '直播间无公开历史接口；往期开播记录请用「Bilibili 动态」的回溯',
  async check(ctx) {
    const { account, state, http, log } = ctx;
    const room = Number(account.roomId || account.key);
    if (!room) throw new Error('missing roomId');

    let strategy = ctx.cfg.strategy || 'api';
    let info;
    if (strategy === 'browser') {
      info = await fetchBrowserRoom(ctx, room);
    } else {
      try {
        info = await fetchRoom(http, room, ctx.bilibiliCookies || ctx.cfg.cookies);
        strategy = 'api';
      } catch (e) {
        if (strategy !== 'auto' || !(ctx.browser && ctx.browser.available)) throw e;
        log && log(`${SOURCE} API failed; trying browser session: ${e.message}`);
        info = await fetchBrowserRoom(ctx, room);
        strategy = 'browser';
      }
    }
    const cover = info.user_cover || info.keyframe || '';
    const rawAvatar = String(info.face || '').trim().replace(/^\/\//, 'https://');
    if (/^https?:\/\//i.test(rawAvatar) && rawAvatar !== cover) state.lastAvatar = rawAvatar;
    const avatar = state.lastAvatar || '';
    const prevPollAt = state.lastPollAt || 0;
    state.lastPollAt = Date.now();
    const live = Number(info.live_status) === 1;
    const wasLive = !!state.live;
    const items = [];
    const now = Date.now();
    const reportedStart = normTs(cnTime(info.live_time));
    const platformStart = reportedStart && reportedStart <= now + 90000 ? reportedStart : 0;
    const previousStart = normTs(cnTime(state.snapshot?.liveTime)) ||
      normTs(cnTime(String(state.liveStartSig || '').split('|').pop()));
    const newSession = live && (!wasLive || !!(platformStart && previousStart && platformStart !== previousStart));
    if (live && (newSession || !state.liveSessionId)) {
      state.liveSessionId = newSession ? platformStart || now : state.liveStartTs || platformStart || now;
    }
    if (newSession) state.liveStartTs = platformStart || now;
    let liveStartItem = null;

    if (live) {
      liveStartItem = makeItem({
        source: SOURCE,
        accountId: String(room),
        accountLabel: account.label || `B站直播间 ${room}`,
        id: `${SOURCE}:${room}:start:${state.liveSessionId}`,
        kind: 'live_start',
        title: '🔴 B站开播了！',
        text: info.title || '',
        url: `https://live.bilibili.com/${room}`,
        author: account.label || 'やーちゃん',
        avatar,
        images: [cover].filter(Boolean),
        ts: platformStart || state.liveStartTs || now,
        live: true,
        nativeId: String(room),
        metrics: { online: Number(info.online) || 0, followers: Number(info.attention) || 0 },
        extra: { area: info.area_name, parentArea: info.parent_area_name, liveTime: info.live_time, startTs: platformStart || state.liveStartTs || now, startSource: platformStart ? 'platform' : 'observed', currentLive: true, runningMin: Math.max(0, Math.round((now - (platformStart || state.liveStartTs || now)) / 60000)), pollDelayMin: prevPollAt ? Math.max(0, Math.round((now - prevPollAt) / 60000)) : null },
      });
    }
    if (live && (newSession || state.liveStartSig !== liveSig(info))) {
      const already = !newSession && !!state.liveStartSig;
      const item = already ? makeItem({
        ...liveStartItem,
        id: `${SOURCE}:${room}:upd:${state.liveSessionId}:${now}:${encodeURIComponent(liveSig(info))}`,
        kind: 'live_update',
        title: '直播标题更新',
      }) : liveStartItem;
      items.push(item);
      if (!already) {
        const started = platformStart || state.liveStartTs || now;
        const delayMin = Math.max(0, Math.round((Date.now() - started) / 60000));
        state.lastStart = started;
        state.lastDelayMin = delayMin;
        state.lastPollGapMin = prevPollAt ? Math.max(0, Math.round((Date.now() - prevPollAt) / 60000)) : null;
        log && log(`${SOURCE} room ${room} is LIVE (platform start ${info.live_time || '?'}, detected after ${delayMin} min${state.lastPollAt ? `, ${Math.max(0, Math.round((Date.now() - state.lastPollAt) / 60000))} min since last poll` : ', first detection'})`);
      }
      state.startedAt = already ? state.startedAt : Date.now();
      state.lastStart = platformStart || state.liveStartTs || now;
      state.liveStartSig = liveSig(info);
    } else if (!live && wasLive) {
      items.push(
        makeItem({
          source: SOURCE,
          accountId: String(room),
          accountLabel: account.label || `B站直播间 ${room}`,
          id: `${SOURCE}:${room}:end:${Date.now()}`,
          kind: 'live_end',
          title: '⏹ B站直播结束',
          text: (() => {
            const gap = state.lastSeenLiveAt ? Math.round((Date.now() - state.lastSeenLiveAt) / 60000) : 0;
            return [state.lastTitle || info.title || '', gap > 3 ? `（程序于 ${Math.round(gap / 60) || 1} 小时后才发现已结束）` : ''].filter(Boolean).join(' ');
          })(),
          url: `https://live.bilibili.com/${room}`,
          live: false,
          nativeId: String(room),
          ts: Date.now(),
          // the 下播 alert needs a cover as well; B站 can stop returning it once the
          // stream is over, so fall back to the copy saved while it was live
          avatar,
          images: [cover || state.lastCover].filter(Boolean),
          // prefer the platform's start stamp; state.startedAt only marks when WE noticed
          extra: (() => {
            const st0 = state.liveStartTs || cnTime(info.live_time) || state.startedAt || 0;
            const lastSeen = state.lastSeenLiveAt || 0;
            const gap = lastSeen ? Date.now() - lastSeen : 0;
            // we only know it was still live at lastSeen; the real end is anywhere between
            // then and now, so quote the observed bound and flag the uncertainty instead
            // of inflating the session by however long the app was asleep
            const endTs = lastSeen || Date.now();
            const endUnknown = !lastSeen;
            return {
              startTs: st0 || null,
              endTs,
              // >2h without a sighting means the app was not watching; do not claim that as runtime
              durationMin: st0 ? Math.max(1, Math.round((endTs - st0) / 60000)) : null,
              durationSource: st0 ? 'live_time' : 'observed',
              endUnknown,
              detectedAt: Date.now(),
              unwatchedMin: gap ? Math.round(gap / 60000) : 0,
              // if we were asleep when it ended, the sighting time is only an upper bound
              endApprox: gap > 5 * 60000,
            };
          })(),
        })
      );
      state.liveStartSig = null;
      state.startedAt = null;
      state.liveStartTs = null;
      state.liveSessionId = null;
      state.lastEnd = Date.now();
      log && log(`${SOURCE} room ${room} ended`);
    }

    if (live) state.lastSeenLiveAt = Date.now();
    if (live && cover) state.lastCover = cover;
    state.live = live;
    state.liveStartTs = live ? platformStart || state.liveStartTs || now : null;
    state.lastTitle = info.title;
    state.snapshot = {
      live,
      title: info.title,
      area: info.area_name,
      online: Number(info.online) || 0,
      cover,
      startedAt: state.startedAt || null,
      followers: Number(info.attention) || 0,
      liveTime: info.live_time,
      lastStart: state.lastStart || null,
      lastEnd: state.lastEnd || null,
    };
    return {
      items,
      liveStartItem,
      ok: true,
      strategy,
      live,
      detail: live ? `LIVE · ${String(info.title || '').slice(0, 40)}` : `待播 · ${String(info.title || '').slice(0, 40)}`,
    };
  },
};

function liveSig(info) {
  return `${info.title}|${info.live_time}`;
}
