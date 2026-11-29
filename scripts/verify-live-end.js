'use strict';
/**
 * Simulates the whole alert chain for a stream that ends: adapter item -> accept() ->
 * notifyRules.decide() -> the Telegram router's urgentOnly gate. Prints where a 下播
 * notification dies, if anywhere.
 *   node scripts/verify-live-end.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Manager } = require('../src/core/manager');
const { decide, titleFor } = require('../src/core/notifyRules');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-end-'));
const events = [];
const m = new Manager({ dir, browser: { available: false }, onEvent: (k, p) => events.push(k) });
m.settings.general.notifications = true;
m.settings.general.notifyOnLive = true;
m.settings.telegram = { alerts: true, urgentOnly: true };
m.settings.bilibiliLive = {
  enabled: true,
  intervalMs: 45000,
  accounts: [{ key: '22725947', roomId: 22725947, label: '小小桃纸哟 · 直播 22725947', talent: 'taozi' }],
};
m.settings.talents = [{ key: 'taozi', name: '小小桃纸哟', enabled: true, biliRoom: '22725947' }];

let live = true;
const start = Date.now() - 150 * 60000;
const { http } = require('../src/core/util');
const stub = async (url) => {
  const u = String(url);
  if (u.includes('finger/spi')) return { ok: true, status: 200, json: { code: 0, data: { b_3: 'B3' } }, text: '', headers: {} };
  if (u.includes('web-interface/nav')) return { ok: true, status: 200, json: { code: 0, data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/aa11bb22cc33dd44.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/ee55ff66gg77hh88.png' } } }, text: '', headers: {} };
  if (u.includes('feed/space')) return { ok: true, status: 200, json: { code: 0, data: { items: [], has_more: false, offset: '' } }, text: '', headers: {} };
  if (u.includes('/room/v1/Room/get_info'))
    return {
      ok: true,
      status: 200,
      text: '',
      json: { code: 0, data: { live_status: live ? 1 : 2, room_id: 22725947, title: '崩铁3.4主线！！', live_time: '2026-11-28 18:29:54', online: live ? 9000 : 0, attention: 230000, user_cover: 'https://i0.hdslb.com/c.jpg', area_name: '游戏' } },
      headers: {},
    };
  return http(u);
};
m.http = stub;
const bl = m.adapter('bilibiliLive');

(async () => {
  // poll 1: live
  const r1 = await m.check('bilibiliLive');
  const startItem = m.items.find((i) => i.kind === 'live_start');
  console.log('开播 poll -> items', (r1.items || []).length, '| fresh', r1.items.length, '| state.live =', m.stateFor('bilibiliLive', '22725947').live);
  console.log('  decide(live_start) =', JSON.stringify(decide(startItem, m.settings, {})));

  // poll 2: stream ends (B站 reports live_status=2 / round)
  live = false;
  const r2 = await m.check('bilibiliLive');
  const endItem = m.items.find((i) => i.kind === 'live_end');
  console.log('下播 poll -> items', (r2.items || []).length, '| fresh', (r2.items || []).length);
  if (!endItem) {
    console.log('!! NO live_end ITEM WAS PRODUCED');
  } else {
    console.log('  end item:', JSON.stringify({ kind: endItem.kind, title: endItem.title, live: endItem.live, read: endItem.read, freshIncluded: (r2.items || []).some((i) => i.id === endItem.id), extra: endItem.extra }));
    const now = Date.now();
    console.log('  decide(live_end) =', JSON.stringify(decide(endItem, m.settings, { now })));
    const urgent = String(endItem.kind).startsWith('live') || !!endItem.live;
    console.log('  telegram urgentOnly gate passes?', urgent, '(urgentOnly=true means only urgent items are pushed)');
    void start;
  }
  console.log('events:', [...new Set(events)].join(','));

  // --- second scenario: app was NOT running while the stream ended ---
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-end2-'));
  const m2 = new Manager({ dir: dir2, browser: { available: false }, onEvent: () => {} });
  m2.settings.general = { ...m2.settings.general, notifications: true, notifyOnLive: true, notifyOnLiveEnd: true, liveEndSilent: true, liveEndQuietHours: true };
  m2.settings.bilibiliLive = { enabled: true, intervalMs: 45000, accounts: [{ key: '22529843', roomId: 22529843, label: '卡诺娅Kanoa · 直播 22529843', talent: 'kanoa' }] };
  const st2 = m2.stateFor('bilibiliLive', '22529843');
  // state says it went live 6h ago and we last saw it live 3h ago, then the app slept
  Object.assign(st2, { live: true, liveStartSig: 'x|t', liveStartTs: Date.now() - 6 * 3600000, startedAt: Date.now() - 6 * 3600000, lastSeenLiveAt: Date.now() - 3 * 3600000, lastTitle: '旧标题' });
  const r3 = await m2.check('bilibiliLive');
  const e2 = (r3.items || []).find((i) => i.kind === 'live_end');
  if (e2) {
    console.log('asleep scenario end extra:', JSON.stringify({ startTs: !!e2.extra.startTs, endUnknown: e2.extra.endUnknown, durationMin: e2.extra.durationMin, unwatchedMin: e2.extra.unwatchedMin }));
    console.log('  title:', titleFor(e2));
    console.log('  decide:', JSON.stringify(decide(e2, m2.settings, { now: Date.now() })));
  } else console.log('!! no end item in the asleep scenario');
  fs.rmSync(dir2, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
})();
