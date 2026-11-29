'use strict';
/**
 * v1.6.7 regressions for the two things the user actually saw:
 *  - one person's post archived under every YouTube account (a shared channel cache);
 *  - X reporting "抓到 0 条" while the logged-in embedded browser clearly shows posts.
 *   node --test test/media-ownership.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const yt = require('../src/adapters/youtube');
const tw = require('../src/adapters/twitter');
const { Manager } = require('../src/core/manager');
const fs = require('fs');
const os = require('os');
const path = require('path');

const YA = 'UC5k7bnDqybM_etGKfVMXWvQ';
const OTHER = 'UCvII3ZLa6g6wH4Y757TOVeQ';
const freshTs = () => Date.now() - 2 * 3600e3;

test('youtube: a cached channel id from another account never overrides this account', () => {
  const t = yt.internal.acctTarget({ account: { key: OTHER, handle: '@other', channelId: OTHER }, state: { channelId: YA }, cfg: {} });
  assert.equal(t.channelId, OTHER);
  assert.equal(t.staleCache, true, 'the mismatch is reported so check() can discard it');
});

test('youtube: an account with only a handle resolves its own channel instead of reusing a cached one', async () => {
  const reqs = [];
  const http = async (u) => {
    reqs.push(String(u));
    if (String(u).includes('/@')) return { ok: true, status: 200, json: null, text: '{"externalId":"UCbbbbbbbbbbbbbbbbbbbbbb"}', headers: {} };
    return { ok: true, status: 200, json: null, text: FEED('bbbbbbbbbbbb'), headers: {} };
  };
  const state = { channelId: YA, strategy: 'rss' };
  const r = await yt.check({ source: 'youtube', cfg: { includePosts: false }, account: { key: '@other', handle: '@other' }, state, http, log: () => {}, browser: { available: false } });
  assert.equal(state.channelId, 'UCbbbbbbbbbbbbbbbbbbbbbb', 'cache is rewritten to the resolved channel');
  assert.ok(!reqs.some((u) => u.includes(YA)), 'the other person channel is never fetched again');
  assert.equal(r.items.length, 1);
});

const FEED = (v) => `<feed><entry><id>yt:video:${v}</id><yt:videoId>${v}</yt:videoId><published>2026-11-29T01:00:00+00:00</published><title>视频 ${v}</title><link href="https://www.youtube.com/watch?v=${v}"/></entry></feed>`;

test('manager: the same video stored under several accounts is reduced to its real owner', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ywn-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  m.settings.talents = [
    { key: 'a', enabled: true, name: 'A', youtubeChannelId: OTHER },
    { key: 'b', enabled: true, name: 'B', youtubeChannelId: YA },
  ];
  const vid = 'AAAAAAAAAAA';
  const mk = (ch, talent) => ({
    id: `youtube:${ch}:${vid}`, source: 'youtube', accountId: ch, accountLabel: talent, talent,
    nativeId: vid, kind: 'video', title: '同一个视频', text: '', url: `https://youtu.be/${vid}`,
    ts: freshTs(), images: [], metrics: {}, extra: {}, read: false,
  });
  // the mis-labelled copy comes first, so an index-based "keep oldest" would pick wrong
  m.items = [mk(OTHER, 'a'), mk(YA, 'b')];
  m.state.seen = {};
  m.items.forEach((i) => { m.state.seen[i.id] = 1; });
  const r = m.dedupeCrossChannel();
  assert.equal(r.removed, 1);
  assert.equal(m.items.length, 1);
  assert.equal(m.items[0].accountId, OTHER, 'the copy that belongs to the channel which owns it survives');
  assert.equal(m.state.seen[`youtube:${YA}:${vid}`], undefined, 'the dropped row is forgotten so it cannot linger');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('manager: identical QQ messages are not collapsed (per-account capture is legitimate)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ywn-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  m.items = [
    { id: 'qq:x:1', source: 'qq', accountId: 'x', talent: 'a', nativeId: 'm1', kind: 'post', title: '', text: '同一条', ts: 1, images: [], metrics: {}, extra: {}, read: false },
    { id: 'qq:y:1', source: 'qq', accountId: 'y', talent: 'b', nativeId: 'm1', kind: 'post', title: '', text: '同一条', ts: 1, images: [], metrics: {}, extra: {}, read: false },
  ];
  assert.equal(m.dedupeCrossChannel().removed, 0);
  assert.equal(m.items.length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------ X / Twitter ------------------------------ */

function staleGql(id, ts) {
  const result = {
    legacy: { id_str: id, created_at: new Date(ts).toString(), full_text: '旧推文 ' + id, entities: {}, favorite_count: 1, conversation_count: 1 },
    core: { user_results: { result: { rest_id: '7', legacy: { screen_name: 'yahchan88', name: 'やーちゃん' } } } },
  };
  const entries = [
    { entryId: 'tweet-' + id, content: { itemContent: { tweet_results: { result } } } },
    { entryId: 'cursor-bottom', content: { cursor: { value: 'CB' } } },
  ];
  return { data: { user: { result: { timeline_v2: { timeline: { instructions: [{ entries }] } } } } } };
}

const twHttp = (ts) => async (u) => {
  const s = String(u);
  if (s.includes('UserByScreenName')) return { ok: true, status: 200, json: { data: { user: { result: { rest_id: '777888' } } } }, text: '', headers: {} };
  if (s.includes('UserTweets')) return { ok: true, status: 200, json: staleGql('900', ts), text: '', headers: {} };
  return { ok: false, status: 403, json: null, text: '', headers: {} };
};

test('X: the logged-in browser runs first and its posts win over a stale API answer', async () => {
  const seen = [];
  const ctx = {
    source: 'twitter', cfg: { strategy: 'auto', authCookie: 'a', ct0: 'c' },
    account: { key: 'yahchan88', username: 'yahchan88', label: 'やーちゃん' },
    state: {}, days: 30, xHasAuth: true, log: () => {},
    http: twHttp(Date.now() - 90 * 864e5),
    browser: {
      available: true,
      read: async (url, o) => {
        seen.push(url);
        assert.ok(o.waitSelector.includes('article[data-testid="tweet"]'), 'waits for real tweet nodes or a terminal login/loading error');
        return { out: [{ id: '777', url: 'https://x.com/yahchan88/status/777', text: '今天的新推文', when: new Date(freshTs()).toISOString(), user: 'やーちゃん', images: [], likes: '12', rt: '', replies: '' }], needLogin: false };
      },
    },
  };
  const r = await tw.check(ctx);
  assert.deepEqual(seen, ['https://x.com/yahchan88'], 'browser is attempted before any HTTP strategy');
  assert.equal(r.strategy, 'browser');
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].text, '今天的新推文', 'the stale tweet set is not returned instead');
});

test('X: when every strategy only knows months-old posts, the result is labelled instead of silent', async () => {
  const ctx = {
    source: 'twitter', cfg: { strategy: 'auto', authCookie: 'a', ct0: 'c' },
    account: { key: 'yahchan88', username: 'yahchan88' }, state: {}, days: 30,
    http: async () => ({ ok: false, status: 403, json: null, text: '', headers: {} }), log: () => {}, xHasAuth: true,
    browser: { available: true, read: async () => ({ out: [], needLogin: false }) },
  };
  const e = await tw.check(ctx);
  assert.ok(/browser:empty/.test((e.tried || []).join('|')), 'the empty browser read is visible in the trail');
});
