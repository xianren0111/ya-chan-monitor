'use strict';
/** the live card must state start/end so it cannot be mistaken for "still streaming" */
const test = require('node:test');
const assert = require('node:assert');

test('start/end stamps are produced for bilibili live items', async () => {
  const bl = require('../src/adapters/bilibiliLive');
  const { http } = require('../src/core/util');
  const st = { lastPollAt: Date.now() - 60000 };
  const r = await bl.check({ source: 'bilibiliLive', account: { key: '1', roomId: 22725947, label: '小小桃纸哟 · 直播 22725947' }, state: st, cfg: {}, http, log: () => {}, bilibiliCookies: '' });
  const it = (r.items || []).find((i) => i.kind === 'live_start');
  if (!it) return; // offline right now: nothing to assert
  assert.ok(it.extra.startTs > 0, 'platform start stamp present');
  assert.equal(it.extra.startSource, 'platform');
  assert.ok(Number.isFinite(it.extra.runningMin), 'already-running duration is separate from polling gap');
});

test('a finished stream yields start, end and duration', async () => {
  const bl = require('../src/adapters/bilibiliLive');
  const startIso = '2026-11-28 18:00:00';
  const http = async () => ({ ok: true, status: 200, text: '', json: { code: 0, data: { live_status: 0, room_id: 7, title: 't', live_time: startIso, online: 0, attention: 0 } }, headers: {} });
  const state = { live: true, liveStartSig: 'old', liveStartTs: Date.parse(startIso.replace(' ', 'T') + '+08:00'), startedAt: Date.parse(startIso.replace(' ', 'T') + '+08:00'), lastTitle: 't' };
  const r = await bl.check({ source: 'bilibiliLive', account: { key: '7', roomId: 7, label: 'L' }, state, cfg: {}, http, log: () => {}, bilibiliCookies: '' });
  const end = (r.items || []).find((i) => i.kind === 'live_end');
  assert.ok(end, 'live_end emitted');
  assert.equal(end.extra.startTs, Date.parse(startIso.replace(' ', 'T') + '+08:00'));
  assert.ok(end.extra.endTs >= end.extra.startTs);
  assert.ok(end.extra.durationMin >= 1, `duration computed: ${end.extra.durationMin}`);
  assert.equal(state.liveStartTs, null, 'session state cleared');
});

test('a live keyframe supplies and preserves the cover when user_cover is empty', async () => {
  const bl = require('../src/adapters/bilibiliLive');
  const poster = 'https://i0.hdslb.com/bfs/live/keyframe.jpg';
  const data = { live_status: 1, title: 'stream', live_time: '2026-11-29 08:00:00', user_cover: '', keyframe: poster };
  const ctx = {
    account: { key: '7' }, state: {}, cfg: {},
    http: async () => ({ ok: true, status: 200, json: { code: 0, data: { ...data } } }),
  };
  const start = await bl.check(ctx);
  assert.deepEqual(start.items[0].images, [poster]);
  assert.equal(ctx.state.lastCover, poster);
  assert.equal(ctx.state.snapshot.cover, poster);
  data.live_status = 0;
  data.keyframe = '';
  const end = await bl.check(ctx);
  assert.deepEqual(end.items[0].images, [poster], 'offline API omissions must not remove the cached keyframe');
});

test('the renderer prints 开播/结束 and never reuses the old ambiguous 预约中 label', () => {
  const fs = require('fs'), path = require('path');
  const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  assert.ok(app.includes('function liveTimesHtml('), 'timing renderer exists');
  // single source of truth: the card delegates to the shared formatter instead of
  // re-implementing the wording (which is how the approximate-end case got lost)
  assert.ok(app.includes('liveEndLine(it)'), 'card reuses the shared end formatter');
  assert.ok(!app.includes('结束 ${hm(end)}'), 'card must not re-implement end wording');
  const mirror = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'timefmt.js'), 'utf8');
  assert.ok(mirror.includes('function liveEndLine(') && mirror.includes('global.YWT'), 'mirror module exports it for the classic-script renderer');
  assert.ok(mirror.includes('最后确认直播中'), 'mirror keeps the approximate-end wording');
  assert.ok(app.includes('已播 '), 'running duration printed');
  assert.ok(app.includes("String(it.kind || '').startsWith('live') ? liveTimesHtml(it)"), 'applied to live cards in the feed');
  assert.ok(app.includes('lastEnd'), 'live board shows the previous session end');
});

