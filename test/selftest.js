'use strict';
/**
 * Offline test suite: parser + state-machine correctness for every monitor,
 * using recorded-shaped fixtures instead of live network (the sandbox IP is
 * gated by Bilibili 412 / X 429, so the network path alone is not proof).
 * Run: npm test
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const util = require('../src/core/util');
const { normalize, redact, applyEdits, DEFAULTS } = require('../src/core/config');
const { makeItem, mentionsLive } = require('../src/core/item');
const wbi = require('../src/core/wbi');
const { Manager, ADAPTERS } = require('../src/core/manager');
const DEFAULTS_TALENTS = require('../src/core/talent').TALENTS;
const { Store } = require('../src/core/store');
const { QqBridge, normalise } = require('../src/main/qqBridge');

const dyn = require('../src/adapters/bilibiliDynamic');
const live = require('../src/adapters/bilibiliLive');
const yt = require('../src/adapters/youtube');
const tw = require('../src/adapters/twitter');
const qq = require('../src/adapters/qqChannel');

/** stub http: map url-substring -> canned response */
function stubHttp(map) {
  return async (url, opts = {}) => {
    for (const [k, v] of Object.entries(map)) {
      if (url.includes(k)) {
        const body = typeof v === 'string' ? v : JSON.stringify(v);
        return { ok: true, status: 200, text: body, json: safe(body), headers: {}, url, opts };
      }
    }
    const e = new Error('unmapped url ' + url);
    throw e;
  };
};
function safe(t) { try { return JSON.parse(t); } catch { return null; } }
function ctxFor(adapter, { cfg = {}, account = {}, state = {}, http, browser }) {
  return { source: adapter.source, cfg: { ...DEFAULTS[adapter.source], ...cfg }, account, state, http, log: () => {}, browser, bilibiliCookies: '' };
}

/* ------------------------------- config ------------------------------- */
test('config: defaults normalize and clamp', () => {
  const c = normalize({ twitter: { intervalMs: 100 }, general: { maxItems: 5 } });
  assert.equal(c.twitter.intervalMs, 15000, 'interval clamped to floor');
  assert.equal(c.general.maxItems, 50, 'maxItems clamped');
  assert.equal(c.youtube.channelId, 'UC5k7bnDqybM_etGKfVMXWvQ');
});

test('talents: the watch-list derives every source account', () => {
  const c = normalize({});
  assert.deepEqual(
    c.bilibiliLive.accounts.map((a) => a.roomId),
    [25760587, 22529843],
    'やーちゃん + 卡诺娅 rooms'
  );
  assert.deepEqual(
    c.bilibiliDynamic.accounts.map((a) => a.mid),
    [1377545740, 688053738],
    'both spaces monitored'
  );
  assert.equal(c.twitter.accounts.length, 2);
  assert.ok(c.twitter.accounts.every((a) => a.talent === 'yahchan'), 'X belongs to yahchan only');
  assert.equal(c.youtube.accounts.length, 1);
  assert.deepEqual(c.qq.accounts.map((a) => a.talent), ['yahchan', 'kanoa']);
  assert.ok(c.bilibiliLive.accounts.every((a) => a.label.includes('·')), 'labels name the talent');
  assert.deepEqual(c.bilibiliLive.rooms, c.bilibiliLive.accounts, 'rooms alias kept');
  assert.ok(c.general.keywordAlerts.includes('卡诺娅'), 'talent names escalate through quiet hours');
});

test('talents: rows merge by key, disable cleanly, extend to new people', () => {
  const off = normalize({ talents: [{ key: 'kanoa', enabled: false }] });
  assert.deepEqual(off.bilibiliLive.accounts.map((a) => a.roomId), [25760587], 'other talent survives a partial patch');
  assert.equal(off.qq.accounts.length, 1);
  const added = normalize({ talents: [{ key: 'newbie', name: '新人酱', biliRoom: 12345, xHandles: ['newbie_x'], qqChannel: 'ch9' }] });
  assert.equal(added.bilibiliLive.accounts.length, 3);
  assert.ok(added.twitter.accounts.some((a) => a.username === 'newbie_x'));
  assert.equal(added.qq.accounts.find((a) => a.talent === 'newbie').channelId, 'ch9');
});

test('removing people persists across edits and restarts without removing independent accounts', () => {
  let saved = {};
  const store = {
    loadSettings: () => structuredClone(saved),
    saveSettings: (settings) => { saved = structuredClone(settings); },
    loadState: () => ({}),
    loadItems: () => [],
    flushNow: () => {},
  };
  const manager = new Manager({ store });
  manager.saveSettings({ twitter: { accounts: [{ key: 'independent', username: 'independent' }] } });
  manager.removeTalent('yahchan');
  for (const source of ['twitter', 'bilibiliDynamic', 'bilibiliLive', 'youtube', 'twitch', 'qq', 'missevan']) {
    assert.ok(manager.settings[source].accounts.every((account) => account.talent !== 'yahchan'), source);
  }
  assert.ok(manager.settings.twitter.accounts.some((account) => account.key === 'independent'));
  assert.ok(manager.settings.bilibiliLive.accounts.some((account) => account.talent === 'kanoa'));
  manager.removeTalent('kanoa');
  manager.saveSettings({ general: { sound: false } });
  assert.deepEqual(manager.settings.talents, []);
  manager.stop();

  const restored = new Manager({ store });
  assert.deepEqual(restored.settings.talents, []);
  assert.ok(restored.settings.twitter.accounts.some((account) => account.key === 'independent'));
  assert.throws(() => restored.removeTalent('missing'), /未找到/);
  restored.saveSettings({ talents: [{ ...DEFAULTS_TALENTS[0] }] });
  assert.deepEqual(restored.settings.talents.map((person) => person.key), ['yahchan']);
  assert.ok(restored.settings.bilibiliLive.accounts.some((account) => account.talent === 'yahchan'));
  restored.stop();
});

test('talents: "!" in an override box retires just that derived row', () => {
  const c = normalize({ twitter: { accounts: [{ key: 'yaaahchan888', username: 'yaaahchan888', enabled: false }] } });
  assert.deepEqual(c.twitter.accounts.map((a) => a.username), ['yahchan88']);
  const r = normalize({ bilibiliLive: { accounts: [{ key: '22529843', roomId: 22529843, enabled: false }] } });
  assert.deepEqual(r.bilibiliLive.accounts.map((a) => a.roomId), [25760587]);
});

test('talents: inspect() verifies a room really belongs to the uid', async () => {
  const { inspect } = require('../src/core/talent');
  const http = stubHttp({
    'Room/get_info': { code: 0, data: { uid: 688053738, title: '天命人酸败修仙大乱斗！', live_status: 1, attention: 83390 } },
    'Master/info': { code: 0, data: { info: { uid: 688053738, uname: '卡诺娅Kanoa', face: 'f.jpg', official_verify: { desc: 'bilibili直播高能主播' } } } },
  });
  const good = await inspect(http, { uid: 688053738, roomId: 22529843 });
  assert.equal(good.uname, '卡诺娅Kanoa');
  assert.equal(good.roomMatchesUid, true);
  assert.equal(good.liveStatus, 1);
  assert.equal(good.verified, 'bilibili直播高能主播');
  const bad = await inspect(http, { uid: 999, roomId: 22529843 });
  assert.equal(bad.roomMatchesUid, false, 'mismatch is detectable');
  assert.equal(bad.mismatch, true);
  assert.equal(bad.uname, '卡诺娅Kanoa', 'name resolved from the requested uid');
  const dead = await inspect(async () => ({ ok: false, status: 412, text: '', json: { code: -412, message: 'request was banned' }, headers: {} }), { roomId: 1 });
  assert.match(dead.roomError, /banned/);
});

test('qq: pushes route to the right talent row', () => {
  const c = normalize({});
  const { resolveAccount } = require('../src/core/talent');
  assert.equal(resolveAccount(c.qq.accounts, c.talents, 'kanoa').talent, 'kanoa');
  assert.equal(resolveAccount(c.qq.accounts, c.talents, 'qq-kanoa').label, '卡诺娅Kanoa · QQ 频道');
  assert.equal(resolveAccount(c.qq.accounts, c.talents, '卡诺娅Kanoa').talent, 'kanoa');
  assert.equal(resolveAccount(c.qq.accounts, c.talents, '').talent, 'yahchan', 'no hint -> first talent');
  const item = qq.fromBridge({ text: '卡诺娅 开播了', account: 'kanoa' }, resolveAccount(c.qq.accounts, c.talents, 'kanoa'));
  assert.equal(item.accountLabel, '卡诺娅Kanoa · QQ 频道');
  assert.equal(item.extra.talent, 'kanoa');
  assert.equal(item.kind, 'live_start');
});

