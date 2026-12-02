'use strict';
/**
 * Two reported production symptoms:
 *  1) 「动态拿不到」while logged in (and a 正常 status that hid the real cause);
 *  2) 「新艺名」staying in the sidebar after renaming the person in 设置.
 */
const test = require('node:test');
const assert = require('node:assert');
const { mergeAccounts, deriveAccounts } = require('../src/core/talent');
const bd = require('../src/adapters/bilibiliDynamic');
const { Manager } = require('../src/core/manager');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('node:vm');

const WBI_JSON = { code: 0, data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/aa11bb22cc33dd44.json', sub_url: 'https://i0.hdslb.com/bfs/wbi/ee55ff66gg77hh88.json' } } };
const SPI = { code: 0, data: { b_3: 'BUVIDXXX' } };

/** feed of N parsed-looking dynamics */
function feed(items, offset = 'OFF1') {
  return { code: 0, message: '0', data: { items, has_more: true, offset } };
}
const rawDyn = (id, text) => ({
  id,
  modules: {
    module_author: { name: 'やーちゃん', pub_time: '1小时前', mid: 1377545740 },
    module_dynamic: { desc: { text }, major: {} },
    module_stat: {},
  },
});

function mockHttp({ dynResponses }) {
  const seen = [];
  const http = async (url, opts) => {
    const u = String(url);
    seen.push({ url: u, cookie: (opts && opts.headers && opts.headers.cookie) || '' });
    if (u.includes('/web-interface/nav')) return { ok: true, status: 200, json: WBI_JSON, text: '' };
    if (u.includes('/finger/spi')) return { ok: true, status: 200, json: CSPI, text: '' };
    if (u.includes('web-dynamic/v1/feed/space')) {
      const next = dynResponses.shift();
      return { ok: true, status: 200, json: next || { code: 0, data: { items: [] } }, text: '' };
    }
    return { ok: false, status: 404, json: null, text: '' };
  };
  return { http, seen };
}
const ctxOf = (http, extra = {}) => ({
  source: 'bilibiliDynamic',
  http,
  state: {},
  cfg: { strategy: 'auto' },
  account: { key: '1377545740', mid: 1377545740, label: 'やーちゃん · B站动态' },
  browser: null,
  log: () => {},
  ...extra,
});

test('Bilibili browser-only dynamic polling preserves long IDs and never requests polling or history APIs', async () => {
  const id = '1234567890123456789';
  const url = `https://t.bilibili.com/${id}`;
  const node = {
    querySelector: (selector) => selector.startsWith('a[') ? { href: url } : { innerText: '网页动态' },
    querySelectorAll: () => [],
  };
  const ctx = ctxOf(async () => { assert.fail('browser-only must not call HTTP'); }, {
    cfg: { strategy: 'browser' },
    browser: {
      available: true,
      read: async (page, opts) => {
        assert.match(page, /space\.bilibili\.com\/1377545740\/dynamic/);
        return JSON.parse(vm.runInNewContext(opts.script, {
          document: { querySelectorAll: () => [node], title: '动态', body: { innerText: '会员' } },
        }));
      },
    },
  });
  const r = await bd.check(ctx);
  assert.equal(r.ok, true);
  assert.equal(r.strategy, 'browser');
  assert.equal(r.items[0].nativeId, id);
  assert.equal(r.items[0].url, url);
  assert.match((await bd.loadOlder(ctx)).unsupported, /不调用历史 API/);
});

test('Bilibili browser-only dynamic failures are explicit and do not fall back to HTTP', async () => {
  const ctx = ctxOf(async () => { assert.fail('no API fallback'); }, { cfg: { strategy: 'browser' } });
  await assert.rejects(bd.check(ctx), /requires the desktop browser session/);
  ctx.browser = { available: true, read: async () => ({ error: 'page blocked' }) };
  const r = await bd.check(ctx);
  assert.equal(r.ok, false);
  assert.match(r.detail, /page blocked/);
  assert.match(r.hint, /不会自动调用 API/);
});

test('click-only Bilibili cards read their own string ID and content from loaded Vue data or DOM attributes', async () => {
  const id = '1234567890123456789';
  const raw = rawDyn(id, '11月29日 20:00 START · 直播预约');
  raw.id_str = id;
  raw.modules.module_author.pub_ts = Math.floor(Date.now() / 1000);
  raw.modules.module_dynamic.major = { draw: { items: [{ src: 'https://img.example/cover.jpg' }] } };
  const states = [
    { __vue__: { $props: { item: raw } } },
    { __vue__: { $data: { item: raw } } },
    { __vueParentComponent: { props: { item: raw } } },
    { getAttribute: (name) => name === 'data-did' ? id : null },
  ];
  for (const state of states) {
    const ctx = ctxOf(async () => { assert.fail('read loaded page data, never call API'); }, {
      cfg: { strategy: 'browser' },
      browser: { available: true, read: async (_url, opts) => JSON.parse(vm.runInNewContext(opts.script, {
        document: { title: '动态', body: { innerText: '会员' }, querySelectorAll: () => [{
          ...state, querySelector: (selector) => selector.startsWith('a[') ? null : { innerText: 'Visible text' },
          querySelectorAll: () => [],
        }] },
      })) },
    });
    const result = await bd.check(ctx);
    assert.equal(result.ok, true);
    assert.equal(result.items[0].nativeId, id);
    assert.equal(result.items[0].url, `https://t.bilibili.com/${id}`);
    if (!state.getAttribute) {
      assert.equal(result.items[0].text, raw.modules.module_dynamic.desc.text);
      assert.deepEqual(result.items[0].images, ['https://img.example/cover.jpg']);
      assert.equal(result.items[0].ts, raw.modules.module_author.pub_ts * 1000);
    }
  }
});

test('loaded Bilibili card identity wins over a quoted link and unrelated channel state is rejected', async () => {
  const id = '1234567890123456789';
  const raw = { ...rawDyn(id, 'Own post'), id_str: id };
  let quoted = true;
  const ctx = ctxOf(async () => { assert.fail('no HTTP'); }, {
    cfg: { strategy: 'browser' },
    browser: { available: true, read: async (_url, opts) => JSON.parse(vm.runInNewContext(opts.script, {
      document: { title: '动态', body: { innerText: '会员' }, querySelectorAll: () => [{
        __vueParentComponent: { props: { item: raw } },
        querySelector: (selector) => selector.startsWith('a[')
          ? quoted ? { href: 'https://t.bilibili.com/1234567890123456788' } : null
          : { innerText: 'Visible text' },
        querySelectorAll: () => [],
      }] },
    })) },
  });
  assert.equal((await bd.check(ctx)).items[0].nativeId, id);
  quoted = false;
  raw.modules.module_author.mid = 688053738;
  const rejected = await bd.check(ctx);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.items.length, 0);
  assert.match(rejected.detail, /网页结构变化/);
});