test('relative label distinguishes skew, imminent and scheduled', () => {
  require('../src/renderer/timefmt.js');
  const { rel } = globalThis.YWT;
  const now = Date.now();
  assert.equal(rel(now + 7 * 60000), '即将开始', 'a few minutes ahead is not a reservation');
  assert.equal(rel(now + 2 * 3600000), '即将开始', 'a stream announced hours ahead is imminent');
  assert.equal(rel(now + 40 * 3600000), '预约中', 'a slot more than a day out is a reservation');
  assert.match(rel(now - 10 * 60000), /分钟前/);
});

test('the card header prints the separator once', () => {
  const fs = require('fs'), path = require('path');
  const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  assert.ok(!/`<i>· \$\{esc\(rel\(it\.ts\)\)\}<\/i>`/.test(app), 'no literal dot in markup (CSS adds it)');
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'styles.css'), 'utf8');
  assert.ok(css.includes('.when i::before'), 'separator rendered once, via CSS');
});

/* ---------------- 下播 notification (v1.6.5) ---------------- */

const nr = require('../src/core/notifyRules');
const { alertCaption } = require('../src/core/telegram');

const endItem = (extra = {}) => ({
  kind: 'live_end',
  source: 'bilibiliLive',
  accountId: '22725947',
  accountLabel: '小小桃纸哟 · 直播 22725947',
  title: '⏹ B站直播结束',
  text: '崩铁3.4主线！！',
  url: 'https://live.bilibili.com/22725947',
  extra,
  ts: Date.now(),
});
const S = (g) => ({ general: { notifications: true, sound: true, notifyOnLive: true, notifyOnLiveStart: true, notifyOnLiveEnd: true, keywordAlerts: [], ...g } });

test('下播 notifies, but quietly: normal urgency, no sound, and it states the span', () => {
  const now = Date.now();
  const it = endItem({ startTs: now - 240 * 60000, endTs: now - 199 * 60000, durationMin: 41 });
  const d = nr.decide(it, S({}), { now });
  assert.equal(d.send, true, 'end alerts do fire');
  assert.equal(d.urgent, false, 'end must not be critical');
  assert.equal(d.silent, true, 'end is delivered without a sound by default');
  assert.equal(d.important, true, 'but still worth pushing to Telegram');
  const title = nr.titleFor(it);
  assert.match(title, /已下播/);
  assert.match(title, /41 分/, `duration in the title: ${title}`);
});

test('开播 still breaks through quiet hours while 下播 respects them by default', () => {
  const at = new Date('2026-11-29T02:00:00').getTime();
  const qh = { enabled: true, from: '23:00', to: '07:00' };
  const start = { ...endItem({ startTs: at }), kind: 'live_start' };
  assert.equal(nr.decide(start, S({ quietHours: qh }), { now: at }).send, true, '开播 always gets through');
  const end = nr.decide(endItem({ startTs: at - 3600000, endTs: at }), S({ quietHours: qh }), { now: at });
  assert.equal(end.send, false, '下播 waits for the morning');
  assert.equal(end.reason, 'quiet hours');
  const allow = nr.decide(endItem({ startTs: at - 3600000, endTs: at }), S({ quietHours: qh, liveEndQuietHours: false }), { now: at });
  assert.equal(allow.send, true, 'opting out of quiet hours for 下播 works');
});

test('each switch can silence its own alert', () => {
  assert.equal(nr.decide(endItem({ startTs: Date.now() }), S({ notifyOnLiveEnd: false }), {}).send, false);
  assert.equal(nr.decide({ ...endItem({}), kind: 'live_start' }, S({ notifyOnLiveStart: false }), {}).send, false);
  assert.equal(nr.decide(endItem({ startTs: Date.now() }), S({ notifyOnLive: false }), {}).send, false, 'master switch still wins');
});