test('manager: push sources poll once and stamp the talent on items', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  let calls = 0;
  const real = m.adapter('qq');
  const orig = real.check;
  real.check = async (ctx) => { calls++; return orig(ctx); };
  await m.check('qq');
  real.check = orig;
  assert.equal(calls, 1, 'one listener pass, not one per talent');
  const it = m.ingest({ text: '卡诺娅 现在开始直播', account: 'kanoa' });
  assert.equal(it.talent, 'kanoa', 'ingest routes by account hint');
  assert.equal(it.accountLabel, '卡诺娅Kanoa · QQ 频道');
  const live = m.liveBoard();
  assert.equal(live.length, 4, '2 bilibili rooms + youtube + the MissEvan room');
  assert.ok(live.some((r) => r.source === 'missevan'), '猫耳直播间 also appears on the board');
  assert.ok(live.some((r) => r.talent === 'kanoa' && /22529843/.test(r.url)));
});

test('config: user edits merge without losing derived rows', () => {
  const c = normalize({
    twitter: { enabled: false, accounts: [{ key: 'newacct', username: 'newacct' }] },
    qq: { enabled: true, bridgePort: 9000 },
  });
  assert.equal(c.twitter.enabled, false);
  assert.deepEqual(c.twitter.accounts.map((a) => a.username), ['yahchan88', 'yaaahchan888', 'newacct']);
  assert.equal(c.qq.bridgePort, 9000);
});

test('config: secrets are redacted for the UI and preserved on save', () => {
  const c = normalize({ twitter: { bearer: 'AAAA.secret123' }, browser: { bilibiliCookies: 'buvid3=x; SESSDATA=y' } });
  const r = redact(c);
  assert.equal(r.twitter.bearer, '__SET__', 'marker without any secret tail');
  assert.ok(!JSON.stringify(r).includes('secret123'));
  assert.ok(!JSON.stringify(r).includes('SESSDATA'));
  const back = applyEdits(c, { twitter: { bearer: '__SET__', strategy: 'api' } });
  assert.equal(back.twitter.bearer, 'AAAA.secret123', 'marker keeps the stored secret');
  assert.equal(back.twitter.strategy, 'api');
});

/* -------------------------------- item --------------------------------- */
test('item: id/url/kind defaults and live-keyword detection', () => {
  const i = makeItem({ source: 'bilibiliDynamic', accountId: '1377545740', nativeId: '9911', text: '今晚21:00 配信開始！' });
  assert.equal(i.id, 'bilibiliDynamic:1377545740:9911');
  assert.equal(i.url, 'https://t.bilibili.com/9911');
  assert.ok(i.ts > 0);
  assert.ok(mentionsLive('今日は21時から生配信です'));
  assert.ok(mentionsLive('B站直播中'));
  assert.ok(!mentionsLive('今日は沖縄そばを食べた'));
  const tw2 = makeItem({ source: 'twitter', accountId: 'yahchan88', nativeId: '123' });
  assert.equal(tw2.url, 'https://x.com/yahchan88/status/123');
});

/* --------------------------------- wbi --------------------------------- */
test('wbi: mixin key + signature are deterministic and strip forbidden chars', () => {
  const key = wbi.mixinKey('7cd084941338484aae1ad9425b84077c', '4932caff0ff746eab6f01bf08b70ac45');
  assert.match(key, /^[0-9a-f]{32}$/);
  const a = wbi.sign({ b: "a!b'c(d)e*f", a: '1', z: '' }, key);
  const again = wbi.sign({ a: '1', b: "a!b'c(d)e*f" }, key);
  assert.notEqual(a.query.indexOf('w_rid'), -1);
  assert.match(a.w_rid, /^[0-9a-f]{32}$/);
  assert.ok(!/[!'()*]/.test(decodeURIComponent(a.query.split('&w_rid')[0].replace(/%21|%27|%28|%29|%2A/g, ''))), 'filtered chars');
  assert.match(a.query.split('&w_rid')[0], /^a=1&b=abcdef/);
  assert.equal(a.w_rid, again.w_rid);
});

/* --------------------------- bilibili live ----------------------------- */
test('bilibiliLive: offline -> live -> title change -> end state machine', async () => {
  const room = (r) => ({
    code: 0,
    data: { room_id: 25760587, uid: 1377545740, live_status: r.s, title: r.t, user_cover: 'c.jpg', online: 1200, attention: 183707, live_time: r.time || '2026-11-27 21:00:00', area_name: '蓝色星原：旅谣' },
  });
  const state = {};
  const seq = [room({ s: 0, t: '待播标题' }), room({ s: 1, t: '开播标题', time: '2026-11-27 21:00:00' }), room({ s: 1, t: '改标题', time: '2026-11-27 21:00:00' }), room({ s: 2, t: '改标题', time: '2026-11-27 21:00:00' })];
  let i = 0;
  const results = [];
  for (; i < seq.length; i++) {
    const h = stubHttp({ 'get_info': seq[i] });
    const c = ctxFor(live, { account: { key: '25760587', roomId: 25760587, label: 'B站直播间' }, state, http: h });
    results.push(await live.check(c));
  }
  assert.equal(results[0].live, false);
  assert.equal(results[0].items[0], undefined, 'no event when nothing changed');
  assert.equal(results[1].live, true);
  assert.equal(results[1].items[0].kind, 'live_start');
  assert.equal(results[1].items[0].title.includes('开播'), true);
  assert.equal(results[1].items[0].url, 'https://live.bilibili.com/25760587');
  assert.equal(results[2].items[0].kind, 'live_update', 'title change while live');
  assert.notEqual(results[2].items[0].id, results[1].items[0].id, 'update is a distinct item');
  assert.equal(results[3].items[0].kind, 'live_end', 'round(2) counts as ended');
  assert.equal(state.live, false);
  assert.ok(state.snapshot.followers === 183707);
});

test('bilibiliLive: 412 is reported with an actionable hint', async () => {
  const h = async () => ({ ok: false, status: 412, text: 'banned', json: { code: -412, message: 'request was banned' }, headers: {} });
  await assert.rejects(
    live.check(ctxFor(live, { account: { key: '1', roomId: 1 }, state: {}, http: h })),
    /banned/
  );
});

/* -------------------------- bilibili dynamic --------------------------- */
test('bilibiliDynamic: parses opus / video / live-rcmd / forward items', async () => {
  const items = [
    {
      id: 111, type: 'DYNAMIC_TYPE_DRAW',
      modules: {
        module_author: { name: 'やーちゃんOfficial', mid: 1377545740, pub_time: 1732700000, face: 'f.jpg' },
        module_dynamic: {
          desc: { type: 'DYNAMIC_TYPE_DRAW', text: '晚上9点配信やるで～ #蓝色星原#', rich_text_nodes: [{ type: 'WEB_TOPIC', text: '#蓝色星原#' }] },
          major: { draw: { pics: [{ img_url: 'https://i0.hdslb.com/bfs/new_dyn/abc.jpg@100w_100h.webp' }] } },
          interaction: { like: { count: 20 }, comment: { count: 3 } },
        },
      },
    },
    {
      id: 222, type: 'DYNAMIC_TYPE_PGC',
      modules: {
        module_author: { name: 'やーちゃんOfficial', mid: 1377545740, pub_time: 1732700100 },
        module_dynamic: {
          desc: { type: 'DYNAMIC_TYPE_PGC' },
          major: { archive: { title: '新视频归档', bvid: 'BV1xx411c7XX', pic: 'https://i0.hdslb.com/bfs/v.jpg', stat: { danmaku: 40 } } },
        },
      },
    },
    {
      id: 333, type: 'DYNAMIC_TYPE_LIVE_RCMD',
      modules: {
        module_author: { name: 'やーちゃんOfficial', mid: 1377545740, pub_time: 1732700200 },
        module_dynamic: { desc: { type: 'DYNAMIC_TYPE_LIVE_RCMD' }, major: { live: { title: '开播啦', room_id: 25760587, cover: 'https://i0.hdslb.com/bfs/l.jpg' } } },
      },
    },
  ];
  const nav = { code: 0, data: { wbi_img: { img_url: 'https://i.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' } } };
  const spi = { code: 0, data: { b_3: 'BUVID', b_4: 'B4' } };
  const feed = { code: 0, data: { items, offset: 'off-1', has_more: true } };
  const h = stubHttp({ 'web-interface/nav': nav, 'finger/spi': spi, 'feed/space': feed });
  const state = {};
  const res = await dyn.check(ctxFor(dyn, { account: { key: '1377545740', mid: 1377545740, label: '动态' }, state, http: h, browser: { available: false } }));
  assert.equal(res.ok, true);
  assert.equal(res.strategy, 'api');
  const byId = Object.fromEntries(res.items.map((i) => [i.nativeId, i]));
  assert.equal(res.items.length, 3);
  assert.equal(byId['111'].kind, 'post');
  assert.equal(byId['111'].images[0], 'https://i0.hdslb.com/bfs/new_dyn/abc.jpg', 'pic upscaled (@ size params stripped)');
  assert.equal(byId['111'].metrics.likes, 20);
  assert.equal(byId['222'].kind, 'video');
  assert.equal(byId['222'].url, 'https://www.bilibili.com/video/BV1xx411c7XX');
  assert.equal(byId['333'].kind, 'live_start');
  assert.equal(byId['333'].live, true);
  assert.equal(byId['333'].url, 'https://live.bilibili.com/25760587');
  // head continuation token is recorded, but the POLL cursor must not move
  assert.equal(state.latestOffset, 'off-1');
  assert.equal(state.offset, undefined, 'check() must never advance a paging cursor');
  assert.equal(state.page, undefined);
  assert.equal(byId['111'].ts, 1732700000000);
});

test('bilibiliDynamic: falls back to the browser session when the API is banned', async () => {
  const banned = async () => ({ ok: false, status: 412, text: '', json: { code: -412, message: 'request was banned' }, headers: {} });
  const browser = {
    available: true,
    read: async (url, o) => ({
      out: [{ id: '99887766', href: 'https://t.bilibili.com/99887766', text: 'ブラウザ経由の动态', time: '2小时前', img: '' }],
      logged: true,
    }),
  };
  const res = await dyn.check(ctxFor(dyn, { account: { key: '1377545740', mid: 1377545740 }, state: {}, http: banned, browser }));
  assert.equal(res.strategy, 'browser');
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].text, 'ブラウザ経由の动态');
  assert.equal(res.items[0].url, 'https://t.bilibili.com/99887766');
});