test('browser sync retains the missing-ID failure instead of replacing it with the history limitation', async (t) => {
  const { WebStore } = require('../src/web/webStore');
  const m = new Manager({
    store: new WebStore({ backend: { getItem: () => null, setItem() {}, removeItem() {} } }),
    http: async () => { assert.fail('no API fallback'); },
    browser: { available: true, read: async () => ({ logged: true, out: [{ id: '', text: 'Missing ID' }] }) },
  });
  t.after(() => m.stop());
  m.settings.bilibiliDynamic = { enabled: true, strategy: 'browser', accounts: [{ key: '1377545740' }] };
  const result = await m.resync('bilibiliDynamic', { days: 7 });
  const account = result.results[0].accounts[0];
  assert.equal(account.ok, false);
  assert.equal(account.fetched, 0);
  assert.match(account.note, /网页结构变化/);
  assert.match(account.note, /不调用历史 API/);
});

test('browser polling reads video dynamics without loading upload pages and preserves previously saved identities', async (t) => {
  const { WebStore } = require('../src/web/webStore');
  const bvid = 'BV1f711z4E9G';
  const dynamicId = '1234567890123456789';
  const raw = rawDyn(dynamicId, 'Recording description');
  raw.modules.module_author.pub_ts = Math.floor(Date.now() / 1000);
  raw.modules.module_dynamic.major = { archive: { bvid, title: 'Recording' } };
  const urls = [];
  const m = new Manager({
    store: new WebStore({ backend: { getItem: () => null, setItem() {}, removeItem() {} } }),
    http: async () => { assert.fail('browser-only must not call HTTP'); },
    browser: { available: true, read: async (url) => {
      urls.push(url);
      assert.match(url, /\/dynamic$/);
      return { logged: true, out: [{ raw }] };
    } },
  });
  t.after(() => m.stop());
  m.settings.bilibiliDynamic = { enabled: true, strategy: 'browser', browserVideos: true, accounts: [{ key: '1377545740' }] };
  const state = m.stateFor('bilibiliDynamic', '1377545740');
  state.browserVideoIds = { [bvid]: bvid };
  const existing = { id: `bilibiliDynamic:1377545740:${bvid}`, nativeId: bvid, kind: 'video',
    source: 'bilibiliDynamic', ts: Date.now(), read: true, starred: true, extra: { bvid } };
  m.items.push(existing);
  m.state.seen = { [existing.id]: Date.now() };
  const result = await m.check('bilibiliDynamic');
  assert.equal(result.items.length, 0);
  assert.equal(m.items.length, 1);
  assert.equal(existing.starred, true);
  const sync = await m.resync('bilibiliDynamic', { days: 7 });
  assert.equal(sync.added, 0);
  assert.equal(m.items.length, 1);
  assert.equal(existing.url, `https://www.bilibili.com/video/${bvid}`);
  assert.equal(existing.starred, true);
  assert.equal(urls.length, 2);

  const normal = await bd.check(ctxOf(async () => { assert.fail('no API calls'); }, {
    cfg: { strategy: 'browser' }, browser: { available: true, read: async () => ({ logged: true, out: [{ raw }] }) },
  }));
  assert.equal(normal.items[0].nativeId, dynamicId);
  assert.equal(normal.items[0].url, `https://www.bilibili.com/video/${bvid}`);
});

test('Bilibili browser polling retains newest cards removed by scrolling and resets on the next page load', async () => {
  let pass = 0;
  const ctx = ctxOf(async () => { assert.fail('no API calls'); }, {
    cfg: { strategy: 'browser' },
    browser: {
      available: true,
      read: async (url, opts) => {
        assert.equal(opts.captureEachScroll, true);
        assert.equal(opts.scrollViewport, true);
        assert.ok(!opts.waitSelector.split(', ').includes('.feed-list'), 'wait for cards, not an empty container');
        let visible = [];
        const context = vm.createContext({
          document: { querySelectorAll: () => visible, title: '动态', body: { innerText: '会员' } },
        });
        const card = (id, text) => ({
          querySelector: (selector) => selector.startsWith('a[')
            ? { href: `https://t.bilibili.com/${id}` } : { innerText: text },
          querySelectorAll: () => [],
        });
        const snapshots = pass++ === 0
          ? [[card('1234567890123456789', 'Newest')], [card('1234567890123456789', 'Hydrated newest'), card('1234567890123456788', 'Older')], [card('1234567890123456787', 'Oldest')]]
          : [[card('1234567890123456790', 'Next poll')], [], []];
        let result;
        for (visible of snapshots) result = JSON.parse(vm.runInContext(opts.script, context));
        return result;
      },
    },
  });
  const first = await bd.check(ctx);
  assert.deepEqual(first.items.map((item) => item.nativeId), ['1234567890123456789', '1234567890123456788', '1234567890123456787']);
  assert.equal(first.items[0].text, 'Hydrated newest');
  assert.deepEqual((await bd.check(ctx)).items.map((item) => item.nativeId), ['1234567890123456790']);
});

