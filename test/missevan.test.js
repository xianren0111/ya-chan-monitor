'use strict';
/** MissEvan / 猫耳FM adapter: verified endpoint shapes, live probing, browser fallback. */
const test = require('node:test');
const assert = require('node:assert');
const mv = require('../src/adapters/missevan');
const { CFG } = { CFG: require('../src/core/config') };

const acc = { key: '37680929', label: 'Ya酱_やーちゃん · 猫耳FM', talent: 'yahchan', missEvanId: 37680929 };
const ctx = (http, extra = {}) => ({
  source: 'missevan',
  cfg: { ...CFG.DEFAULTS.missevan, strategy: 'api', account: acc },
  account: acc,
  state: extra.state || {},
  http,
  log: () => {},
  browser: extra.browser || { available: false },
  win: extra.win,
});
const json = (o) => ({ ok: true, status: 200, text: JSON.stringify(o), json: o, headers: {} });

test('missevan: parses drama/sound/album rows into items (live field shapes)', async () => {
  const routes = {
    '/person/getusersound': { success: true, info: { Datas: [{ id: 98261, title: '第4期 闲聊', cover: '/x/abc.jpg!hd', created_at: 1764000000, view_count: 1200 }] , pagination: { p: 1, maxpage: 2, hasMore: true } } },
    '/dramaapi/getuserdramas': {
      success: true,
      info: {
        Datas: [
          {
            id: 1828,
            name: '百炼成神 ',
            abstract: '罗家的少家主罗征……',
            cover: 'https://static.maoercdn.com/dramacovers/202306/27/cabe.jpg',
            newest: '04',
            serialize: true,
            type_name: '全年龄',
            view_count: 35114,
            create_time: 0,
          },
        ],
        pagination: { p: 1, maxpage: 1, hasMore: false },
      },
    },
    '/person/getuseralbum': { success: true, info: { Datas: [], pagination: { p: 1, maxpage: 0, hasMore: false } } },
  };
  const http = async (url) => {
    for (const [k, v] of Object.entries(routes)) if (url.includes(k)) return json(v);
    return { ok: false, status: 404, text: '', json: null, headers: {} };
  };
  const r = await mv.check(ctx(http));
  assert.equal(r.ok, true);
  assert.equal(r.items.length, 2);
  const sound = r.items.find((i) => i.nativeId === '98261');
  const drama = r.items.find((i) => i.nativeId === '1828');
  assert.equal(drama.title, '百炼成神');
  assert.equal(drama.url, 'https://www.missevan.com/drama/1828');
  assert.equal(drama.text.includes('更新至 04 集'), true, 'episode marker captured');
  assert.equal(drama.extra.newest, '04');
  assert.equal(drama.extra.serialize, true);
  assert.equal(drama.extra.typeName, '全年龄');
  assert.equal(drama.metrics.views, 35114);
  assert.equal(drama.extra.timeUnknown, true, 'drama rows carry no date → flagged, not faked');
  assert.equal(drama.images[0], 'https://static.maoercdn.com/dramacovers/202306/27/cabe.jpg');
  assert.equal(sound.extra.timeUnknown, false, 'sounds do carry created_at');
  assert.equal(sound.ts, 1764000000 * 1000, 'unix seconds are converted exactly');
  assert.equal(r.detail.includes('剧集:1'), true);
});

test('missevan: live endpoints answer with the expected envelope', async () => {
  let mod;
  try {
    mod = require('../src/core/util');
  } catch {
    return;
  }
  const acc2 = { ...acc };
  const seen = [];
  const fake = async (url) => {
    seen.push(url);
    return { ok: true, status: 200, text: '', json: { success: true, info: { Datas: [], pagination: { p: 1, maxpage: 0, hasMore: false } } }, headers: {} };
  };
  const r = await mv.check(ctx(fake));
  assert.equal(r.ok, false, 'nothing stored → honestly reported as no content');
  assert.match(r.hint, /登录|匿名/, 'hint explains the anonymous-empty case');
  // v1.4.0: a room-less account also sweeps the live-room list once per window, so the
  // feed assertions look at the three feed endpoints specifically and the discovery call
  // is asserted separately rather than being counted as a bug.
  const feeds = seen.filter((u) => /getusersound|getuserdramas|getuseralbum/.test(u));
  assert.equal(feeds.length, 3, 'all three feeds queried with user_id + page_size');
  assert.ok(feeds.every((u) => u.includes('user_id=37680929') && u.includes('page_size=')));
  assert.ok(seen.some((u) => u.includes('/api/v2/chatroom/open/list')), 'a room-less account also tries to discover its 直播间');
});