/* -------------------------------- youtube ------------------------------ */
const RSS_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <title>やーちゃん /Ya-chan</title>
 <entry>
  <id>yt:video:abc123DEF45</id><yt:videoId>abc123DEF45</yt:videoId><yt:channelId>UC5k7bnDqybM_etGKfVMXWvQ</yt:channelId>
  <title>【配信】今から直播します</title><link rel="alternate" href="https://www.youtube.com/watch?v=abc123DEF45"/>
  <author><name>やーちゃん</name></author>
  <published>2026-11-27T12:00:00+00:00</published><updated>2026-11-27T12:05:00+00:00</updated>
  <media:group><media:title>【配信】今から直播します</media:title>
   <media:thumbnail url="https://i.ytimg.com/vi/abc123DEF45/hqdefault.jpg"/>
   <media:description>説明 &amp; タグ &lt;b&gt;html&lt;/b></media:description>
   <media:statistics views="900"/></media:group>
 </entry>
 <entry>
  <id>yt:video:oldVideo001</id><yt:videoId>oldVideo001</yt:videoId><yt:channelId>UC5k7bnDqybM_etGKfVMXWvQ</yt:channelId>
  <title>過去の動画</title><link rel="alternate" href="https://www.youtube.com/watch?v=oldVideo001"/>
  <published>2026-11-20T12:00:00+00:00</published><updated>2026-11-20T12:00:00+00:00</updated>
  <media:group><media:title>過去の動画</media:title><media:description/>
   <media:thumbnail url="https://i.ytimg.com/vi/oldVideo001/hqdefault.jpg"/></media:group>
 </entry>