test('a completed dynamic account is displayed and persisted before a slow account finishes without duplicate alerts', async (t) => {
  const { WebStore } = require('../src/web/webStore');
  let release, started;
  const slow = new Promise((resolve) => { release = resolve; });
  const slowStarted = new Promise((resolve) => { started = resolve; });
  const events = [];
  const m = new Manager({
    store: new WebStore({ backend: { getItem: () => null, setItem() {}, removeItem() {} } }),
    onEvent: (type, data) => { if (type === 'item:new') events.push(data); },
    http: async () => { assert.fail('browser-only must not call HTTP'); },
    browser: { available: true, read: async (url) => {
      if (url.includes('/688053738/')) { started(); await slow; return { error: 'Slow page failed' }; }
      return { logged: true, out: [{ id: '1234567890123456789', text: 'New post', href: 'https://t.bilibili.com/1234567890123456789' }] };
    } },
  });
  t.after(() => { release(); m.stop(); });
  const touches = [];
  const touch = m.store.touch.bind(m.store);
  m.store.touch = (key, value) => { touches.push(key); touch(key, value); };
  m.settings.bilibiliDynamic = {
    enabled: true, intervalMs: 0, strategy: 'browser',
    accounts: [{ key: '1377545740' }, { key: '688053738' }],
  };
  const pending = m.check('bilibiliDynamic');
  try {
    await slowStarted;
    await new Promise(setImmediate);
    assert.equal(m.statuses.bilibiliDynamic.running, true);
    assert.equal(m.items.length, 1, 'fast account must not wait for the whole polling pass');
    assert.equal(events.length, 1);
    assert.ok(touches.includes('items') && touches.includes('state'));
  } finally {
    release();
    await pending;
  }
  assert.equal(events.length, 1, 'completing the pass must not republish the post');
  assert.equal((await m.check('bilibiliDynamic')).items.length, 0, 'a later poll still deduplicates');
  assert.equal(events.length, 1);
  assert.equal(m.statuses.bilibiliDynamic.accounts[1].ok, false, 'slow failures remain visible');
});

test('Bilibili browser room metadata drives start, title update, replay and end without HTTP', async () => {
  const live = require('../src/adapters/bilibiliLive');
  const start = Math.floor(Date.now() / 1000) - 1800;
  let status = 0;
  let title = 'First title';
  let face = '//img.example/avatar.jpg';
  const ctx = {
    account: { key: '7', roomId: 7, label: 'Room' }, cfg: { strategy: 'browser' }, state: {}, log: () => {},
    http: async () => { assert.fail('browser-only must not call HTTP'); },
    browser: {
      available: true,
      read: async (url, opts) => {
        assert.equal(url, 'https://live.bilibili.com/7');
        assert.equal(opts.partition, 'persist:bilibili');
        assert.equal(opts.preventPlayback, true);
        return JSON.parse(vm.runInNewContext(opts.script, { window: {
          __NEPTUNE_IS_MY_WAIFU__: {
            roomInitRes: { code: 0, data: { room_id: 7000, short_id: 7, live_status: status } },
            roomInfoRes: { code: 0, data: { room_info: { room_id: 7000, title, live_start_time: start, cover: 'https://img.example/cover.jpg' }, anchor_info: { base_info: { face } } } },
          },
        } }));
      },
    },
  };
  assert.equal((await live.check(ctx)).items.length, 0);
  status = 1;
  let r = await live.check(ctx);
  assert.equal(r.strategy, 'browser');
  assert.equal(r.items[0].kind, 'live_start');
  assert.equal(r.items[0].ts, start * 1000);
  assert.equal(r.items[0].extra.startTs, start * 1000);
  assert.deepEqual(r.items[0].images, ['https://img.example/cover.jpg']);
  assert.equal(r.items[0].avatar, 'https://img.example/avatar.jpg');
  assert.equal((await live.check(ctx)).items.length, 0);
  title = 'Changed title';
  assert.equal((await live.check(ctx)).items[0].kind, 'live_update');
  face = '';
  status = 2;
  const end = (await live.check(ctx)).items[0];
  assert.equal(end.kind, 'live_end');
  assert.equal(end.avatar, 'https://img.example/avatar.jpg', 'the last known profile remains available when the room goes offline');
  assert.deepEqual(end.images, ['https://img.example/cover.jpg']);
  assert.equal(ctx.state.live, false, 'replays are not active streams');
  assert.equal((await live.check(ctx)).items.length, 0);
  status = 1;
  const withoutAvatar = await live.check({ ...ctx, state: {} });
  assert.equal(withoutAvatar.items[0].avatar, '', 'the stream cover is not used as a profile image');
});

