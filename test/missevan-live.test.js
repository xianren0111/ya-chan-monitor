'use strict';
const test = require('node:test');
const assert = require('node:assert');
const ms = require('../src/adapters/missevan');

const ROOM = '869215180';
function roomJson(over = {}) {
  return {
    code: 0,
    info: {
      room: {
        room_id: Number(ROOM),
        name: '【3D】温柔治愈你的疲惫',
        announcement: '今晚和大家聊聊天',
        cover_url: 'https://static.maoercdn.com/fmcovers/a.jpg',
        creator_id: 37680929,
        creator_username: 'Ya酱_やーちゃん',
        status: { open: 1, broadcasting: true, open_time: Date.now() - 3600e3, close_time: null, ...(over.status || {}) },
        statistics: { online: 4200, accumulation: 88000, attention_count: 6829, ...(over.statistics || {}) },
        ...(over.room || {}),
      },
      creator: { user_id: 37680929, username: 'Ya酱_やーちゃん' },
    },
  };
}
const EMPTY_LISTS = { code: 0, info: { Datas: [], pagination: { count: 0 } } };

function ctxOf(routes, account = { key: '37680929', missEvanId: 37680929, roomId: ROOM, label: 'やーちゃん · 猫耳FM' }) {
  const seen = [];
  const http = async (url, o) => {
    const u = String(url);
    seen.push(u);
    if (u.includes('/api/v2/live/')) return { ok: true, status: 200, json: routes.live(), text: '' };
    if (u.includes('/api/v2/chatroom/open/list')) return { ok: true, status: 200, json: routes.list ? routes.list() : { code: 0, info: { Datas: [] } }, text: '' };
    if (u.includes('missevan.com')) return { ok: true, status: 200, json: routes.feeds ? routes.feeds() : EMPTY_LISTS, text: '' };
    return { ok: false, status: 404, json: null, text: '' };
  };
  return { http, seen, ctx: { source: 'missevan', http, state: {}, cfg: {}, account, log: () => {} } };
}

test('fetchRoom reads the verified live contract', async () => {
  const { ctx } = ctxOf({ live: () => roomJson() });
  const r = await ms._internal.fetchRoom(ctx, ROOM);
  assert.equal(r.roomId, ROOM);
  assert.equal(r.open, true);
  assert.equal(r.creatorId, 37680929);
  assert.match(r.title, /温柔治愈/);
  assert.equal(r.url, `https://fm.missevan.com/live/${ROOM}`);
  assert.equal(r.online, 4200);
});

test('an on-air room yields a 开播 item that lights the live board', async () => {
  const { ctx } = ctxOf({ live: () => roomJson(), feeds: () => EMPTY_LISTS });
  const res = await ms.check(ctx);
  assert.equal(res.live, true, 'status row must show 直播中');
  assert.match(res.detail, /🔴 直播中/);
  const start = res.items.find((i) => i.kind === 'live_start');
  assert.ok(start, 'expected a live_start item');
  assert.equal(start.url, `https://fm.missevan.com/live/${ROOM}`);
  assert.equal(start.live, true);
  assert.equal(start.extra.roomId, ROOM);
  assert.match(start.title, /猫耳开播/);
});

test('the transition back to off-air produces a 下播 item with the duration', async () => {
  const open = Date.now() - 95 * 60000;
  const { ctx } = ctxOf({
    live: () => roomJson({ status: { open: 0, broadcasting: false, open_time: open, close_time: Date.now() } }),
    feeds: () => EMPTY_LISTS,
  });
  ctx.state.live = true; // it was streaming on the previous poll
  ctx.state.liveSince = open;
  const res = await ms.check(ctx);
  const end = res.items.find((i) => i.kind === 'live_end');
  assert.ok(end, 'expected a live_end item');
  assert.match(end.title, /猫耳下播/);
  assert.match(end.text, /约 95 分钟/);
  assert.equal(res.live, false);
  assert.equal(ctx.state.live, false);
});

test('offline with no room id configured says so instead of pretending', async () => {
  const { ctx } = ctxOf({ live: () => roomJson(), feeds: () => EMPTY_LISTS }, { key: '9', missEvanId: 9, label: '某人 · 猫耳FM' });
  const res = await ms.check(ctx);
  assert.equal(res.live, false);
  assert.match(res.detail, /未填猫耳直播间 id/);
});

test('a room id alone (no person id) is a valid account', async () => {
  const { ctx } = ctxOf({ live: () => roomJson() }, { key: ROOM, roomId: ROOM, label: 'やーちゃん · 猫耳FM' });
  const res = await ms.check(ctx);
  assert.equal(res.live, true);
  assert.ok(res.items.some((i) => i.kind === 'live_start'));
});

test('a disabled live monitor neither probes nor rediscovers the room', async () => {
  const { ctx, seen } = ctxOf({ live: () => roomJson() }, { key: '37680929', missEvanId: 37680929, live: false });
  ctx.state.discoveredRoom = ROOM;
  await ms.check(ctx);
  assert.ok(seen.length > 0, 'profile feeds still run');
  assert.ok(!seen.some((url) => url.includes('/api/v2/live/') || url.includes('/api/v2/chatroom/open/list')));
});

test('a room-only monitor does not request profile feeds', async () => {
  const { ctx, seen } = ctxOf({ live: () => roomJson() }, { key: `room-${ROOM}`, roomId: ROOM });
  await ms.check(ctx);
  assert.ok(seen.some((url) => url.includes('/api/v2/live/')));
  assert.ok(!seen.some((url) => !url.includes('/api/v2/live/')));
});

test('discovery learns the room id from the live list when none is configured', async () => {
  const { ctx } = ctxOf(
    {
      live: () => roomJson(),
      list: () => ({ code: 0, info: { Datas: [{ room_id: 111, creator_id: 5 }, { room_id: Number(ROOM), creator_id: 37680929 }] } }),
      feeds: () => EMPTY_LISTS,
    },
    { key: '37680929', missEvanId: 37680929, label: 'やーちゃん · 猫耳FM' }
  );
  const found = await ms._internal.discoverRoom(ctx, 37680929);
  assert.equal(found, ROOM, 'creator_id match must resolve the room');
  const res = await ms.check(ctx);
  assert.ok(res.roomId, 'and the account ends up with a room id for next time');
});

test('a dead room id is reported, not shown as healthy', async () => {
  const { ctx } = ctxOf({ live: () => ({ code: 501010000, info: '房间不存在' }), feeds: () => EMPTY_LISTS });
  const res = await ms.check(ctx);
  assert.match(res.detail, /直播间接口|不存在|无内容/);
  assert.equal(res.live, false);
});

test('the room API is not hammered faster than the live TTL', async () => {
  const { ctx, seen } = ctxOf({ live: () => roomJson(), feeds: () => EMPTY_LISTS });
  await ms.check(ctx);
  const after1 = seen.filter((u) => u.includes('/api/v2/live/')).length;
  await ms.check(ctx); // immediately again
  const after2 = seen.filter((u) => u.includes('/api/v2/live/')).length;
  assert.equal(after1, 1);
  assert.equal(after2, 1, 'a second call inside the TTL must reuse the cached live state');
});