</feed>`;

test('youtube: RSS parse + live start/end transitions', async () => {
  const livePage = (isLive) => `<html><body>${isLive ? 'ytInitialPlayerResponse={"playabilityStatus":{"status":"LIVE","liveBroadcastDetails":{"isLiveNow":true}},"videoDetails":{"videoId":"abc123DEF45","isLive":true}}' : '{"isLiveNow":false}'}</body></html>`;
  function h(liveNow) {
    return async (url) => {
      if (url.includes('/feeds/videos.xml')) return { ok: true, status: 200, text: RSS_FIXTURE, json: null, headers: {} };
      if (url.includes('live_stream')) return liveNow ? { ok: true, status: 200, text: '#EXTM3U\nhttps://manifest.googlevideo.com/x.m3u8', json: null, headers: {} } : { ok: false, status: 404, text: '404', json: null, headers: {} };
      if (url.includes('/youtubei/v1/player')) return { ok: true, status: 200, text: JSON.stringify({ playabilityStatus: { status: liveNow ? 'LIVE' : 'OPERATING', liveBroadcastDetails: { isLiveNow: liveNow }, videoDetails: {} }, videoDetails: { title: 'やーちゃん 配信' } }), json: { playabilityStatus: { status: liveNow ? 'LIVE' : 'OPERATING' }, videoDetails: { title: 'やーちゃん 配信' } }, headers: {} };
      if (url.includes('/live')) return { ok: true, status: 200, text: livePage(liveNow), json: null, headers: {} };
      throw new Error('unmapped ' + url);
    };
  }
  const state = {};
  const acc = { key: 'UC5k7bnDqybM_etGKfVMXWvQ', label: 'やーちゃん /Ya-chan' };
  const r1 = await yt.check(ctxFor(yt, { account: acc, state, http: h(false) }));
  assert.equal(r1.live, false);
  assert.equal(r1.items.length, 2, 'both feed entries surfaced');
  const fresh = r1.items.find((i) => i.nativeId === 'abc123DEF45');
  assert.equal(fresh.title, '【配信】今から直播します');
  assert.equal(fresh.images[0], 'https://i.ytimg.com/vi/abc123DEF45/hqdefault.jpg');
  assert.equal(fresh.live, false);

  const r2 = await yt.check(ctxFor(yt, { account: acc, state, http: h(true) }));
  const start = r2.items.find((i) => i.kind === 'live_start');
  assert.ok(start, 'live_start emitted when the probe flips to live');
  assert.equal(start.live, true);
  assert.equal(state.live, true);
  assert.ok(state.startedAt > 0);

  const r3 = await yt.check(ctxFor(yt, { account: acc, state, http: h(true) }));
  assert.ok(!r3.items.find((i) => i.kind === 'live_start'), 'no duplicate live_start while still live');

  const r4 = await yt.check(ctxFor(yt, { account: acc, state, http: h(false) }));
  assert.equal(r4.items.find((i) => i.kind === 'live_end').kind, 'live_end');
  assert.equal(state.live, false);
});

test('youtube: resolves the channel id from the handle when not configured', async () => {
  const state = {};
  const h = async (url) => {
    if (url.includes('youtube.com/@Ya-chan') && !url.includes('feeds')) return { ok: true, status: 200, text: '<html>"externalId":"UC5k7bnDqybM_etGKfVMXWvQ"</html>', json: null, headers: {} };
    if (url.includes('/feeds/videos.xml')) return { ok: true, status: 200, text: RSS_FIXTURE, json: null, headers: {} };
    if (url.includes('live_stream') || url.includes('/live')) return { ok: false, status: 404, text: '', json: null, headers: {} };
    if (url.includes('youtubei')) return { ok: false, status: 429, text: '', json: null, headers: {} };
    throw new Error('unmapped ' + url);
  };
  const cfg = { ...DEFAULTS.youtube, channelId: '' };
  const res = await yt.check({ source: 'youtube', cfg: { ...cfg, account: {} }, account: { key: 'x' }, state, http: h, log: () => {}, browser: { available: false }, bilibiliCookies: '' });
  assert.equal(state.channelId, 'UC5k7bnDqybM_etGKfVMXWvQ', 'resolved id cached in state');
  assert.ok(res.items.length >= 1);
});

/* -------------------------------- twitter ------------------------------ */
test('youtube: a good feed parses; an id-less feed fails loudly instead of silently', async () => {
  const good = `<feed><entry><id>yt:video:aaa11122233</id><yt:videoId>aaa11122233</yt:videoId><title>A</title>
   <published>2026-11-27T09:00:00+00:00</published><updated>2026-11-27T09:00:00+00:00</updated>
   <media:group><media:title>A</media:title><media:thumbnail url="https://i.ytimg.com/vi/aaa11122233/hqdefault.jpg"/></media:group></entry>
   <entry><id>yt:video:bbb22233344</id><yt:videoId>bbb22233344</yt:videoId><title>B</title>
   <published>2026-11-26T09:00:00+00:00</published><media:group><media:title>B</media:title></media:group></entry></feed>`;
  const h = stubHttp({ 'feeds/videos.xml': good, 'live_stream': { ok: false }, '/live': '<html></html>', youtubei: { playabilityStatus: { status: 'OPERATING' } } });
  const http = async (url, o) => {
    const r = await h(url, o);
    if (typeof r === 'string') return { ok: true, status: 200, text: r, json: null, headers: {} };
    if (r && r.text === undefined && r.json === undefined) return { ok: false, status: 404, text: '', json: null, headers: {} };
    return { ...r, text: typeof r === 'string' ? r : JSON.stringify(r), json: typeof r === 'object' ? r : null };
  };
  const res = await yt.check({ source: 'youtube', cfg: { ...DEFAULTS.youtube, account: { key: 'c' } }, account: { key: 'c', channelId: 'UC5k7bnDqybM_etGKfVMXWvQ' }, state: {}, http, log: () => {}, browser: { available: false } });
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].nativeId, 'aaa11122233');
  assert.equal(res.items[0].url, 'https://www.youtube.com/watch?v=aaa11122233');

  const broken = async () => ({ ok: true, status: 200, text: '<feed><entry><id>yt:other:xxx</id><title>no id</title></entry></feed>', json: null, headers: {} });
  // v1.5.4: a broken subscription feed no longer aborts the whole pass (community posts
  // and the live probe are still useful), but it must be reported as a FAILURE, loudly.
  const bad = await yt.check({ source: 'youtube', cfg: { ...DEFAULTS.youtube, account: { key: 'c' } }, account: { key: 'c', channelId: 'UCaAAAAAAAAAAAAAAAAAAAAA' }, state: {}, http: broken, log: () => {}, browser: { available: false } });
  assert.equal(bad.ok, false, 'a malformed feed is not silently tolerated');
  assert.match(bad.detail + bad.hint, /no video ids found/, 'the underlying reason is surfaced');
});

test('twitter: API v2 payloads parse into normalized posts', async () => {
  const lookup = { data: { id: '111222333', username: 'yahchan88' } };
  const tweets = {
    data: [
      { id: '5001', text: '今夜21:00から配信やります～！', created_at: '2026-11-27T12:30:00.000Z', public_metrics: { like_count: 200, retweet_count: 12, reply_count: 30, impression_count: 22000 }, attachments: { photos: [{ url: 'https://pbs.twimg.com/p1.jpg' }] }, lang: 'ja' },
      { id: '5000', text: '過去のツイート', created_at: '2026-11-26T12:30:00.000Z', public_metrics: { like_count: 10 } },
    ],
  };
  const h = stubHttp({ 'users/by/username': lookup, '/tweets?': tweets });
  const cfg = { ...DEFAULTS.twitter, strategy: 'api', bearer: 'tok' };
  const state = {};
  const res = await tw.check({ source: 'twitter', cfg: { ...cfg, account: { key: 'yahchan88', username: 'yahchan88', label: '@yahchan88' } }, account: { key: 'yahchan88', username: 'yahchan88', label: '@yahchan88' }, state, http: h, log: () => {}, browser: { available: false } });
  assert.equal(res.strategy, 'api');
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].id, 'twitter:yahchan88:5001');
  assert.equal(res.items[0].url, 'https://x.com/yahchan88/status/5001');
  assert.equal(res.items[0].metrics.likes, 200);
  assert.equal(res.items[0].metrics.views, 22000);
  assert.deepEqual(res.items[0].images, ['https://pbs.twimg.com/p1.jpg']);
  assert.equal(state.sinceId, '5001', 'since_id cursor stored');
});

test('twitter: graphql payload walks instructions, skips cursors/ad, stores bottom cursor', async () => {
  const byName = { data: { user: { result: { rest_id: '999' } } } };
  const tweet = (id, text, extra = {}) => ({
    entryId: `tweet-${id}`,
    content: { itemContent: { tweet: { rest_id: String(id), legacy: { id_str: String(id), full_text: text, created_at: 'Fri Nov 27 12:00:00 +0000 2026', favorite_count: 44, retweet_count: 2, views: { count: '900' }, ...extra } } } },
  });
  const gql = {
    data: {
      user: {
        result: {
          timeline_v2: {
            timeline: {
              instructions: [
                {
                  type: 'TimelineAddEntries',
                  entries: [
                    { entryId: 'cursor-top-1', content: { entryType: 'TimelineCursor' } },
                    tweet(7001, 'graphql 経由の投稿 🌺', { entity_metadata: { media_details: { details: [{ media_url_https: 'https://pbs.twimg.com/g.jpg' }] } } }),
                    {
                      entryId: 'timeline-conversations-1',
                      content: { items: [{ item: tweet(7002, 'nested module item') }] },
                    },
                    { entryId: 'cursor-bottom-1', content: { entryType: 'TimelineCursor', cursor: { value: 'BOTTOMCURSOR' } } },
                  ],
                },
              ],
            },
          },
        },
      },
    },
  };
  const cfg = { ...DEFAULTS.twitter, strategy: 'graphql', authCookie: 'a', ct0: 'c' };
  const h = stubHttp({ UserByScreenName: byName, UserTweets: gql });
  const state = {};
  const acc = { key: 'yaaahchan888', username: 'yaaahchan888', label: '@yaaahchan888' };
  const res = await tw.check({ source: 'twitter', cfg: { ...cfg, account: acc }, account: acc, state, http: h, log: () => {}, browser: { available: false } });
  assert.equal(res.strategy, 'graphql');
  const ids = res.items.map((i) => i.nativeId).sort();
  assert.ok(ids.includes('7001'), 'direct tweet entry parsed');
  assert.equal(state.restId, '999');
  assert.equal(state.cursor, 'BOTTOMCURSOR');
  const one = res.items.find((i) => i.nativeId === '7001');
  assert.equal(one.images[0], 'https://pbs.twimg.com/g.jpg:large');
  assert.equal(one.metrics.views, 900);
});

test('twitter: syndication embed payload parses without credentials', async () => {
  const page = `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { timeline: { entries: [{ content: { tweet: { id_str: '8801', full_text: 'syndication で取れた', created_at: 'Fri Nov 27 10:00:00 +0000 2026', favorite_count: 5, entities: { media: [{ media_url_https: 'https://pbs.twimg.com/s.jpg' }] } } } }] } } },
  })}</script></html>`;
  const cfg = { ...DEFAULTS.twitter, strategy: 'syndication' };
  const h = stubHttp({ 'timeline-profile': page });
  const acc = { key: 'yahchan88', username: 'yahchan88' };
  const res = await tw.check({ source: 'twitter', cfg: { ...cfg, account: acc }, account: acc, state: {}, http: h, log: () => {}, browser: { available: false } });
  assert.equal(res.strategy, 'syndication');
  assert.equal(res.items[0].text, 'syndication で取れた');
  assert.deepEqual(res.items[0].images, ['https://pbs.twimg.com/s.jpg:small']);
});

test('twitter: RSS strategy handles both {user} templates and plain prefixes', async () => {
  const rss = `<rss><channel><item><title>t</title><link>https://x.com/yahchan88/status/4242</link><pubDate>Fri, 27 Nov 2026 10:00:00 GMT</pubDate><description>&lt;p&gt;rss 投稿&lt;/p&gt;</description></item></channel></rss>`;
  for (const base of ['https://rss.example/twitter/user/{user}', 'https://rss.example/twitter/user']) {
    const cfg = { ...DEFAULTS.twitter, strategy: 'rss', rssUrl: base };
    const acc = { key: 'yahchan88', username: 'yahchan88' };
    const res = await tw.check({ source: 'twitter', cfg: { ...cfg, account: acc }, account: acc, state: {}, http: stubHttp({ 'rss.example': rss }), log: () => {}, browser: { available: false } });
    assert.equal(res.strategy, 'rss', base);
    assert.equal(res.items[0].nativeId, '4242');
    assert.equal(res.items[0].text, 'rss 投稿');
  }
});

test('twitter: reports every strategy tried when all fail (and asks for login)', async () => {
  const h = async () => ({ ok: false, status: 429, text: 'Rate limit exceeded', json: null, headers: {} });
  const browser = { available: true, read: async () => ({ error: 'X 未登录', needLogin: true, out: [], needLoginFlag: true }) };
  const acc = { key: 'yahchan88', username: 'yahchan88' };
  const res = await tw.check({ source: 'twitter', cfg: { ...DEFAULTS.twitter, account: acc }, account: acc, state: {}, http: h, log: () => {}, browser });
  assert.equal(res.items.length, 0);
  assert.ok(res.tried.length >= 3, 'tried list populated');
  assert.match(res.hint, /登录/);
});

/* ---------------------------------- qq --------------------------------- */
test('qq: bridge payloads (plain + OneBot) normalize into items', () => {
  const account = { key: 'qq-main', label: 'QQ 频道' };
  const a = qq.fromBridge({ text: 'やーちゃん 開播啦', user: 'bot', channel: 'c1', ts: 1732700000 }, account);
  assert.equal(a.kind, 'live_start');
  assert.equal(a.ts, 1732700000000);
  assert.equal(a.id, 'qq:c1:' + (a.nativeId));
  const one = normalise({ post_type: 'message', message_type: 'guild', message: [{ type: 'text', data: { text: 'onebot 文本' } }], sender: { nickname: '小明' }, channel_id: 'c2', time: 1732700100 })[0];
  assert.equal(one.user, '小明');
  assert.match(one.text, /onebot 文本/);
  const many = normalise({ messages: [{ text: 'a' }, { text: 'b' }] });
  assert.equal(many.length, 2);
  assert.equal(normalise({ nothing: true }).length, 0);
});