test('Bilibili browser room read failures and unverified metadata never change a live state', async () => {
  const live = require('../src/adapters/bilibiliLive');
  const ctx = {
    account: { key: '7' }, cfg: { strategy: 'browser' },
    state: { live: true, liveStartSig: 'existing', lastPollAt: 123 },
    http: async () => { assert.fail('no API fallback'); },
  };
  const before = { ...ctx.state };
  await assert.rejects(live.check(ctx), /requires the desktop browser session/);
  for (const response of [
    { error: 'page blocked' },
    {},
    { init: { code: 0, data: { room_id: 8, live_status: 0 } }, room: { code: 0, data: { room_info: {} } } },
    { init: { code: 0, data: { room_id: 7 } }, room: { code: 0, data: { room_info: {} } } },
    { init: { code: 0, data: { room_id: 7, live_status: '' } }, room: { code: 0, data: { room_info: {} } } },
  ]) {
    ctx.browser = { available: true, read: async () => response };
    await assert.rejects(live.check(ctx), /page blocked|metadata unavailable|ID mismatch|live status unavailable/);
    assert.deepEqual(ctx.state, before);
  }
});

test('Bilibili automatic live mode uses the browser after API failure while API-only remains strict', async () => {
  const live = require('../src/adapters/bilibiliLive');
  let browserReads = 0;
  const logs = [];
  const ctx = {
    account: { key: '7' }, cfg: { strategy: 'auto' }, state: {}, log: (m) => logs.push(m),
    http: async () => ({ status: 412, error: 'HTTP 412' }),
    browser: {
      available: true, read: async () => {
        browserReads++;
        return { init: { code: 0, data: { room_id: 7, live_status: 0 } }, room: { code: 0, data: { room_info: { title: 'Room' } } } };
      },
    },
  };
  assert.equal((await live.check(ctx)).strategy, 'browser');
  assert.equal(browserReads, 1);
  assert.match(logs[0], /API failed/);
  ctx.cfg.strategy = 'api';
  await assert.rejects(live.check(ctx), /HTTP 412/);
  assert.equal(browserReads, 1);
});

test('Bilibili browser-only manager polling and resync disable API window backfill and history capability', async (t) => {
  const { WebStore } = require('../src/web/webStore');
  const m = new Manager({
    store: new WebStore({ backend: { getItem: () => null, setItem() {}, removeItem() {} } }),
    http: async () => { assert.fail('polling, resync and backfill must not call HTTP'); },
    browser: { available: true, read: async () => ({
      logged: true, out: [{ id: '1234567890123456789', text: 'Post', time: '1小时前', href: 'https://t.bilibili.com/1234567890123456789' }],
    }) },
  });
  t.after(() => m.stop());
  m.settings.bilibiliDynamic = { enabled: true, intervalMs: 0, strategy: 'browser', accounts: [{ key: '1377545740' }] };
  await m.check('bilibiliDynamic');
  assert.equal(m.statuses.bilibiliDynamic.ok, true);
  assert.equal(m.historyCoverage('bilibiliDynamic').supported, false);
  const history = await m.loadOlder('bilibiliDynamic');
  assert.equal(history.results[0].unsupported, true);
  const sync = await m.resync('bilibiliDynamic', 7);
  assert.equal(sync.results[0].accounts[0].pages, 0);
  assert.equal(sync.results[0].accounts[0].covered, false);
  assert.match(sync.results[0].accounts[0].note, /不调用历史 API/);
  assert.equal(m.items.length, 1);
});

/* ----------------------------- 2) the stale label ----------------------------- */

test('a renamed person updates derived account labels (the 新艺名 bug)', () => {
  const oldTalents = [{ key: 't1', name: '新艺名', biliUid: '1377545740', enabled: true }];
  const derived = deriveAccounts(oldTalents);
  const dyn = derived.bilibiliDynamic;
  assert.equal(dyn[0].label, '新艺名 · B站动态');
  // the user then renames the row (and the old label was persisted into settings)
  const renamed = [{ key: 't1', name: 'やーちゃん', biliUid: '1377545740', enabled: true }];
  const fresh = deriveAccounts(renamed).bilibiliDynamic;
  const merged = mergeAccounts(fresh, [{ key: '1377545740', label: '新艺名 · B站动态', talent: 't1' }]);
  assert.equal(merged[0].label, 'やーちゃん · B站动态', 'auto-generated label follows the rename');
});

test('a genuinely custom label is still respected', () => {
  const derived = deriveAccounts([{ key: 't1', name: 'やーちゃん', biliUid: '1377545740', enabled: true }]).bilibiliDynamic;
  const kept = mergeAccounts(derived, [{ key: '1377545740', label: '本人主号（勿删）', talent: 't1' }]);
  assert.equal(kept[0].label, '本人主号（勿删）', 'a label that no longer looks derived is the user\'s');
  const forced = mergeAccounts(derived, [{ key: '1377545740', label: '旧名 · B站动态', labelCustom: true, talent: 't1' }]);
  assert.equal(forced[0].label, '旧名 · B站动态', 'labelCustom pins it explicitly');
});

/* --------------------------- 1) the invisible failure ------------------------- */

test('Bilibili returning rows we cannot parse is reported as our bug, not 正常', async () => {
  // a shape Bilibili could plausibly ship tomorrow: items exist, module_dynamic missing
  // no id / dynamic_id anywhere -> fromApi cannot produce a nativeId
  const weird = [{ something_new: { body: 'x' } }, { dynamicIdStr: 'ignored', mods: {} }];
  const { http } = mockHttp({ dynResponses: [feed(weird)] });
  const r = await bd.check(ctxOf(http));
  assert.equal(r.ok, false, 'must not look healthy');
  assert.match(r.detail, /接口结构变化/);
  assert.match(r.hint, /解析问题/);
  assert.equal(r.shapeChange, true);
});

