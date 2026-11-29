'use strict';
/** History-window maths, per-source backfill, and manager pull semantics. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const H = require('../src/core/history');
const { Manager } = require('../src/core/manager');
const { normalize, DEFAULTS } = require('../src/core/config');
const dyn = require('../src/adapters/bilibiliDynamic');
const live = require('../src/adapters/bilibiliLive');
const yt = require('../src/adapters/youtube');
const tw = require('../src/adapters/twitter');
const qq = require('../src/adapters/qqChannel');

const DAY = 86400000;

test('logs preserve upstream details as ASCII escapes in console, buffer and events', (t) => {
  const output = [];
  t.mock.method(console, 'error', (...args) => output.push(args));
  const events = [];
  const manager = Object.create(Manager.prototype);
  manager.logBuffer = [];
  manager.onEvent = (kind, line) => events.push({ kind, line });
  const original = 'Upstream error: 登录失败 🛑';
  manager.log(original, 'error');
  const line = manager.logBuffer[0];
  assert.equal(line.level, 'error');
  assert.ok(/^[\x00-\x7f]*$/.test(line.msg), 'logs must not depend on a Unicode console code page');
  assert.equal(JSON.parse('"' + line.msg + '"'), original, 'upstream diagnostic details are retained without loss');
  assert.deepEqual(output[0], ['[monitor]', line.msg]);
  assert.equal(events[0].kind, 'log');
  assert.equal(events[0].line, line);
});

test('history: window maths chunks by the configured day count', () => {
  const now = Date.parse('2026-11-27T12:00:00Z');
  const a = H.initialWindow(7, now);
  assert.equal(a.from, now - 7 * DAY);
  assert.equal(a.days, 7);
  const b = H.nextWindow(a.from, 7, now);
  assert.equal(b.to, a.from, 'next chunk starts where the last ended');
  assert.equal(b.from, a.from - 7 * DAY);
  assert.equal(H.nextWindow(0, 7, now).first, true, 'no coverage yet -> first pull anchored at now');
  assert.equal(H.clampDays(9999), 365);
  assert.equal(H.clampDays(0), 7);
  assert.equal(H.clampDays('30'), 30);
  assert.equal(H.nextWindow(1, 9999, now).days, 365, 'chunk inherits the clamp');
  assert.ok(H.inWindow(now - DAY, a) && !H.inWindow(now - 300 * DAY, a));
});

test('history: relative-date labels from JP/CN/EN feeds become timestamps', () => {
  const now = Date.parse('2026-11-27T12:00:00Z');
  assert.equal(H.parseRelative('1 か月前', now), now - 30 * DAY);
  assert.equal(H.parseRelative('2 年前', now), now - 730 * DAY);
  assert.equal(H.parseRelative('3天前', now), now - 3 * DAY);
  assert.equal(H.parseRelative('5 周前', now), now - 35 * DAY);
  assert.equal(H.parseRelative('12 hours ago', now), now - 12 * 3600000);
  assert.equal(H.parseRelative('刚刚', now), now);
  assert.equal(H.parseRelative('2026-11-01T00:00:00Z', now), Date.parse('2026-11-01T00:00:00Z'), 'absolute wins');
  assert.equal(H.parseRelative('', now), 0);
  assert.equal(H.parseRelative('streamed live', now), 0);
});

test('config: backfill days default, clamp, and chunk inheritance', () => {
  assert.equal(normalize({}).general.backfillDays, 7);
  const c = normalize({ general: { backfillDays: 21 } });
  assert.equal(c.general.backfillDays, 21);
  assert.equal(c.general.historyChunkDays, 21, 'chunk follows backfill unless set');
  const d = normalize({ general: { backfillDays: 21, historyChunkDays: 5 } });
  assert.equal(d.general.historyChunkDays, 5);
});

test('adapters: capability flags match what the APIs can actually do', () => {
  assert.equal(dyn.history, true);
  assert.equal(typeof dyn.loadOlder, 'function');
  assert.equal(yt.history, true);
  assert.equal(tw.history, true);
  assert.equal(qq.history, true, 'REST mode can page, push modes report unsupported at call time');
  assert.equal(live.history, false, 'no public live-history endpoint');
  assert.match(live.historyHow, /Bilibili 动态|B站动态/);
  assert.match(tw.historyHow, /cursor/);
});

test('manager: pull #1 covers the window, pull #2 covers an equal step older', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-'));
  const evts = [];
  const m = new Manager({ dir, browser: { available: false }, onEvent: (k, p) => evts.push([k, p]) });
  const now = Date.now();
  const mkItems = (offsetDays, n) =>
    Array.from({ length: n }, (_, i) =>
      m.adapter('bilibiliDynamic') && // (keep reference simple)
      Object.assign(
        require('../src/core/item').makeItem({
          source: 'bilibiliDynamic',
          accountId: '1377545740',
          accountLabel: 'やーちゃん · B站动态',
          talent: 'yahchan',
          nativeId: String(900000000 + offsetDays * 100 + i),
          kind: 'post',
          text: 'd' + offsetDays + '-' + i,
          ts: now - offsetDays * DAY - i * 3600000,
        })
      )
    );
  // replace the adapter's loader with a deterministic page walker
  const ad = m.adapter('bilibiliDynamic');
  const real = ad.loadOlder;
  let calls = [];
  ad.loadOlder = (ctx) => {
    calls.push(ctx.win);
    const span = Math.round((ctx.win.to - ctx.win.from) / DAY);
    // age the items relative to *this* window, like a real cursor walk would
    const back = Math.round((Date.now() - ctx.win.to) / DAY);
    const days = Array.from({ length: span }, (_, i) => back + i + 1);
    return Promise.resolve({ items: days.flatMap((d) => mkItems(d, 2)), hasMore: true, mode: 'test' });
  };

  const r1 = await m.loadOlder('bilibiliDynamic');
  assert.equal(r1.ok, true);
  assert.equal(calls.length, 2, 'one call per talent row');
  assert.equal(r1.results[0].addedNow, 14, 'two items per day over a 7-day window');
  const cov1 = m.stateFor('bilibiliDynamic', '1377545740').coveredFromTs;
  assert.ok(Math.abs((now - 7 * DAY) - cov1) < 5 * 3600000, 'coverage reached ~7 days back');

  const r2 = await m.loadOlder('bilibiliDynamic');
  const w2 = calls[calls.length - 2];
  assert.ok(w2.to <= cov1 + DAY, 'second pull starts at or before the oldest item we hold');
  assert.ok(w2.from < w2.to);
  assert.equal(r2.results[0].hasMore, true);
  const cov2 = m.stateFor('bilibiliDynamic', '1377545740').coveredFromTs;
  assert.ok(cov2 < cov1, 'coverage moved strictly further back');

  // dedupe: a third pull replaying the same pages adds nothing
  ad.loadOlder = (ctx) => Promise.resolve({ items: mkItems(3, 2).concat(mkItems(5, 2)), hasMore: false });
  const r3 = await m.loadOlder('bilibiliDynamic');
  assert.equal(r3.results[0].addedNow, 0, 'already-known items are not re-added');
  assert.equal(r3.results[0].hasMore, false);
  ad.loadOlder = real;

  // history must never notify
  const notified = evts.filter(([k]) => k === 'item:new');
  assert.equal(notified.length, 0, 'backfill is silent');
  const silent = evts.filter(([k, p]) => k === 'items' && p.silent);
  assert.ok(silent.length >= 1, 'silent insert event emitted for the UI');
});

test('manager: unsupported and failing sources are reported, not thrown', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  const noHistory = await m.loadOlder('bilibiliLive');
  assert.equal(noHistory.ok, false);
  assert.equal(noHistory.unsupported, true);
  assert.match(noHistory.error, /Bilibili 动态|B站动态/);

  const push = await m.loadOlder('qq');
  assert.equal(push.ok, false);
  assert.match(push.results[0].error, /实时|历史/, 'bridge mode explains why it cannot page back');

  m.adapter('bilibiliDynamic').loadOlder = async () => {
    throw new Error('HTTP 412');
  };
  const boom = await m.loadOlder('bilibiliDynamic');
  assert.equal(boom.ok, false);
  assert.match(boom.results[0].error, /412/);
  const st = m.statuses.bilibiliDynamic;
  assert.match(st.history['1377545740'].error, /412/, 'failed pull is visible in diagnostics');
});

test('manager: coverage payload drives the UI badges', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  m.stateFor('youtube', 'UC5k').coveredFromTs = Date.now() - 30 * DAY;
  const cov = m.historyCoverage('youtube');
  assert.equal(cov.supported, true);
  assert.ok(cov.how.length > 4);
  const payload = m.historyPayload();
  assert.equal(payload.bilibiliLive.supported, false);
  assert.equal(typeof payload.youtube.oldest, 'number');
  assert.ok(payload.twitter.accounts.length >= 2, 'per talent rows');
});

test('feed order: newest stays on top even when older items arrive later (user complaint)', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Manager } = require('../src/core/manager');
  const { makeItem } = require('../src/core/item');
  const m = new Manager({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'yw-')), browser: { available: false }, onEvent: () => {} });
  const DAY = 86400000;
  const mk = (id, daysAgo) =>
    makeItem({ source: 'youtube', accountId: 'UCx', accountLabel: 'y', nativeId: id, kind: 'video', text: 'v' + id, ts: Date.now() - daysAgo * DAY });
  m.accept([mk('new', 0), mk('mid', 2)], 'youtube', true);
  assert.deepEqual(m.items.map((i) => i.nativeId), ['new', 'mid'], 'first insert newest-first');
  // a 「载入更早」 pull arrives AFTER the fresh ones — it must not jump to the top
  m.accept([mk('old', 400)], 'youtube', true);
  assert.deepEqual(m.items.map((i) => i.nativeId), ['new', 'mid', 'old'], 'backfilled 400-day-old item sorts to the bottom');
  // a batch delivered oldest-first still has to end up sorted newest-first
  m.accept([mk('ancient', 1500), mk('fresh2', 0.001)], 'youtube', true);
  const ids = m.items.map((i) => i.nativeId);
  assert.ok(ids.indexOf('fresh2') < ids.indexOf('mid'), 'near-now item above the 2-day item');
  assert.ok(ids.indexOf('mid') < ids.indexOf('old'), '2-day above 400-day');
  assert.ok(ids.indexOf('old') < ids.indexOf('ancient'), '400-day above 1500-day');
  assert.ok(m.feed({}).every((x, i, arr) => i === 0 || Number(arr[i - 1].ts) >= Number(x.ts)), 'feed() is non-increasing by ts');
});

test('window: normal polls never store items older than backfillDays', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Manager } = require('../src/core/manager');
  const m = new Manager({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'yw-')), browser: { available: false }, onEvent: () => {} });
  m.settings.general.backfillDays = 7;
  const DAY = 86400000;
  const yt = m.adapter('youtube');
  const real = yt.check;
  yt.check = async () => ({
    ok: true,
    live: false,
    detail: 'stub',
    items: [1, 3, 30, 1460].map((d) =>
      require('../src/core/item').makeItem({ source: 'youtube', accountId: 'UCx', accountLabel: 'y', nativeId: 'd' + d, kind: 'video', text: d + ' days ago', ts: Date.now() - d * DAY })
    ),
  });
  await m.check('youtube');
  yt.check = real;
  const stored = m.items.map((i) => i.nativeId).sort();
  assert.deepEqual(stored, ['d1', 'd3'], 'only items inside the 7-day window are kept');
  const st = m.statuses.youtube;
  assert.equal(st.accounts[0].droppedOlder, 2, 'the drop is reported, not silent');
  assert.ok(m.logBuffer.some((l) => l.msg.includes('Skipped 2 newly fetched items') && l.msg.includes('saved records unchanged') && l.msg.includes('"Load older"')), 'distinguishes polling filters from archive deletion');
});

test('window: an explicit backfill pull may store items older than the window', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Manager } = require('../src/core/manager');
  const m = new Manager({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'yw-')), browser: { available: false }, onEvent: () => {} });
  m.settings.general.backfillDays = 7;
  const DAY = 86400000;
  const yt = m.adapter('youtube');
  yt.history = true;
  yt.loadOlder = (ctx) =>
    Promise.resolve({
      hasMore: true,
      // two items inside the offered chunk, one far older than the chunk
      items: [
        require('../src/core/item').makeItem({ source: 'youtube', accountId: 'UCx', accountLabel: 'y', nativeId: 'hin1', kind: 'video', text: 'in', ts: ctx.win.to - 1 * DAY, extra: { via: 'history' } }),
        require('../src/core/item').makeItem({ source: 'youtube', accountId: 'UCx', accountLabel: 'y', nativeId: 'hin2', kind: 'video', text: 'in', ts: ctx.win.from + 2 * DAY, extra: { via: 'history' } }),
        require('../src/core/item').makeItem({ source: 'youtube', accountId: 'UCx', accountLabel: 'y', nativeId: 'hout', kind: 'video', text: 'out', ts: ctx.win.from - 400 * DAY, extra: { via: 'history', tsApprox: true } }),
      ],
    });
  // pretend the first 7 days are already covered, so this pull fetches days 7→37
  m.stateFor('youtube', 'UCx').coveredFromTs = Date.now() - 7 * DAY;
  m.settings.general.backfillDays = 7;
  const res = await m.loadOlder('youtube');
  const ids = m.items.map((i) => i.nativeId);
  assert.ok(ids.includes('hin1') && ids.includes('hin2'), 'items inside the offered chunk are stored');
  assert.ok(!ids.includes('hout'), 'an item far past the chunk edge waits for the next pull');
  assert.equal(res.results[0].hasMore, true);
  assert.equal(m.items[0].nativeId === 'h10', false, 'existing newer items stay above backfilled ones');
});

test('feed(): every filtered view is newest-first, including per-source tabs', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Manager } = require('../src/core/manager');
  const { makeItem } = require('../src/core/item');
  const m = new Manager({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'yw-')), browser: { available: false }, onEvent: () => {} });
  const DAY = 86400000;
  const mk = (src, id, daysAgo) => makeItem({ source: src, accountId: 'a', accountLabel: src, nativeId: id, kind: 'post', text: id, ts: Date.now() - daysAgo * DAY });
  // deliberately out of order, mixed sources, plus a backfilled old item arriving last
  m.accept([mk('youtube', 'y1', 1), mk('twitter', 't1', 3), mk('youtube', 'y2', 6)], 'youtube', true);
  m.accept([mk('qq', 'q1', 0.2)], 'qq', true);
  m.accept([mk('youtube', 'y_old', 900)], 'youtube', true);
  const desc = (arr) => arr.every((x, i, a) => i === 0 || Number(a[i - 1].ts) >= Number(x.ts));
  assert.ok(desc(m.feed({})), 'all tab');
  assert.ok(desc(m.feed({ source: 'youtube' })), 'youtube tab');
  assert.ok(desc(m.feed({ source: 'twitter' })), 'twitter tab');
  assert.ok(desc(m.feed({ source: 'qq' })), 'qq tab');
  assert.deepEqual(m.feed({ source: 'youtube' }).map((i) => i.nativeId), ['y1', 'y2', 'y_old'], 'backfilled item sits at the bottom');
  assert.deepEqual(m.feed({}).map((i) => i.nativeId)[0], 'q1', 'newest overall on top');
  assert.ok(desc(m.feed({ query: 'y' })), 'search results too');
});