test('qq: HTTP bridge accepts pushes, enforces the token, rejects junk', async () => {
  const got = [];
  const port = 18000 + Math.floor(Math.random() * 2000);
  const bridge = new QqBridge({ port, token: 'sekret', onMessage: (m) => got.push(m), log: () => {} });
  await bridge.start();
  const post = (body, headers = {}) =>
    fetch(`http://127.0.0.1:${port}/qq`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  assert.equal((await post({ text: 'x' })).status, 401, 'missing token rejected');
  const good = await post({ text: 'やーちゃん 今から配信', user: 'u2', channel: 'ch' }, { 'x-hook-token': 'sekret' });
  assert.equal(good.status, 200);
  assert.equal(got.length, 1);
  const junk = await post('not json at all', { 'x-hook-token': 'sekret' });
  assert.ok([200, 401, 422].includes(junk.status));
  const empty = await post({ foo: 1 }, { 'x-hook-token': 'sekret' });
  assert.equal(empty.status, 422, 'no message field → 422');
  const health = await fetch(`http://127.0.0.1:${port}/ping`);
  assert.equal((await health.json()).ok, true);
  bridge.stop();
});

test('qq: check() reflects the real listener, not stale state', async () => {
  const base = { account: { key: 'qq-main', label: 'QQ 频道' }, http: stubHttp({}) };
  const running = await qq.check({ ...ctxFor(qq, base), state: { bridge: { lastAt: Date.now() } }, qqBridge: { running: true, port: 8789, stats: { received: 4, rejected: 0, lastAt: Date.now() } } });
  assert.match(running.detail, /监听中 · 收到 4 条|监听中 127\.0\.0\.1:8789 · 收到 4 条/);
  assert.equal(running.ok, true);
  assert.equal(running.push, true);

  const bound = await qq.check({ ...ctxFor(qq, base), state: { bridge: { lastAt: Date.now() } }, qqBridge: { running: false, port: 8789, error: 'EADDRINUSE', stats: {} } });
  assert.equal(bound.ok, false, 'a dead listener is reported as a failure');
  assert.match(bound.detail, /EADDRINUSE/);
  assert.match(bound.hint, /bridgePort/);

  const silent = await qq.check({ ...ctxFor(qq, base), state: {}, qqBridge: { running: true, port: 8789, stats: { received: 0, rejected: 2, lastAt: 0 } } });
  assert.match(silent.hint, /token/);
});

/* ------------------------- adding people by paste ------------------------ */
test('parse: link shapes -> talent fields (space, room, x, youtube, ids)', () => {
  const { parseTalentInput } = require('../src/core/parse');
  assert.equal(parseTalentInput('https://space.bilibili.com/688053738/dynamic').biliUid, 688053738);
  assert.equal(parseTalentInput('https://live.bilibili.com/22529843?spm_id=33.1').biliRoom, 22529843);
  assert.equal(parseTalentInput('直播间 https://live.bilibili.com/22529843 快看').biliRoom, 22529843, 'trailing text ok');
  const bio = parseTalentInput('新人酱V\nhttps://x.com/newbie_v\nhttps://twitter.com/alt_acc\nhttps://www.youtube.com/@NewbieV');
  assert.deepEqual(bio.xHandles, ['newbie_v', 'alt_acc']);
  assert.equal(bio.youtubeHandle, '@NewbieV');
  assert.equal(bio.name, '新人酱V', 'first non-url line is the display name');
  assert.deepEqual(parseTalentInput('688053738 22529843').numbers, [688053738, 22529843], 'bare ids collected for probing');
  assert.equal(parseTalentInput('只看视频 https://www.youtube.com/watch?v=abc123DEF45').youtubeHandle, '', 'a video link is not a channel');
  assert.equal(parseTalentInput('https://x.com/status/123').xHandles.length, 0, 'reserved path ignored');
});

test('parse: pasting the same person twice merges into the existing row', async () => {
  const { addFromText } = require('../src/core/talent');
  const base = structuredClone(DEFAULTS_TALENTS);
  const http = stubHttp({
    'room/v1/Room/get_info': { code: 0, data: { uid: 688053738, title: '天命人酸败修仙大乱斗！', live_status: 0, attention: 83390 } },
    'Master/info': { code: 0, data: { info: { uid: 688053738, uname: '卡诺娅Kanoa', face: 'f.jpg' } } },
  });
  const first = await addFromText(http, base, '新人酱 https://live.bilibili.com/22529843');
  assert.equal(first.updated, true, 'merged into 卡诺娅 by room id');
  assert.equal(first.talents.length, 2, 'no third row appears');
  assert.equal(first.row.key, 'kanoa', 'existing identity key is preserved');
  assert.equal(first.row.name, '卡诺娅Kanoa', 'a real name is not overwritten by pasted text');
  const again = await addFromText(http, first.talents, 'https://space.bilibili.com/688053738');
  assert.equal(again.updated, true);
  assert.equal(again.talents.length, 2);
  const fresh = await addFromText(http, again.talents, '看看这位 https://space.bilibili.com/999888777');
  assert.equal(fresh.updated, false);
  assert.equal(fresh.talents.length, 3);
  assert.equal(fresh.row.biliUid, 999888777);
  const junk = await addFromText(http, fresh.talents, '你好，帮我盯着她');
  assert.match(junk.error, /没有识别出/);
});

test('config: duplicate talent rows self-heal on load', () => {
  const { dedupeTalents, reconcileTalents } = require('../src/core/config');
  const collapsed = dedupeTalents([
    { key: 'a', name: 'A', biliRoom: 22529843, biliUid: 688053738, xHandles: [] },
    { key: 'b', name: 'B', biliRoom: 22529843, xHandles: [] },
    { key: 'c', name: 'C', biliUid: 4242, xHandles: ['gal_c'] },
  ]);
  assert.equal(collapsed.length, 2, 'room collision collapses, unrelated row stays');
  assert.equal(collapsed[0].biliUid, 688053738, 'fields merge into the kept row');
  assert.equal(collapsed[0].key, 'a', 'first identity wins');
  const byHandle = dedupeTalents([
    { key: 'a', name: 'A', xHandles: ['same_gal'] },
    { key: 'b', name: 'B', xHandles: ['SAME_GAL'] },
  ]);
  assert.equal(byHandle.length, 1, 'x handle collision collapses case-insensitively');
  // a settings file that already contains the duplicate heals when loaded
  const healed = normalize({
    talents: [
      { key: 'kanoa', name: '卡诺娅Kanoa', biliUid: 688053738, biliRoom: 22529843, xHandles: [] },
      { key: 'u688053738', name: '卡诺娅Kanoa', biliUid: 688053738, biliRoom: 22529843, xHandles: [] },
    ],
  });
  assert.equal(healed.talents.filter((t) => String(t.biliUid) === '688053738').length, 1);
  assert.equal(healed.bilibiliLive.accounts.filter((a) => a.roomId === 22529843).length, 1, 'no double polling of one room');
  // patching by an aliased key must not add a row
  const patched = reconcileTalents(
    [{ key: 'kanoa', name: '卡诺娅', biliRoom: 22529843, xHandles: [] }],
    [{ key: 'u688053738', name: '卡诺娅Kanoa', biliRoom: 22529843, xHandles: [] }]
  );
  assert.equal(patched.length, 1);
  assert.equal(patched[0].key, 'kanoa');
  assert.equal(patched[0].name, '卡诺娅Kanoa');
});

/* ------------------------------- manager ------------------------------- */
test('manager: first run seeds silently, later runs notify, duplicates suppressed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-'));
  const events = [];
  const m = new Manager({ dir, browser: { available: false }, onEvent: (k, p) => events.push([k, p && (p.items ? p.items.length : p.source || k)]) });
  let n = 0;
  const item = () => makeItem({ source: 'bilibiliDynamic', accountId: '1377545740', nativeId: String(++n), text: 't' + n, ts: Date.now() });
  const first = m.accept([item(), item()], 'bilibiliDynamic', true);
  assert.equal(first.length, 0, 'initial run is silent');
  assert.equal(m.items.length, 2, 'history still stored');
  const second = m.accept([item()], 'bilibiliDynamic', false);
  assert.equal(second.length, 1, 'new item notifies');
  const dup = m.accept([{ ...second[0] }], 'bilibiliDynamic', false);
  assert.equal(dup.length, 0, 'duplicate id suppressed');
  const old = m.accept([makeItem({ source: 'twitter', accountId: 'yahchan88', nativeId: 'ancient', text: 'old', ts: Date.now() - 86400000 * 3 })], 'twitter', false);
  assert.equal(old.length, 0, 'stale items do not ping');
  assert.equal(m.unreadCounts().all, 1, 'only the freshly notified item is unread');
  m.markRead([]);
  assert.equal(m.unreadCounts().all, 0);
  assert.ok(m.feed({ source: 'twitter' }).length === 1);
  assert.ok(m.feed({ query: 't1' }).length >= 1);
  assert.ok(m.liveBoard().length >= 1);
  m.store.flushNow();
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'items.json'), 'utf8'));
  assert.equal(raw.length, m.items.length, 'items persisted');
  assert.ok(fs.existsSync(path.join(dir, 'state.json')));
  m.clearFeed('twitter');
  assert.equal(m.feed({ source: 'twitter' }).length, 0);
});