test('an empty-but-OK API answer falls through to the logged-in browser session', async () => {
  const { http, seen } = mockHttp({ dynResponses: [feed([])] });
  let browserUsed = false;
  const browser = {
    available: true,
    // browserFetch expects the scrape shape: { out: [{id,text,href,img}], logged }
    read: async () => {
      browserUsed = true;
      return { out: [{ id: 900, text: '浏览器里抓到的动态', href: 'https://t.bilibili.com/900', img: '' }], title: '动态', logged: true };
    },
  };
  const r = await bd.check(ctxOf(http, { browser }));
  assert.equal(browserUsed, true, 'API soft-emptiness must not skip the session fallback');
  assert.equal(r.strategy, 'browser');
  assert.ok(r.items.length >= 1, `expected the browser row, got ${r.items.length}`);
  assert.match(r.detail, /条动态 · browser/);
  void seen;
});

test('risk control (-352) retried with a fresh fingerprint, then reported honestly', async () => {
  // first feed call = -352, second (after refreshed keys/buvid) = still blocked
  const { http, seen } = mockHttp({
    dynResponses: [
      { code: -352, message: '风控校验失败', ttl: 1 },
      { code: -352, message: '风控校验失败', ttl: 1 },
    ],
  });
  const ctx = ctxOf(http, { bilibiliHasAuth: false });
  const r = await bd.check(ctx);
  assert.equal(r.ok, false);
  assert.match(r.detail, /失败/);
  assert.match(r.hint, /SESSDATA|风控/);
  const calls = seen.filter((c) => c.url.includes('feed/space'));
  assert.equal(calls.length, 2, 'signature refreshed and retried exactly once');
});

test('with login cookies present the hint stops blaming the login', async () => {
  const { http } = mockHttp({ dynResponses: [{ code: 0, data: { items: [], has_more: false, offset: '' } }] });
  const r = await bd.check(ctxOf(http, { bilibiliHasAuth: true }));
  assert.equal(r.ok, false, 'nothing fetched is not “正常”');
  assert.match(r.hint, /核对 UID|可见性限制/);
  assert.ok(!/未检测到 B 站登录 Cookie/.test(r.hint));
});

test('manager reports whether SESSDATA came from the browser or a paste', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-auth-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  assert.equal(m.bilibiliAuth().hasSessdata, false);
  assert.equal(m.bilibiliAuth().from, 'none');
  m.settings.browser.bilibiliCookies = 'buvid3=1; SESSDATA=abc';
  assert.equal(m.bilibiliAuth().hasSessdata, true);
  assert.equal(m.bilibiliAuth().from, 'pasted');
  m.runtime.bilibiliCookies = 'SESSDATA=live; bili_jct=def';
  const auth = m.bilibiliAuth();
  assert.equal(auth.from, 'browser', 'the live session takes reporting priority');
  assert.equal(auth.hasJct, true);
  void ctxOf;
  fs.rmSync(dir, { recursive: true, force: true });
});

/* --------- the 13-fetched / 0-parsed production failure (v1.4.2) --------- */

test('a newer envelope that only carries id_str still yields an item', () => {
  const bd = require('../src/adapters/bilibiliDynamic');
  const acc = { key: '1377545740', mid: 1377545740, label: 'やーちゃん · B站动态' };
  const modern = {
    id_str: '1234567890123456789',
    type: 'DYNAMIC_TYPE_OPUS',
    modules: {
      module_author: { name: 'やーちゃん', pub_time: '3小时前', mid: 1377545740 },
      module_dynamic: { opus: { id: 987654, title: { text: '图文标题' }, summary: { text: '图文正文内容' }, pics: [{ url: 'https://i0.hdslb.com/a.jpg' }] } },
    },
  };
  assert.equal(bd._internal.dynId(modern), '1234567890123456789');
  const it = bd._internal.fromApi(modern, acc);
  assert.ok(it && it.nativeId, 'must not be dropped for a missing raw.id');
  assert.match(bd._internal.dynText(modern), /图文正文内容/);
  assert.ok(/opus|t.bilibili.com/.test(it.url), `url kept: ${it.url}`);
});

test('an item with a nested card id is recovered too', () => {
  const bd = require('../src/adapters/bilibiliDynamic');
  const nested = { card: { dynamic_id_str: '555000111' }, modules: { module_dynamic: {} } };
  assert.equal(bd._internal.dynId(nested), '555000111');
});

