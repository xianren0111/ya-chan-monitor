'use strict';
/**
 * v1.6.10 - X backfill must not be blocked by the poll strategy.
 * The user's screenshot: 强制同步近 60 天, X row 抓取 29 / 新增 12 / 翻页 1 /
 * ✗ 未到窗口起点 · 「当前策略 browser 不支持向更早翻页」while 设置④ showed
 * 「✓ 已抓到 X 会话 Cookie（auth_token + ct0）」.
 *   node --test test/x-history.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const tw = require('../src/adapters/twitter');

const DAY = 864e5;
function result(id, ts) {
  return {
    legacy: { id_str: String(id), created_at: new Date(ts).toString(), full_text: `推文 ${id}`, entities: {}, favorite_count: 1, conversation_count: 0 },
    core: { user_results: { result: { rest_id: '777', legacy: { screen_name: 'yahchan88', name: 'やーちゃん' } } } },
  };
}
function page(entries, cursor) {
  const ins = [{ entries: entries.map((e) => ({ entryId: 'tweet-' + e[0], content: { itemContent: { tweet_results: { result: result(e[0], e[1]) } } } })) }];
  if (cursor) ins[0].entries.push({ entryId: 'cursor-bottom', content: { cursor: { value: cursor } } });
  return { data: { user: { result: { rest_id: '777', timeline_v2: { timeline: { instructions: ins } } } } } };
}

/** stub that fails a request once the cursor is exhausted, like the real API */
function gqlServer() {
  const hits = [];
  const http = async (u) => {
    const s = String(u);
    hits.push(s.includes('UserByScreenName') ? 'restId' : s.includes('UserTweets') ? 'tweets' : 'other');
    if (s.includes('UserByScreenName')) return { ok: true, status: 200, json: { data: { user: { result: { rest_id: '777' } } } }, text: '', headers: {} };
    // the cursor travels inside the url-encoded `variables` json, not as its own param
    const vm = s.match(/[?&]variables=([^&]*)/);
    const vars = vm ? JSON.parse(decodeURIComponent(vm[1])) : {};
    const cur = vars.cursor || '';
    if (cur === 'C2') return { ok: true, status: 200, json: page([[20, Date.now() - 40 * DAY], [21, Date.now() - 55 * DAY]], null), text: '', headers: {} };
    return { ok: true, status: 200, json: page([[10, Date.now() - 20 * DAY], [11, Date.now() - 30 * DAY]], 'C2'), text: '', headers: {} };
  };
  return { http, hits };
}

test('loadOlder pages with cookies even though the poll used the embedded browser', async () => {
  const { http, hits } = gqlServer();
  const state = { strategy: 'browser' }; // exactly what check() writes
  const ctx = {
    source: 'twitter',
    cfg: { strategy: 'auto', authCookie: 'a', ct0: 'c' },
    account: { key: 'yahchan88', username: 'yahchan88' },
    state,
    http,
    log: () => {},
    xHasAuth: true,
    win: { from: Date.now() - 60 * DAY, to: Date.now(), days: 60 },
  };
  const r = await tw.loadOlder(ctx);
  assert.ok(!r.unsupported, 'browser is a head-page strategy, not a reason to give up: ' + (r.unsupported || ''));
  assert.equal(r.mode, 'graphql');
  assert.ok(hits.includes('restId'), 'rest_id is resolved when history runs before any graphql poll');
  assert.equal(r.items.length, 2, 'first history page parsed with the modern entry shape');
  assert.equal(r.hasMore, true);
  assert.ok(r.items.every((i) => i.text.startsWith('推文')), 'tweets are real items, not an empty array');
});

test('the cursor is carried, so consecutive pages walk backwards to the floor', async () => {
  const { http } = gqlServer();
  const ctx = {
    source: 'twitter', cfg: { strategy: 'auto', authCookie: 'a', ct0: 'c' },
    account: { key: 'yahchan88', username: 'yahchan88' }, state: { strategy: 'browser' },
    http, log: () => {}, xHasAuth: true, win: { from: Date.now() - 60 * DAY, to: Date.now(), days: 60 },
  };
  const a = await tw.loadOlder(ctx);
  const ids = a.items.map((i) => i.nativeId).sort();
  assert.deepEqual(ids, ['10', '11'], 'paging cursor advanced to the next page on the second call');
  const b = await tw.loadOlder(ctx);
  assert.deepEqual(b.items.map((i) => i.nativeId).sort(), ['20', '21'], 'the bottom cursor was carried and the walk continues backwards');
  assert.equal(b.hasMore, false, 'no cursor-bottom means the timeline is exhausted');
});

test('without any credential it still says so, and names the fix', async () => {
  const ctx = {
    source: 'twitter', cfg: { strategy: 'auto' }, account: { key: 'x', username: 'x' },
    state: { strategy: 'browser' }, http: async () => ({ ok: false, status: 403, json: null, text: '', headers: {} }), log: () => {},
    win: { from: Date.now() - 60 * DAY, to: Date.now(), days: 60 },
  };
  const r = await tw.loadOlder(ctx);
  assert.equal(r.items.length, 0);
  assert.match(r.unsupported, /凭据|Bearer|Cookie/);
});

test('bearer-only accounts keep using API v2 for history', async () => {
  const hits = [];
  const http = async (u) => {
    const s = String(u);
    hits.push(s.includes('api.x.com/2/users') ? 'v2' : s.includes('UserByScreenName') ? 'restId' : 'other');
    if (s.includes('/2/users/')) return { ok: true, status: 200, json: { data: [{ id: '5', created_at: new Date(Date.now() - 33 * DAY).toISOString(), text: 'api tweet', public_metrics: {} }], meta: {} }, headers: {}, text: '' };
    return { ok: true, status: 200, json: { data: { user: { result: { rest_id: '5' } } } }, text: '', headers: {} };
  };
  const ctx = {
    source: 'twitter', cfg: { strategy: 'auto', bearer: 'B' }, account: { key: 'x', username: 'x' },
    state: { strategy: 'browser', userId: '5' }, http, log: () => {}, xHasAuth: false,
    win: { from: Date.now() - 60 * DAY, to: Date.now(), days: 60 },
  };
  const r = await tw.loadOlder(ctx);
  assert.equal(r.mode, 'api');
  assert.equal(r.items.length, 1);
  assert.ok(hits.includes('v2'));
});