test('manager: ingest() lands QQ pushes in the feed and emits events', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-'));
  const ev = [];
  const m = new Manager({ dir, browser: { available: false }, onEvent: (k, p) => ev.push(k) });
  m.settings.qq.enabled = true;
  const it = m.ingest({ text: '配信始まったよ', user: 'notify-bot', channel: 'c9' });
  assert.equal(it.source, 'qq');
  assert.equal(m.feed({ source: 'qq' })[0].text, '配信始まったよ');
  assert.ok(ev.includes('item:new'), 'item:new emitted');
  assert.ok(ev.includes('items'));
  const again = m.ingest({ text: '配信始まったよ', user: 'notify-bot', channel: 'c9', msg_id: 'same' });
  assert.equal(m.feed({ source: 'qq' }).filter((i) => i.id === again.id).length, 1, 'same msg_id not duplicated');
});

test('manager: settings round-trip, reschedule respects 15s floor, stop is clean', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-'));
  const m = new Manager({ dir, onEvent: () => {} });
  m.saveSettings({ youtube: { intervalMs: 1000, enabled: true }, general: { sound: false } });
  assert.equal(m.settings.youtube.intervalMs, 15000);
  assert.equal(m.settings.general.sound, false);
  assert.equal(m.timers.has('youtube'), true);
  m.saveSettings({ youtube: { enabled: false } });
  assert.equal(m.timers.has('youtube'), false, 'timer cleared when source disabled');
  m.stop();
});

test('manager: adapter failures set status flags instead of throwing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  const real = util.http;
  m.settings.twitter.enabled = true;
  const res = await m.check('twitter');
  assert.equal(res.status.ok, false);
  assert.ok(res.status.detail.length > 0);
  assert.ok(typeof res.status.hint === 'string');
  assert.equal(m.statuses.twitter.next > Date.now(), true);
});

test('store: atomic writes survive reload', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-'));
  const s = new Store(dir);
  s.saveSettings({ a: 1 });
  s.saveState({ seen: { x: 1 } });
  s.saveItems([{ id: 'i1' }]);
  const s2 = new Store(dir);
  assert.deepEqual(s2.loadSettings(), { a: 1 });
  assert.deepEqual(s2.loadState().seen, { x: 1 });
  assert.equal(s2.loadItems()[0].id, 'i1');
  assert.equal(fs.existsSync(path.join(dir, 'items.json.tmp')), false, 'temp file renamed away (atomic write)');
});

test('manager: status rolls up one row per monitored account', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-'));
  const room = (s, t) => ({ code: 0, data: { uid: 1, room_id: 1, live_status: s, title: t, attention: 5, online: 1, user_cover: '' } });
  const body = {
    '25760587': room(1, 'やーちゃん 标题'),
    '22529843': room(0, '卡诺娅 标题'),
  };
  const fakeHttp = async (url) => {
    for (const [k, v] of Object.entries(body)) if (url.includes(k)) return { ok: true, status: 200, text: JSON.stringify(v), json: v, headers: {} };
    return { ok: false, status: 412, text: '', json: { code: -412, message: 'banned' }, headers: {} };
  };
  // http is injected, which is also how the engine will run inside a WebView
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {}, http: fakeHttp });
  await m.check('bilibiliLive');
  const st = m.statuses.bilibiliLive;
  assert.equal(st.accounts.length, 2);
  assert.equal(st.ok, true);
  assert.equal(st.live, true, 'one room live -> source shows LIVE');
  assert.match(st.detail, /やーちゃん:.*卡诺娅Kanoa:/, 'roll-up names both');
  assert.match(st.accounts[0].detail, /LIVE/);
  assert.match(st.accounts[1].detail, /待播/);
  assert.equal(m.liveBoard().length, 4, '2 rooms + youtube + missevan live room');
});

test('forward: ntfy / telegram / pushover / webhook request shapes', () => {
  const { buildRequest } = require('../src/core/forwarders');
  const msg = { kind: 'live_start', source: 'bilibiliLive', accountLabel: '卡诺娅Kanoa · 直播 22529843', title: '🔴 开播 · 卡诺娅Kanoa', text: '天命人酸败修仙大乱斗！', url: 'https://live.bilibili.com/22529843', ts: 1732700000000, urgent: true, talent: 'kanoa', metrics: { online: 12 } };
  const n = buildRequest({ provider: 'ntfy', server: 'https://ntfy.sh', topic: 'ya-chk' }, msg);
  assert.equal(n.url, 'https://ntfy.sh/ya-chk');
  assert.equal(n.method, 'POST');
  assert.equal(String(n.headers.priority), '4');
  assert.notEqual(n.headers.title, msg.title, 'non-ascii title is encoded for transport');
  assert.equal(n.headers.click, msg.url);
  assert.equal(typeof n.body, 'string');
  const self = buildRequest({ provider: 'ntfy', server: 'https://push.example.com/', topic: 'priv' }, msg);
  assert.equal(self.url, 'https://push.example.com/priv', 'self-hosted server supported');
  const tg = buildRequest({ provider: 'telegram', telegramToken: '1:ABC', telegramChat: '42' }, msg);
  assert.match(tg.url, /bot1:ABC\/sendMessage/);
  assert.equal(JSON.parse(tg.body).chat_id, '42');
  assert.match(JSON.parse(tg.body).text, /开播/);
  const po = buildRequest({ provider: 'pushover', pushoverApp: 'a', pushoverUser: 'u' }, msg);
  assert.equal(JSON.parse(po.body).priority, 1);
  assert.equal(JSON.parse(po.body).url, msg.url);
  const wh = buildRequest({ provider: 'webhook', webhookUrl: 'http://127.0.0.1:9/evt', webhookToken: 'tk' }, msg);
  const body = JSON.parse(wh.body);
  assert.equal(body.event, 'live_start');
  assert.equal(body.talent, 'kanoa');
  assert.equal(wh.headers['x-hook-token'], 'tk');
});

test('forward: non-ASCII titles are encoded for HTTP header legality', () => {
  const { buildRequest } = require('../src/core/forwarders');
  const msg = { kind: 'live_start', title: '🔴 开播 · 卡ノ娅Kanoa', text: '天命人', url: 'https://live.bilibili.com/22529843', urgent: true };
  const r = buildRequest({ provider: 'ntfy', topic: 't' }, msg);
  const isByteString = (v) => /^[\x20-\xFF]*$/.test(String(v));
  assert.ok(isByteString(r.headers.title), 'title header must be latin-1 for fetch');
  assert.ok(isByteString(r.headers.click), 'click header must be latin-1');
  assert.ok(/^=\?UTF-8\?B\?[A-Za-z0-9+/]+=*\?=$/.test(r.headers.title), 'encoded-word form ntfy decodes: ' + r.headers.title);
  const decoded = Buffer.from(r.headers.title.slice('=?UTF-8?B?'.length, -'?='.length), 'base64').toString('utf8');
  assert.equal(decoded, msg.title, 'round-trips to the original emoji + CJK title');
  const ascii = buildRequest({ provider: 'ntfy', topic: 't' }, { kind: 'post', title: 'Live now', text: 'x' });
  assert.equal(ascii.headers.title, 'Live now', 'plain ascii stays readable in raw headers');
});

test('forward: kind switches, config guard, and live delivery to a local endpoint', async () => {
  const http = require('http');
  const { Forwarder } = require('../src/core/forwarders');
  const hits = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => { hits.push({ url: req.url, token: req.headers['x-hook-token'], body: b }); res.writeHead(200); res.end('{"ok":true}'); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  let cfg = normalize({ forward: { enabled: true, provider: 'webhook', webhookUrl: `http://127.0.0.1:${port}/evt`, webhookToken: 'tk', sendPosts: false, sendLive: true } });
  const f = new Forwarder({ getSettings: () => cfg, log: () => {} });
  assert.equal(f.enabled, true);
  const skipped = await f.send({ kind: 'post', source: 'twitter', accountLabel: 'x', text: 't', ts: Date.now() });
  assert.equal(skipped.skipped, 'filtered', 'posts off -> not forwarded');
  assert.equal(hits.length, 0);
  const sent = await f.send({ kind: 'live_start', source: 'bilibiliLive', accountLabel: '卡诺娅', title: '开播', text: '天命人', url: 'https://live.bilibili.com/22529843', ts: Date.now(), talent: 'kanoa', urgent: true });
  assert.equal(sent.ok, true);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].token, 'tk');
  const parsed = JSON.parse(hits[0].body);
  assert.equal(parsed.talent, 'kanoa');
  assert.equal(parsed.source, 'bilibiliLive');
  assert.equal(f.stats.sent, 1);

  cfg = normalize({ forward: { enabled: true, provider: 'ntfy', topic: '' } });
  const nope = await f.send({ kind: 'live_start', source: 'x', accountLabel: 'x', text: 't', ts: Date.now() });
  assert.match(nope.skipped, /not configured/);
  cfg = normalize({ forward: { enabled: false, provider: 'ntfy', topic: 't' } });
  assert.equal(f.enabled, false);
  srv.close();
});