test('check() reports the raw key shape when nothing parses', async () => {
  const bd = require('../src/adapters/bilibiliDynamic');
  const unparseable = [{ weird_new_wrapper: { payload: 1 }, type: 'DYNAMIC_TYPE_UNKNOWN' }];
  const WBI = { code: 0, data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/aa11bb22cc33dd44.json', sub_url: 'https://i0.hdslb.com/bfs/wbi/ee55ff66gg77hh88.json' } } };
  const SPI = { code: 0, data: { b_3: 'B3' } };
  const http = async (u) => {
    const s = String(u);
    if (s.includes('/web-interface/nav')) return { ok: true, status: 200, json: CWBI, text: '' };
    if (s.includes('/finger/spi')) return { ok: true, status: 200, json: CSPI, text: '' };
    if (s.includes('feed/space')) return { ok: true, status: 200, json: { code: 0, data: { items: unparseable, has_more: false, offset: '' } }, text: '' };
    return { ok: false, status: 404, json: null, text: '' };
  };
  const logs = [];
  const ctx = { source: 'bilibiliDynamic', http, state: {}, cfg: { strategy: 'api' }, account: { key: '1', mid: 1, label: 'x' }, browser: null, log: (m) => logs.push(m), bilibiliHasAuth: true };
  const r = await bd.check(ctx);
  assert.equal(r.shapeChange, true);
  assert.match(r.detail, /抓到 1 条但解析出 0 条/);
  assert.ok(r.shapeSample && r.shapeSample.keys.length, 'and it captured the key list');
  assert.ok(r.shapeSample.keys.includes('weird_new_wrapper'));
  assert.ok(logs.some((l) => /payload shape sample/.test(l)), 'logged for the diagnostics view');
});

/* ---------------- X browser scrape: the script must be runnable ---------------- */

test('the X scrape script parses and its selectors are balanced', () => {
  const tw = require('../src/adapters/twitter');
  const src = tw._internal.SCRAPE;
  assert.equal(typeof src, 'string');
  assert.doesNotThrow(() => new Function(`return ${src}`), 'scrape source must be valid JS');
  const sels = [...src.matchAll(/querySelectorAll?\((['"])(.*?)\1\)/g)].map((m) => m[2]);
  assert.ok((src.match(/querySelector(?:All)?\(/g) || []).length >= 8, 'the scrape should query several selectors');
  assert.ok(sels.length >= 3, `expected parseable selectors, found ${sels.length}`);
  for (const sel of sels) {
    assert.equal(sel.split('[').length, sel.split(']').length, `unbalanced attribute bracket: ${sel}`);
    assert.ok(sel.split('"').length % 2 === 1, `unbalanced quotes: ${sel}`);
  }
});

test('X graphql errors are surfaced instead of reported as empty', async () => {
  const tw = require('../src/adapters/twitter');
  const ok = { ok: true, status: 200, text: '', headers: {} };
  const http = async (url) => {
    const u = String(url);
    if (u.includes('UserByScreenName')) return { ...ok, json: { data: { user: { result: { rest_id: '123' } } } } };
    if (u.includes('UserTweets')) return { ...ok, json: { errors: [{ code: 432, message: 'Route not found' }] } };
    return { ...ok, json: {} };
  };
  const ctx = {
    http,
    state: {},
    cfg: { authCookie: 'A', ct0: 'C' },
    account: { key: 'yahchan88', username: 'yahchan88' },
    log: () => {},
    browser: null,
    bilibiliCookies: '',
  };
  // byGraphQL is not exported directly; drive it through check() and read the tried list
  const r = await tw.check(ctx);
  const joined = (r.tried || []).join(' | ');
  assert.match(joined, /graphql: Route not found|graphql:432|graphql: 需要重新登录/, `X error text should surface, got: ${joined.slice(0, 160)}`);
});

test('the newer tweets.timeline container is walked too', async () => {
  const tw = require('../src/adapters/twitter');
  const tweet = {
    rest_id: '1500000000000000001',
    legacy: {
      id_str: '1500000000000000001',
      full_text: '新しい投稿',
      created_at: 'Mon Nov 24 12:00:00 +0000 2026',
      user: { screen_name: 'yahchan88', name: 'やーちゃん' },
      favorite_count: 3,
      retweet_count: 1,
      reply_count: 2,
      entities: { media: [] },
    },
  };
  const payload = {
    data: {
      user: {
        result: {
          rest_id: '123',
          tweets: { timeline: { instructions: [{ type: 'TimelineAddEntries', entries: [{ entryId: 'tweet-1', content: { itemContent: { tweet_results: { result: tweet } } } }, { entryId: 'cursor-bottom', content: { cursor: { value: 'CB' } } }] } ] } },
        },
      },
    },
  };
  const http = async (url) => {
    const u = String(url);
    if (u.includes('UserByScreenName')) return { ok: true, status: 200, json: { data: { user: { result: { rest_id: '123' } } } }, text: '', headers: {} };
    if (u.includes('UserTweets')) return { ok: true, status: 200, json: payload, text: '', headers: {} };
    return { ok: true, status: 200, json: {}, text: '', headers: {} };
  };
  const r = await tw.check({ http, state: {}, cfg: { strategy: 'graphql', authCookie: 'A', ct0: 'C' }, account: { key: 'yahchan88', username: 'yahchan88' }, log: () => {}, browser: null, days: 7, bilibiliCookies: '' });
  assert.equal(r.strategy, 'graphql');
  assert.ok(r.items.length >= 1, 'the tweet under the new container must be picked up');
  assert.equal(r.items[0].nativeId, '1500000000000000001');
  assert.match(r.items[0].text, /新しい投稿/);
});

test('X syndication backs off after a 429 instead of re-hammering', async () => {
  const tw = require('../src/adapters/twitter');
  let calls = 0;
  const mk = (state) => ({
    http: async (u) => {
      if (String(u).includes('syndication') || String(u).includes('timeline')) calls++;
      return { ok: false, status: 429, json: null, text: '', error: 'HTTP 429', headers: {} };
    },
    state,
    cfg: { strategy: 'syndication' },
    account: { key: 'yahchan88', username: 'yahchan88' },
    log: () => {},
    browser: null,
    xHasAuth: false,
  });
  const st = {};
  await tw.check(mk(st));
  const afterFirst = calls;
  assert.ok(afterFirst >= 1, 'first pass tried syndication');
  assert.ok(st.syndicateUntil > Date.now(), 'a cooldown window was recorded');
  await tw.check(mk(st));
  assert.equal(calls, afterFirst, 'the second pass must not hit the endpoint again inside the cooldown');
});

/* ---------- the "poll never brings new 动态" regression (v1.5.1) ---------- */

const CWBI = { code: 0, data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/aa11bb22cc33dd44.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/ee55ff66gg77hh88.png' } } };
const CSPI = { code: 0, data: { b_3: 'B3' } };
const dynItem = (id, ts) => ({
  id_str: String(id),
  type: 'DYNAMIC_TYPE_WORD',
  modules: { module_author: { name: 'やーちゃん', pub_ts: ts }, module_dynamic: { desc: { text: `动态 ${id}` } } },
});

function pagedServer(pages) {
  const asked = [];
  const http = async (u) => {
    const s = String(u);
    if (s.includes('/web-interface/nav')) return { ok: true, status: 200, json: CWBI, text: '' };
    if (s.includes('/finger/spi')) return { ok: true, status: 200, json: CSPI, text: '' };
    const q = new URLSearchParams(s.split('?')[1] || '');
    const key = q.get('offset') ? `page${q.get('page')}@${q.get('offset')}` : 'head';
    asked.push({ key, page: q.get('page'), offset: q.get('offset') || '' });
    const idx = { head: 0, 'page2@off-1': 1, 'page3@off-2': 2 };
    const i = idx[key] != null ? idx[key] : 0;
    const body = pages[Math.min(i, pages.length - 1)] || {};
    return { ok: true, status: 200, json: { code: 0, data: { items: body.items || [], offset: body.offset || '', has_more: !!body.hasMore } }, text: '' };
  };
  return { http, asked };
}

test('every poll reads the head page, even after several runs', async () => {
  const bd = require('../src/adapters/bilibiliDynamic');
  const now = Math.floor(Date.now() / 1000);
  const { http, asked } = pagedServer([
    { items: [dynItem(5001, now - 60)], offset: 'off-1', hasMore: true },
    { items: [dynItem(5000, now - 86400)], offset: 'off-2', hasMore: true },
    { items: [dynItem(4999, now - 3 * 86400)], offset: 'off-3', hasMore: true },
  ]);
  const state = {};
  const mk = () => ({ source: 'bilibiliDynamic', http, state, cfg: { strategy: 'api' }, account: { key: '1', mid: 1, label: 'x' }, browser: null, log: () => {}, bilibiliHasAuth: true });
  const a = await bd.check(mk());
  const b = await bd.check(mk());
  const c = await bd.check(mk());
  assert.deepEqual(asked.map((q) => q.key), ['head', 'head', 'head'], 'no poll may advance the cursor');
  assert.equal(a.items[0].nativeId, '5001');
  assert.equal(b.items[0].nativeId, '5001', 'a poll must re-read the newest page, not the next older one');
  assert.equal(c.items[0].nativeId, '5001');
});

test('载入更早 keeps its own cursor and does not disturb the poll', async () => {
  const bd = require('../src/adapters/bilibiliDynamic');
  const now = Math.floor(Date.now() / 1000);
  const { http, asked } = pagedServer([
    { items: [dynItem(6001, now - 60)], offset: 'off-1', hasMore: true },
    { items: [dynItem(6000, now - 2 * 86400)], offset: 'off-2', hasMore: true },
    { items: [dynItem(5999, now - 9 * 86400)], offset: 'off-3', hasMore: true },
  ]);
  const state = {};
  const ctx = { source: 'bilibiliDynamic', http, state, cfg: { strategy: 'api' }, account: { key: '1', mid: 1, label: 'x' }, browser: null, log: () => {}, bilibiliHasAuth: true };
  await bd.check(ctx);
  const r1 = await bd.loadOlder({ ...ctx, win: { from: Date.now() - 30 * 864e5, to: Date.now(), days: 30 } });
  assert.ok(r1.items.length, 'backfill returns older rows');
  assert.equal(state.offset, undefined, 'the legacy shared key is gone entirely');
  assert.ok(state.historyOffset, 'backfill uses its own cursor');
  const before = asked.length;
  await bd.check(ctx);
  assert.equal(asked.slice(before)[0].key, 'head', 'poll still starts at the head after a backfill');
});

/* ---------- every 动态 row must say whose it is ---------- */

test('fromApi tags the row with the account talent', () => {
  const bd = require('../src/adapters/bilibiliDynamic');
  const raw = { id_str: '8801', type: 'DYNAMIC_TYPE_WORD', modules: { module_author: { name: '小小桃纸哟', pub_ts: Math.floor(Date.now() / 1000) }, module_dynamic: { desc: { text: '开播啦' } } } };
  const it = bd._internal.fromApi(raw, { key: '999', mid: 999, label: '小小桃纸哟 · B站动态', talent: 'taozi' });
  assert.equal(it.talent, 'taozi');
  assert.equal(it.accountLabel, '小小桃纸哟 · B站动态');
});

test('manager.reattributeTalents repairs stored untagged rows', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Manager } = require('../src/core/manager');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-tag2-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  m.settings.talents = [
    { key: 'yah', name: 'やーちゃん', enabled: true, biliUid: '1377545740', biliRoom: '25760587' },
    { key: 'taozi', name: '小小桃纸哟', enabled: true, biliUid: '999000111' },
  ];
  m.items = [
    { id: 'bilibiliDynamic:999000111:A', source: 'bilibiliDynamic', accountId: '999000111', talent: '', kind: 'post', title: '', text: 'x', url: 'https://t.bilibili.com/1', ts: Date.now(), images: [], metrics: {}, extra: {}, read: true },
    { id: 'bilibiliLive:25760587:B', source: 'bilibiliLive', accountId: '25760587', talent: '', kind: 'live_start', title: '', text: '', url: '', ts: Date.now(), images: [], metrics: {}, extra: {}, read: true },
    { id: 'bilibiliDynamic:42:C', source: 'bilibiliDynamic', accountId: '42', talent: '', kind: 'post', title: '', text: '', url: '', ts: Date.now(), images: [], metrics: {}, extra: {}, read: true },
  ];
  const r = m.reattributeTalents();
  assert.equal(r.fixed, 2, 'known uids/rooms are matched');
  assert.equal(m.items[0].talent, 'taozi');
  assert.equal(m.items[1].talent, 'yah');
  assert.equal(m.items[2].talent, '', 'an unknown uid is left blank rather than guessed onto a person');
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---- the reported timezone / duplicate-name / live-latency issues ---- */

test('Bilibili live_time is Beijing wall time, not UTC', () => {
  const { cnTime } = require('../src/core/timefmt');
  const ms = cnTime('2026-11-28 20:37:24');
  const d = new Date(ms);
  // whatever the host zone is, +08:00 must be honoured (the old code appended 'Z',
  // which pushed a 20:37 start to 04:37 next day and tagged it 预约中)
  assert.equal(Math.round(ms / 1000) % 86400, (20 * 3600 + 37 * 60 + 24 - 8 * 3600) % 86400);
  assert.equal(cnTime('2026-11-28T20:37:24+08:00'), ms);
  assert.equal(cnTime(''), 0);
  assert.equal(cnTime(null), 0);
});

test('a live row uses +08:00 and a skewed future time is clamped', async () => {
  const liveAdapter = require('../src/adapters/bilibiliLive');
  const nearFuture = '2099-01-01 00:00:00';
  const http = async () => ({
    ok: true,
    status: 200,
    text: '',
    json: { code: 0, data: { live_status: 1, room_id: 22725947, title: '崩铁3.4主线！！', live_time: nearFuture, online: 100, attention: 2000, user_cover: '', area_name: '游戏', parent_area_name: '虚拟偶像' } },
    headers: {},
  });
  const ctx = { source: 'bilibiliLive', account: { key: '22725947', roomId: 22725947, label: '小小桃纸哟 · 直播 22725947', talent: 'taozi' }, state: {}, cfg: {}, http, log: () => {}, bilibiliCookies: '', browser: null };
  const r = await liveAdapter.check(ctx);
  const it = r.items.find((i) => i.kind === 'live_start');
  assert.ok(it, 'live_start emitted');
  assert.ok(it.ts <= Date.now() + 5000, `start must not sit in the future: ${new Date(it.ts).toISOString()}`);
});

test('normal live_time is stored as the real Beijing instant', async () => {
  const liveAdapter = require('../src/adapters/bilibiliLive');
  const stamp = '2026-11-28 20:37:24';
  const { cnTime } = require('../src/core/timefmt');
  const http = async () => ({
    ok: true,
    status: 200,
    text: '',
    json: { code: 0, data: { live_status: 1, room_id: 1, title: 't', live_time: stamp, online: 1, attention: 1 } },
    headers: {},
  });
  const ctx = { source: 'bilibiliLive', account: { key: '1', roomId: 1, label: 'L' }, state: {}, cfg: {}, http, log: () => {}, bilibiliCookies: '', browser: null };
  const r = await liveAdapter.check(ctx);
  assert.equal(r.items[0].ts, cnTime(stamp));
});

test('a live start is exempt from the resync freeze', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Manager } = require('../src/core/manager');
  const m = new Manager({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'yw-live-')), browser: { available: false }, onEvent: () => {} });
  m.resyncing.add('bilibiliLive');
  const bl = m.adapter('bilibiliLive');
  const saved = bl.check;
  let polled = 0;
  bl.check = async () => {
    polled++;
    return { items: [], ok: true, live: false, detail: 'mock' };
  };
  try {
    const r = await m.check('bilibiliLive');
    assert.equal(r.skipped, undefined, 'live rooms must keep polling while a forced sync runs');
    // the shipped defaults watch more than one room, so assert "polled at all"
    assert.ok(polled >= 1, `expected the live poll to run, got ${polled}`);
  } finally {
    bl.check = saved;
    m.resyncing.delete('bilibiliLive');
    fs.rmSync(m.store.dir, { recursive: true, force: true });
  }
});

test('a 动态 开播 reminder triggers an immediate room re-check', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Manager } = require('../src/core/manager');
  const m = new Manager({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'yw-fast-')), browser: { available: false }, onEvent: () => {} });
  m.settings.bilibiliLive = { enabled: true, intervalMs: 45000, accounts: [{ key: '22725947', roomId: 22725947, label: '小小桃纸哟 · 直播 22725947', talent: 'taozi' }] };
  const bl = m.adapter('bilibiliLive');
  const saved = bl.check;
  let hits = 0;
  bl.check = async () => {
    hits++;
    return { items: [], ok: true, live: true, detail: 'mock' };
  };
  try {
    m.liveFastLane([{ kind: 'live_start', live: true, source: 'bilibiliDynamic', talent: 'taozi', accountId: '1', id: 'x', ts: Date.now() }]);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(hits, 1, 'the room was polled right away');
    m.liveFastLane([{ kind: 'live_start', live: true, source: 'bilibiliDynamic', talent: 'taozi', accountId: '1', id: 'y', ts: Date.now() }]);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hits, 1, 'the 20s cooldown prevents a stampede');
    // a normal post must not trigger it
    m.liveFastLane([{ kind: 'post', live: false, source: 'bilibiliDynamic', talent: 'taozi', accountId: '1', id: 'z', ts: Date.now() }]);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hits, 1);
  } finally {
    bl.check = saved;
    fs.rmSync(m.store.dir, { recursive: true, force: true });
  }
});