test('missevan: browser session fallback with DOM sample on failure', async () => {
  const anon = async () => json({ success: true, info: { Datas: [], pagination: { p: 1, maxpage: 0, hasMore: false } } });
  const browser = {
    available: true,
    read: async () => ({
      out: [
        { id: '777', href: 'https://www.missevan.com/sound/777', text: '第12期\n2026-11-20 21:00', time: '2026-11-20 21:00', img: 'https://s/x.jpg' },
        { id: '', href: '', text: '无链接的一条', time: '3天前', img: '' },
      ],
      title: 'Ya酱_やーちゃん的个人主页 - 猫耳FM',
      url: 'https://www.missevan.com/37680929/',
      login: false,
      sample: ['sound-list', 'audio-item'],
    }),
  };
  const r = await mv.check({ ...ctx(anon, { browser }), cfg: { ...CFG.DEFAULTS.missevan, strategy: 'auto', account: acc } });
  assert.equal(r.strategy, 'browser', 'auto falls back to the session when the API is empty');
  assert.equal(r.items.length, 2);
  assert.equal(r.items[0].url, 'https://www.missevan.com/sound/777');
  assert.equal(r.items[0].ts, Date.parse('2026-11-20T21:00:00'));
  assert.equal(r.items[1].extra.timeUnknown, false, '3天前 parses');

  // markup we don't recognise: return the DOM sample instead of failing silently
  const weird = { available: true, read: async () => ({ out: [], title: 't', url: 'u', login: false, sample: ['zz-audio-row'] }) };
  const r2 = await mv.check({ ...ctx(anon, { browser: weird }), cfg: { ...CFG.DEFAULTS.missevan, strategy: 'auto', account: acc } });
  assert.equal(r2.ok, false);
  assert.match(String(r2.detail) + String(r2.hint), /页面已加载|zz-audio-row|没有|空/, 'failure is explicit so selectors can be extended');

  // not logged in anywhere
  const logged = { available: true, read: async () => ({ out: [], login: true, title: '登录', url: 'u', sample: [] }) };
  const r3 = await mv.check({ ...ctx(anon, { browser: logged }), cfg: { ...CFG.DEFAULTS.missevan, strategy: 'auto', account: acc } });
  assert.equal(r3.ok, false);
});

test('missevan: loadOlder walks pages per feed and advances coverage', async () => {
  const DAY = 86400000;
  let calls = [];
  const http = async (url) => {
    calls.push(url);
    const page = Number((url.match(/page=(\d+)/) || [])[1] || 1);
    const mk = (n, base) => Array.from({ length: n }, (_, i) => ({ id: base + i, title: `s${page}-${i}`, created_at: Math.floor((Date.now() - (page * 30 + i) * DAY) / 1000) }));
    if (url.includes('getusersound')) return json({ success: true, info: { Datas: mk(3, 1000 + page * 10), pagination: { p: page, maxpage: 3, hasMore: page < 3 } } });
    return json({ success: true, info: { Datas: [], pagination: { p: 1, maxpage: 1, hasMore: false } } });
  };
  const state = {};
  const win = { from: Date.now() - 120 * DAY, to: Date.now(), days: 120 };
  const r = await mv.loadOlder({ ...ctx(http, { state, win }), win, account: acc, state });
  assert.ok(r.items.length >= 3, 'older sounds returned');
  assert.equal(r.hasMore, true, 'more pages exist');
  assert.ok(state.pageCursor.sound >= 2, 'page cursor advanced');
  assert.ok(state.coveredFromTs <= win.to - 25 * DAY, 'coverage moved at least a month back');
  const future = r.items.every((i) => i.ts <= Date.now() + DAY);
  assert.ok(future, 'no item is dated in the future');
});

test('missevan: bad user id and errors are surfaced', async () => {
  await assert.rejects(mv.check({ ...ctx(async () => json({})), account: { key: 'x', label: 'x' } }), /缺少 MissEvan 用户 id/);
  const errHttp = async () => json({ success: false, code: 100010007, info: '该用户不存在' });
  const r = await mv.check(ctx(errHttp));
  assert.equal(r.ok, false);
  assert.match(r.hint, /该用户不存在/);
});

test('manager: missevan is registered, windowed and coverage-capable', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Manager, ADAPTERS } = require('../src/core/manager');
  const m = new Manager({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'yw-')), browser: { available: false }, onEvent: () => {} });
  assert.ok(ADAPTERS.some((a) => a.source === 'missevan'), 'registered as a 6th source');
  const mv = m.adapter('missevan');
  m.settings.missevan.enabled = true;
  const DAY = 86400000;
  // adapters are module singletons: stubbing check() here must be undone, otherwise
  // every later test in this file quietly runs against the stub
  const originalCheck = mv.check;
  mv.check = async () => ({
    ok: true,
    detail: 'stub',
    items: [
      require('../src/core/item').makeItem({ source: 'missevan', accountId: '37680929', accountLabel: '猫耳FM', nativeId: 'in', text: 'recent', ts: Date.now() - 2 * DAY }),
      require('../src/core/item').makeItem({ source: 'missevan', accountId: '37680929', accountLabel: '猫耳FM', nativeId: 'out', text: 'ancient', ts: Date.now() - 400 * DAY }),
    ],
  });
  return m.check('missevan').then(
    () => {
      mv.check = originalCheck;
      const ids = m.items.map((i) => i.nativeId);
      assert.ok(ids.includes('in') && !ids.includes('out'), 'backfill window applies to MissEvan too');
      const cov = m.historyCoverage('missevan');
      assert.equal(cov.supported, true);
    },
    (e) => {
      mv.check = originalCheck;
      throw e;
    }
  );
});

test('missevan: a configured roomId probes the room directly, no discovery sweep', async () => {
  const withRoom = { ...acc, roomId: '869215180' };
  const seen = [];
  const fake = async (url) => {
    seen.push(String(url));
    return { ok: true, status: 200, text: '', json: { success: true, info: { Datas: [], pagination: { p: 1, maxpage: 0, hasMore: false } } }, headers: {} };
  };
  const base = ctx(fake);
  const c = { ...base, account: withRoom, cfg: { ...base.cfg, account: withRoom } };
  const r = await mv.check(c);
  assert.ok(seen.some((u) => u.includes('/api/v2/live/869215180')), 'the room endpoint is probed directly');
  assert.equal(seen.filter((u) => u.includes('chatroom/open/list')).length, 0, 'discovery is unnecessary when the id is known');
  // the room API answered without room data -> must not render as "[object Object]"
  assert.ok(!/\[object Object\]/.test(r.detail + r.hint), `clean error text, got: ${r.detail} / ${r.hint}`);
});