test('forward: ordinary posts are rate limited, live alerts are not', async () => {
  const { Forwarder } = require('../src/core/forwarders');
  let sent = 0;
  const http = async () => { sent++; return { ok: true, status: 200, text: '', json: null, headers: {} }; };
  const cfg = normalize({ forward: { enabled: true, provider: 'webhook', webhookUrl: 'http://127.0.0.1:9/x', maxPerMinute: 3 } });
  const f = new Forwarder({ getSettings: () => cfg, http, log: () => {} });
  for (let i = 0; i < 6; i++) await f.send({ kind: 'post', source: 'twitter', accountLabel: 'a', text: 't' + i, ts: Date.now() });
  assert.equal(sent, 3, 'only maxPerMinute ordinary items leave');
  assert.equal(f.stats.dropped, 3);
  for (let i = 0; i < 5; i++) await f.send({ kind: 'live_start', source: 'bilibiliLive', accountLabel: 'a', text: 't', ts: Date.now(), urgent: true });
  assert.equal(sent, 8, 'live/urgent always passes the limiter');
});

test('forward: unreachable endpoint never breaks the monitor loop', async () => {
  const { Forwarder } = require('../src/core/forwarders');
  const cfg = normalize({ forward: { enabled: true, provider: 'webhook', webhookUrl: 'http://127.0.0.1:1/none' } });
  const f = new Forwarder({ getSettings: () => cfg, http: async () => { throw new Error('ECONNREFUSED'); }, log: () => {} });
  const r = await f.send({ kind: 'live_start', source: 'youtube', accountLabel: 'y', text: 't', ts: Date.now() });
  assert.equal(r.ok, false);
  assert.equal(f.stats.failed, 1);
  assert.match(f.stats.lastError, /ECONNREFUSED/);
});

test('manager: fresh items are mirrored to the forwarder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  const seen = [];
  m.forwarder = { enabled: true, send: async (msg) => { seen.push(msg); return { ok: true }; } };
  const it = makeItem({ source: 'bilibiliLive', accountId: '22529843', accountLabel: '卡诺娅Kanoa · 直播 22529843', nativeId: 'start', kind: 'live_start', live: true, text: '天命人酸败修仙大乱斗！', ts: Date.now(), talent: 'kanoa' });
  m.publish([it]);
  await new Promise((r) => setImmediate(r));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].urgent, true, 'live marks forward urgent');
  assert.equal(seen[0].talent, 'kanoa');
  m.publish([]);
  assert.equal(seen.length, 1, 'nothing forwarded for an empty batch');
});

test('manager: alerts use an archived dynamic avatar only for the same talent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  const seen = [];
  m.forwarder = { enabled: true, send: async (msg) => { seen.push(msg); return { ok: true }; } };
  const stream = makeItem({ source: 'youtube', accountId: 'channel', nativeId: 'live', kind: 'live_start',
    talent: 'alice', url: 'https://example.com/live', images: ['https://example.com/cover.jpg'] });
  const dynamic = makeItem({ source: 'bilibiliDynamic', accountId: '1', nativeId: 'post', kind: 'post',
    talent: 'alice', avatar: 'https://example.com/face.jpg' });
  const wrong = makeItem({ source: 'bilibiliDynamic', accountId: '2', nativeId: 'post', kind: 'post',
    talent: 'bob', avatar: 'https://example.com/bob.jpg' });
  const oldLive = makeItem({ source: 'bilibiliLive', accountId: '3', nativeId: 'start', kind: 'live_start',
    talent: 'alice', avatar: 'https://example.com/old-cover.jpg', images: ['https://example.com/old-cover.jpg'] });
  m.items = [stream, wrong, oldLive, dynamic];
  m.mirror([stream]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen[0].avatar, dynamic.avatar);
  assert.equal(m.sampleAlert().avatar, dynamic.avatar);
  assert.equal(stream.avatar, '', 'the archive is not modified');
  assert.equal(m.alertAvatar({ ...stream, avatar: 'https://example.com/own.jpg' }), 'https://example.com/own.jpg');
  m.items = [stream, wrong, oldLive];
  assert.equal(m.alertAvatar(stream), '', 'other talents and old live covers are not profile images');
  assert.equal(m.alertAvatar({ ...stream, talent: '' }), '');
});

/* ------------------------------ web store ------------------------------- */
function fakeLS() {
  const m = new Map();
  return {
    get length() { return m.size; },
    key: (i) => [...m.keys()][i],
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}

test('webStore: round-trips settings/state/items and survives a reload', () => {
  const { WebStore } = require('../src/web/webStore');
  const ls = fakeLS();
  const a = new WebStore({ backend: ls });
  a.saveSettings({ talents: [{ key: 'x' }] });
  a.saveState({ seen: { k: 1 } });
  a.saveItems([{ id: 'i1' }, { id: 'i2' }]);
  a.flushNow();
  const b = new WebStore({ backend: ls });
  assert.deepEqual(b.loadSettings().talents, [{ key: 'x' }]);
  assert.deepEqual(b.loadState().seen, { k: 1 });
  assert.equal(b.loadItems().length, 2);
  assert.ok(b.usage() > 0, 'byte accounting');
});

test('webStore: a large feed is chunked and reassembled; stale shards are cleared', () => {
  const { WebStore } = require('../src/web/webStore');
  const ls = fakeLS();
  new WebStore({ backend: ls }).flushNow();
  const st = new WebStore({ backend: ls });
  const big = Array.from({ length: 900 }, (_, i) => ({ id: 'id' + i, text: 'x'.repeat(400), source: 'twitter' }));
  st.saveItems(big);
  st.flushNow();
  const parts = Number(ls.getItem('yachan:items:n'));
  assert.ok(parts > 1, `written in ${parts} chunks`);
  const back = new WebStore({ backend: ls }).loadItems();
  assert.equal(back.length, 900);
  assert.equal(back[899].id, 'id899');
  const st2 = new WebStore({ backend: ls });
  st2.saveItems([{ id: 'only' }]);
  st2.flushNow();
  assert.equal(new WebStore({ backend: ls }).loadItems().length, 1, 'no stale shards left');
});

test('webStore: QQ housekeeping restores a failed write and prevents queued message resurrection', () => {
  const { WebStore } = require('../src/web/webStore');
  const ls = fakeLS();
  const store = new WebStore({ backend: ls });
  store.CHUNK = 64;
  const m = new Manager({ store });
  m.items = [
    makeItem({ source: 'qq', nativeId: 'old', text: 'old message'.repeat(10) }),
    { ...makeItem({ source: 'qq', nativeId: 'saved', text: 'saved message'.repeat(10) }), star: true },
  ];
  store.saveItems(m.items);
  store.flushNow();
  const original = m.items;
  const setItem = ls.setItem;
  let fail = true;
  ls.setItem = (key, value) => {
    if (fail && key === 'yachan:items:1') {
      fail = false;
      throw new Error('fixture quota exceeded');
    }
    setItem(key, value);
  };
  assert.throws(() => m.housekeepQQ({ mode: 'all' }), /quota exceeded/);
  assert.equal(m.items, original);
  assert.deepEqual(store.loadItems(), original, 'failed chunked write restores the persisted archive');
  store.touch('items', original);
  assert.equal(m.housekeepQQ({ mode: 'all' }).removed, 1);
  assert.deepEqual(store.loadItems(), m.items, 'replacement is immediately durable');
  store.flushNow();
  assert.deepEqual(store.loadItems(), m.items, 'old pending data cannot return');
});

test('webStore: daily cleanup restores a failed checkpoint and persists the day across restarts', () => {
  const { WebStore } = require('../src/web/webStore');
  const ls = fakeLS();
  const store = new WebStore({ backend: ls });
  store.CHUNK = 64;
  const m = new Manager({ store });
  m.items = [makeItem({ source: 'qq', nativeId: 'old', ts: Date.now() - 30 * 864e5 }),
    { ...makeItem({ source: 'youtube', nativeId: 'saved', ts: Date.now() - 30 * 864e5 }), star: true }];
  const original = m.items;
  store.replaceItems(original);
  store.replaceState(m.state);
  const set = ls.setItem;
  let fail = true;
  ls.setItem = (key, value) => {
    if (fail && key === 'yachan:state:1') {
      fail = false;
      throw new Error('fixture checkpoint quota');
    }
    set(key, value);
  };
  assert.throws(() => m.housekeepDaily(), /checkpoint quota/);
  assert.equal(m.items, original);
  assert.deepEqual(store.loadItems(), original);
  assert.equal(store.loadState().dailyCleanup, undefined);
  store.touch('items', original);
  store.touch('state', m.state);
  assert.equal(m.housekeepDaily().removed, 1);
  store.flushNow();
  assert.equal(store.loadItems().length, 1);
  const restarted = new Manager({ store: new WebStore({ backend: ls }) });
  assert.equal(restarted.housekeepDaily().skipped, 'already-cleaned');
  assert.equal(restarted.items[0].star, true);
});

test('web engine: daily cleanup refreshes the feed without creating a phantom notification item', () => {
  const { createEngine } = require('../src/web/engine');
  const { WebStore } = require('../src/web/webStore');
  const e = createEngine({ store: new WebStore({ backend: fakeLS() }) });
  const feed = [];
  const status = [];
  const cleanup = [];
  e.on('feed', (event) => feed.push(event));
  e.on('status', (event) => status.push(event));
  e.on('engine:cleanup', (event) => cleanup.push(event));
  e.manager.items = [makeItem({ source: 'qq', nativeId: 'old', ts: Date.now() - 30 * 864e5 })];
  assert.equal(e.manager.runDailyCleanup().removed, 1);
  assert.equal(feed.length, 0, 'cleanup results and logs are not social posts');
  assert.equal(status.length, 1);
  assert.equal(status[0].source, 'all');
  assert.equal(cleanup.length, 1);
  assert.equal(cleanup[0].ok, true);
  assert.equal(e.manager.runDailyCleanup().skipped, 'already-cleaned');
  assert.equal(cleanup.length, 1);
});

test('web engine: direct Telegram alerts receive the profile avatar', async () => {
  const { createEngine } = require('../src/web/engine');
  const { WebStore } = require('../src/web/webStore');
  const requested = [];
  const e = createEngine({
    store: new WebStore({ backend: fakeLS() }),
    http: async (url) => { requested.push(url); return { ok: false, status: 403 }; },
  });
  e.manager.settings.forward = { enabled: false, telegramToken: 'token', telegramChat: '42' };
  e.manager.settings.telegram = { alerts: true, urgentOnly: false };
  const result = await e.manager.forwarder.send({ kind: 'post', avatar: 'https://example.com/avatar.jpg' });
  assert.ok(requested.includes('https://example.com/avatar.jpg'));
  assert.equal(result.tg.ok, false, 'Node has no canvas for web card rendering');
  e.stop();
});

test('web engine: a current Kanoa stream triggers one real notification without phantom status items', async () => {
  const { createEngine } = require('../src/web/engine');
  const { WebStore } = require('../src/web/webStore');
  const notifications = [];
  const feed = [];
  const liveTime = new Date(Date.now() - 2 * 3600000 + 480 * 60000).toISOString().slice(0, 19).replace('T', ' ');
  const e = createEngine({
    store: new WebStore({ backend: fakeLS() }),
    http: async () => ({ status: 200, json: { code: 0, data: { live_status: 1, title: 'Kanoa', live_time: liveTime } } }),
    onNotify: (item) => notifications.push(item),
  });
  e.manager.settings.bilibiliLive = { enabled: true, intervalMs: 0, accounts: [{ key: '22529843' }] };
  e.on('feed', (event) => feed.push(event));
  await e.manager.check('bilibiliLive', { initial: true });
  await e.manager.check('bilibiliLive');
  await e.manager.resync('bilibiliLive');
  e.stop();
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].kind, 'live_start');
  assert.equal(feed.length, 1, 'items/status/resync events must not masquerade as new social posts');
  assert.equal(feed[0].item.accountId, '22529843');
});