test('an end we never witnessed is reported as unknown, not as a huge session', () => {
  const it = endItem({ startTs: Date.now() - 8 * 3600000, endUnknown: true, unwatchedMin: 400 });
  const line = nr.liveEndLine(it);
  assert.match(line, /结束时间未监测到/, line);
  assert.ok(!/8 小时/.test(nr.titleFor(it)), 'must not claim an 8-hour session');
});

test('liveBoard exposes the previous session so the UI cannot say LIVE forever', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Manager } = require('../src/core/manager');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-board-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  const st = m.stateFor('bilibiliLive', '25760587');
  Object.assign(st, { live: false, liveStartTs: Date.now() - 200 * 60000, lastEnd: Date.now() - 160 * 60000, lastSeenLiveAt: Date.now() - 161 * 60000 });
  const row = m.liveBoard().find((r) => r.source === 'bilibiliLive' && String(r.accountKey) === '25760587');
  assert.ok(row, 'row exists');
  assert.equal(row.live, false);
  assert.ok(row.lastEnd > 0, 'previous end surfaced');
  assert.ok(m.liveBoard().some((r) => r.source === 'missevan'), '猫耳直播间 is on the board too');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an end that happened while the app slept is labelled as unobserved', () => {
  const it = endItem({ startTs: Date.now() - 6 * 3600000, endTs: Date.now() - 3 * 3600000, endApprox: true, unwatchedMin: 180, durationMin: 180 });
  const line = nr.liveEndLine(it);
  assert.match(line, /最后确认直播中/, line);
  assert.match(line, /实际结束时间未监测到|实际结束未监测到/);
  const exact = endItem({ startTs: Date.now() - 3 * 3600000, endTs: Date.now() - 2 * 3600000, durationMin: 60 });
  assert.doesNotMatch(nr.liveEndLine(exact), /未监测到/, 'a witnessed end stays precise');
  const cap = alertCaption({ emoji: '⏹', name: 'A', title: 'T', url: 'https://live.bilibili.com/1', startTs: Date.now() - 6 * 3600000, endTs: Date.now() - 3 * 3600000, endApprox: true, durationMin: 180 });
  assert.match(cap, /最后确认直播中/);
});

test('every end alert carries an image so Telegram renders a card, not text', async () => {
  const bl = require('../src/adapters/bilibiliLive');
  const room = (st, cover) => ({ ok: true, status: 200, text: '', json: { code: 0, data: { live_status: st, room_id: 1, title: 't', live_time: '2026-11-28 18:00:00', online: 1, attention: 2, user_cover: cover } }, headers: {} });
  let cur = room(1, 'https://i0.hdslb.com/live.jpg');
  const st = {};
  await bl.check({ source: 'bilibiliLive', account: { key: '1', roomId: 1, label: 'L' }, state: st, cfg: {}, http: async () => cur, log: () => {}, bilibiliCookies: '' });
  cur = room(2, ''); // cover gone after the stream
  const r = await bl.check({ source: 'bilibiliLive', account: { key: '1', roomId: 1, label: 'L' }, state: st, cfg: {}, http: async () => cur, log: () => {}, bilibiliCookies: '' });
  const end = (r.items || []).find((i) => i.kind === 'live_end');
  assert.ok(end, 'end item');
  assert.deepEqual(end.images, ['https://i0.hdslb.com/live.jpg'], 'falls back to the cached cover');
  assert.ok(end.extra.durationMin >= 1, 'duration present without the adapter being told');
});

test('captions never lose the person even when the caller passes almost nothing', () => {
  const { alertCaption } = require('../src/core/telegram');
  for (const minimal of [{}, { url: 'https://live.bilibili.com/999' }, { name: '', accountLabel: '   ' }]) {
    const cap = alertCaption(minimal);
    assert.ok(cap.trim().length > 0, 'caption is never empty');
    assert.match(cap.split('\n')[0], /<b>.+<\/b>/, `first line always bold-names someone: ${cap.split('\n')[0]}`);
  }
});