test('web engine: end-to-end with the web backend and an injected http client', async () => {
  const { createEngine } = require('../src/web/engine');
  const { WebStore } = require('../src/web/webStore');
  const { makeOfflineHttp } = require('../src/web/offlineFixtures');
  const e = createEngine({
    http: makeOfflineHttp(),
    store: new WebStore({ backend: fakeLS() }),
  });
  await e.check('bilibiliLive');
  await e.check('youtube');
  const st = await e.state();
  assert.equal(st.statuses.length, require('../src/core/manager').ADAPTERS.length, 'one status row per registered source');
  assert.ok(st.items.length > 0, 'items captured through the web engine');
  assert.ok(st.live.some((r) => r.live), 'fixture room reported LIVE');
  const added = await e.addTalent('新同学 https://space.bilibili.com/688053738');
  assert.equal(added.updated, true, 'watch-list dedupe works in the web layer too');
  const ins = await e.inspectTalent({ biliUid: 688053738, biliRoom: 22529843 });
  assert.equal(ins.uname, '卡诺娅Kanoa');
  assert.equal(ins.roomMatchesUid, true);
  const fwd = await e.testForward().catch(() => ({ ok: false }));
  assert.equal(typeof fwd, 'object');
  e.stop();
});

/* ----------------------------- mobile server ----------------------------- */
async function fetchText(url, opts = {}) {
  const r = await fetch(url, opts);
  return { status: r.status, text: await r.text(), ct: r.headers.get('content-type') || '' };
}

test('mobile: read-only view needs the token, then renders both talents', async () => {
  const { MobileServer } = require('../src/main/mobileServer');
  const data = () => ({
    items: [
      { source: 'bilibiliLive', kind: 'live_start', accountLabel: '卡诺娅Kanoa · 直播 22529843', title: '🔴 开播了！', text: '天命人酸败修仙大乱斗！', url: 'https://live.bilibili.com/22529843', ts: Date.now(), images: [], talent: 'kanoa' },
      { source: 'twitter', kind: 'post', accountLabel: 'やーちゃん (@yahchan88)', text: '今夜21時配信', url: 'https://x.com/yahchan88/status/1', ts: Date.now() - 60000, images: [] },
    ],
    live: [{ source: 'bilibiliLive', label: '卡诺娅Kanoa · 直播 22529843', live: true, title: '天命人酸败修仙大乱斗！', url: 'https://live.bilibili.com/22529843', startedAt: Date.now() - 120000 }],
    updatedAt: Date.now(),
  });
  const srv = new MobileServer({ port: 0, token: 'letmein', getData: data, onPush: () => ({ ok: true }), log: () => {} });
  await srv.start();
  const port = srv.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetchText(base + '/healthz')).status, 200, 'healthz is open');
  const denied = await fetchText(base + '/');
  assert.equal(denied.status, 401, 'no token -> 401');
  const page = await fetchText(base + '/?token=letmein');
  assert.equal(page.status, 200);
  assert.match(page.ct, /text\/html/);
  assert.ok(page.text.includes('卡诺娅Kanoa'), 'kanoa visible');
  assert.ok(page.text.includes('yahchan88'), 'yahchan visible');
  assert.ok(page.text.includes('1 直播中'), 'live pill rendered');
  assert.ok(page.text.includes('viewport'), 'mobile viewport meta');
  const api = await fetchText(base + '/api/state?token=letmein');
  const json = JSON.parse(api.text);
  assert.equal(json.items.length, 2);
  assert.equal(json.live.length, 1);
  assert.equal(json.live[0].label, '卡诺娅Kanoa · 直播 22529843');
  assert.equal(json.items[0].talent, 'kanoa');
  const pushed = await fetch(base + '/qq?token=letmein', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'from phone', account: 'kanoa' }) });
  assert.equal(pushed.status, 200);
  assert.equal(srv.stats.pushes, 1);
  srv.stop();
});

test('mobile: loopback-only when no token is configured, and items are escaped', async () => {
  const { MobileServer } = require('../src/main/mobileServer');
  const srv = new MobileServer({
    port: 0,
    token: '',
    getData: () => ({ items: [{ source: 'qq', kind: 'post', accountLabel: 'x', text: '<img src=x onerror=alert(1)>', ts: Date.now(), images: ['javascript:alert(1)'] }], live: [] }),
    log: () => {},
  });
  await srv.start();
  const port = srv.server.address().port;
  const page = await fetchText(`http://127.0.0.1:${port}/`);
  assert.equal(page.status, 200, 'no token -> usable on localhost');
  assert.ok(!page.text.includes('<img src=x onerror'), 'html escaped');
  assert.ok(!page.text.includes('javascript:'), 'no javascript urls');
  srv.stop();
});

test('adapter registry: every requested source is wired', () => {
  assert.deepEqual(
    ADAPTERS.map((a) => a.source).sort(),
    ['bilibiliDynamic', 'bilibiliLive', 'missevan', 'qq', 'twitch', 'twitter', 'youtube']
  );
  const mv = ADAPTERS.find((a) => a.source === 'missevan');
  assert.equal(mv.label, 'MissEvan 猫耳FM');
  assert.equal(mv.history, true, 'missevan supports 回溯');
  assert.equal(typeof mv.loadOlder, 'function');
  const labels = ADAPTERS.map((a) => a.label);
  assert.ok(labels.includes('Bilibili 直播') && labels.includes('X (Twitter)') && labels.includes('MissEvan 猫耳FM'));
});
