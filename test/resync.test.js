'use strict';
/**
 * Forced resync: re-pull the last N days for every platform so a lost or damaged
 * local archive can be rebuilt from the sources themselves.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Manager } = require('../src/core/manager');

const DAY = 864e5;

test('daily cleanup uses whole local days for every platform and persists once per day', (t) => {
  const m = cleanupHarness(t);
  let now = new Date('2026-11-29T13:29:00').getTime();
  t.mock.method(Date, 'now', () => now);
  const boundary = new Date('2026-11-23T00:00:00').getTime();
  const sources = ['qq', 'bilibiliDynamic', 'bilibiliLive', 'youtube', 'twitter', 'missevan'];
  m.items = [
    ...sources.map((source) => mk(source, 'a', 'old', boundary - 1)),
    ...sources.map((source, index) => mk(source, 'a', 'boundary-day', boundary + index * 3600000)),
    { ...mk('qq', 'a', 'starred', boundary - DAY), star: true },
    mk('youtube', 'a', 'unknown', 0),
    mk('twitter', 'a', 'flagged-unknown', boundary - DAY, { timeUnknown: true }),
    mk('missevan', 'a', 'today', now),
  ];
  m.state.seen = Object.fromEntries(m.items.map((item) => [item.id, now]));
  const seen = JSON.stringify(m.state.seen);
  m.stateFor('qq', 'a').lastMsgId = 'keep-cursor';
  m.store.touch('items', m.items);
  const result = m.housekeepDaily();
  assert.equal(result.removed, 6);
  assert.equal(result.keptStarred, 1);
  assert.equal(result.keptUnknown, 2);
  assert.equal(m.items.filter((item) => item.nativeId === 'boundary-day').length, 6, 'the entire cutoff day is retained');
  assert.equal(JSON.stringify(m.state.seen), seen);
  assert.equal(m.stateFor('qq', 'a').lastMsgId, 'keep-cursor');
  m.store.flushNow();
  assert.deepEqual(m.store.loadItems(), m.items, 'queued writes cannot resurrect deleted items');
  assert.equal(m.store.loadState().dailyCleanup.day, '2026-11-29');
  const restarted = new Manager({ dir: m.store.dir });
  assert.equal(restarted.housekeepDaily().skipped, 'already-cleaned', 'restarts do not clean twice');
  m.items.push(mk('qq', 'a', 'late-old-history', boundary - DAY));
  now = new Date('2026-11-29T23:59:59.999').getTime();
  assert.equal(m.housekeepDaily().skipped, 'already-cleaned');
  assert.ok(m.items.some((item) => item.nativeId === 'late-old-history'));
  now = new Date('2026-11-30T00:00:00').getTime();
  assert.equal(m.housekeepDaily().removed, 7, 'only the next calendar day expires the previous cutoff day');
  assert.equal(m.items.length, 4, 'starred, unknown and recent items survive');
});

test('daily cleanup waits for idle and uses saved sync days only on the next day', (t) => {
  const m = cleanupHarness(t);
  let now = new Date('2026-11-29T13:29:00').getTime();
  t.mock.method(Date, 'now', () => now);
  m.items = [mk('qq', 'a', 'old', new Date('2026-11-25T00:00:00').getTime())];
  m.active.set('youtube', Promise.resolve());
  assert.equal(m.housekeepDaily().skipped, 'busy');
  assert.equal(m.state.dailyCleanup, undefined);
  m.active.clear();
  m.resyncJobs.add('bilibiliDynamic');
  assert.equal(m.housekeepDaily().skipped, 'busy');
  m.resyncJobs.clear();
  assert.equal(m.housekeepDaily().removed, 0);
  m.settings.general.backfillDays = 1;
  assert.equal(m.housekeepDaily().skipped, 'already-cleaned', 'changing settings does not delete within the day');
  now = new Date('2026-11-30T01:00:00').getTime();
  assert.equal(m.housekeepDaily().removed, 1);
  assert.equal(m.state.dailyCleanup.days, 1);
});

test('daily cleanup keeps the whole cutoff day across daylight-saving changes', (t) => {
  const m = cleanupHarness(t);
  const now = new Date('2026-11-02T13:29:00').getTime();
  const boundary = new Date('2026-11-01T00:00:00').getTime();
  t.mock.method(Date, 'now', () => now);
  if (process.env.TZ === 'America/New_York') {
    assert.equal(new Date('2026-11-02T00:00:00').getTime() - boundary, 25 * 3600000);
  }
  m.settings.general.backfillDays = 2;
  m.items = [mk('qq', 'a', 'before', boundary - 1), mk('qq', 'a', 'midnight', boundary)];
  assert.equal(m.housekeepDaily().removed, 1);
  assert.equal(m.items[0].nativeId, 'midnight', 'a 25-hour calendar day must not lose its first hour');
});

test('daily retention prevents count limits and ordinary writes from deleting items within the day', (t) => {
  const m = cleanupHarness(t);
  m.settings.general.maxItems = 2;
  m.accept(Array.from({ length: 5 }, (_, i) => mk('qq', 'a', String(i), Date.now())), 'qq', false);
  assert.equal(m.items.length, 5);
  m.markRead([]);
  m.store.flushNow();
  assert.equal(m.store.loadItems().length, 5, 'normal persistence does not silently truncate the archive');
  m.settings.general.autoCleanup = false;
  m.accept([mk('qq', 'a', 'sixth', Date.now())], 'qq', true);
  assert.equal(m.items.length, 2, 'legacy count limits remain available when daily cleanup is disabled');
  assert.equal(m.housekeepDaily().skipped, 'disabled');
});

test('daily cleanup restores items after checkpoint failure and retries without claiming success', (t) => {
  const m = cleanupHarness(t);
  m.items = [mk('qq', 'a', 'old', Date.now() - 30 * DAY), mk('twitter', 'a', 'recent', Date.now())];
  const original = m.items;
  m.store.replaceItems(original);
  const save = m.store.replaceState.bind(m.store);
  let fail = true;
  t.mock.method(m.store, 'replaceState', (state) => {
    if (fail) throw new Error('fixture checkpoint failure');
    save(state);
  });
  assert.match(m.runDailyCleanup().error, /checkpoint failure/);
  assert.equal(m.items, original);
  assert.deepEqual(m.store.loadItems(), original);
  assert.equal(m.state.dailyCleanup, undefined);
  fail = false;
  assert.equal(m.housekeepDaily().removed, 1);
  assert.ok(m.store.loadState().dailyCleanup.day);
});

test('daily cleanup runs at startup, catches a missed midnight and stops its timer', (t) => {
  const m = cleanupHarness(t);
  let now = new Date('2026-11-29T13:29:00').getTime();
  t.mock.method(Date, 'now', () => now);
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.mock.method(m, 'enabledSources', () => []);
  t.mock.method(m, 'reschedule', () => {});
  m.settings.general.backfillDays = 1;
  m.items = [mk('qq', 'a', 'yesterday', new Date('2026-11-28T23:59:00').getTime())];
  try {
    m.start();
    assert.equal(m.items.length, 0, 'startup catches up before polling starts');
    m.items.push(mk('qq', 'a', 'today', now));
    t.mock.timers.tick(60000);
    assert.equal(m.items.length, 1);
    now = new Date('2026-11-30T09:00:00').getTime();
    t.mock.timers.tick(60000);
    assert.equal(m.items.length, 0, 'wake-up after midnight catches up once');
    m.items.push(mk('qq', 'a', 'next-day', now));
    m.stop();
    now = new Date('2026-12-01T09:00:00').getTime();
    t.mock.timers.tick(60000);
    assert.equal(m.items.length, 1, 'stop cancels automatic cleanup');
  } finally {
    m.stop();
  }
});

test('YouTube preview correction preserves read/star and alerts only on the actual start', (t) => {
  const m = cleanupHarness(t);
  const now = Date.now();
  const video = { ...mk('youtube', 'channel', 'stream', now), kind: 'video', title: 'A stream' };
  m.accept([video], 'youtube', true);
  m.items[0].star = true;
  const upcoming = { ...video, kind: 'live_upcoming', live: false, extra: {
    broadcastStatus: 'upcoming', scheduledStartTs: now + 3600000,
  } };
  assert.equal(m.accept([upcoming], 'youtube', false).length, 0);
  assert.equal(m.items.length, 1);
  assert.equal(m.items[0].kind, 'live_upcoming');
  assert.equal(m.items[0].read, true);
  assert.equal(m.items[0].star, true);
  upcoming.extra.scheduledStartTs += 3600000;
  assert.equal(m.accept([upcoming], 'youtube', false).length, 0, 'a schedule change must not resend the preview');
  assert.equal(m.items[0].extra.scheduledStartTs, upcoming.extra.scheduledStartTs);
  assert.equal(m.items[0].read, true);
  assert.equal(m.items[0].star, true);
  m.mergeItem(video, 'youtube');
  assert.equal(m.items[0].kind, 'live_upcoming', 'unverified history cannot overwrite a confirmed preview');
  const live = { ...video, kind: 'live_start', live: true, extra: { broadcastStatus: 'live', startTs: now } };
  assert.equal(m.accept([live], 'youtube', false).length, 1);
  assert.equal(m.items.length, 1);
  assert.equal(m.items[0].kind, 'live_start');
  assert.equal(m.items[0].star, true);
  assert.equal(m.items[0].read, false);
  assert.equal(m.accept([live], 'youtube', false).length, 0);
  m.store.touch('items', m.items);
  m.store.flushNow();
  assert.equal(m.store.loadItems()[0].kind, 'live_start');
});

function cleanupHarness(t) {
  const m = harness();
  t.after(() => {
    m.store.flushNow();
    fs.rmSync(m.store.dir, { recursive: true, force: true });
  });
  return m;
}

test('Bilibili alerts Kanoa once on initial late discovery and persists the session across restarts', async (t) => {
  const m = cleanupHarness(t);
  const now = Date.now();
  const start = now - 3 * 3600000;
  const liveTime = new Date(start + 480 * 60000).toISOString().slice(0, 19).replace('T', ' ');
  const info = { live_status: 1, title: '抓抓伊雷龙！', live_time: liveTime };
  const http = async () => ({ status: 200, json: { code: 0, data: info } });
  m.http = http;
  m.settings.bilibiliLive = { enabled: true, intervalMs: 0, accounts: [{ key: '22529843', talent: 'kanoa', label: '卡诺娅Kanoa' }] };
  const events = [];
  m.onEvent = (kind, item) => { if (kind === 'item:new') events.push(item); };
  await m.check('bilibiliLive', { initial: true });
  assert.equal(events.length, 1, 'an active stream is not silent startup history');
  assert.equal(events[0].kind, 'live_start');
  assert.equal(events[0].talent, 'kanoa');
  assert.equal(events[0].accountId, '22529843');
  assert.ok(events[0].ts < m.bootAt - 30 * 60000, 'the stream really started more than 30 minutes ago');
  assert.equal(require('../src/core/notifyRules').decide(events[0], m.settings).send, true);
  await m.check('bilibiliLive');
  await m.resync('bilibiliLive');
  assert.equal(events.length, 1);
  m.store.flushNow();
  const restarted = new Manager({ dir: m.store.dir, http, onEvent: (kind, item) => { if (kind === 'item:new') events.push(item); } });
  restarted.settings.bilibiliLive = m.settings.bilibiliLive;
  await restarted.check('bilibiliLive', { initial: true });
  restarted.stop();
  assert.equal(events.length, 1, 'persisted reminder state survives a fresh manager');
});

test('Bilibili forced sync catches up an already-known active session without notifying old posts', async (t) => {
  const m = cleanupHarness(t);
  const liveTime = new Date(Date.now() - 2 * 3600000 + 480 * 60000).toISOString().slice(0, 19).replace('T', ' ');
  m.http = async () => ({ status: 200, json: { code: 0, data: { live_status: 1, title: 'Kanoa', live_time: liveTime } } });
  m.settings.bilibiliLive = { enabled: true, intervalMs: 0, accounts: [{ key: '22529843' }] };
  const state = m.stateFor('bilibiliLive', '22529843');
  state.live = true;
  state.liveStartSig = `Kanoa|${liveTime}`;
  state.liveStartTs = require('../src/core/timefmt').cnTime(liveTime);
  state.snapshot = { liveTime };
  m.state.seen = { 'bilibiliLive:22529843:start:x': Date.now() };
  const events = [];
  m.onEvent = (kind, item) => { if (kind === 'item:new') events.push(item); };
  const report = await m.resync('bilibiliLive');
  assert.equal(report.fetched, 1, 'current stream is available even with no adapter transition');
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'live_start');
  await m.resync('bilibiliLive');
  await m.check('bilibiliLive');
  assert.equal(events.length, 1);
});

test('Bilibili repeated starts and missed offline polls produce separate session alerts', async (t) => {
  const m = cleanupHarness(t);
  let now = new Date('2026-11-29T15:39:00+08:00').getTime();
  t.mock.method(Date, 'now', () => now);
  const info = { live_status: 1, title: 'Same title', live_time: '2026-11-29 13:00:00' };
  m.http = async () => ({ status: 200, json: { code: 0, data: { ...info } } });
  m.settings.bilibiliLive = { enabled: true, intervalMs: 0, accounts: [{ key: '22529843' }] };
  const events = [];
  m.onEvent = (kind, item) => { if (kind === 'item:new' && item.kind === 'live_start') events.push(item); };
  await m.check('bilibiliLive');
  info.live_status = 0;
  await m.check('bilibiliLive');
  now += 3600000;
  info.live_status = 1;
  info.live_time = '2026-11-29 16:00:00';
  await m.check('bilibiliLive');
  now += 3600000;
  info.live_time = '2026-11-29 17:00:00';
  await m.check('bilibiliLive');
  await m.check('bilibiliLive');
  assert.equal(events.length, 3, 'all three actual sessions alert, including the missed offline transition');
  assert.equal(new Set(events.map((item) => item.id)).size, 3);
  const state = m.stateFor('bilibiliLive', '22529843');
  assert.equal(state.liveStartTs, require('../src/core/timefmt').cnTime(info.live_time));
});

test('Bilibili observed sessions stay deduplicated when the platform start time arrives later', async (t) => {
  const m = cleanupHarness(t);
  const info = { live_status: 1, title: 'Kanoa', live_time: '0' };
  m.http = async () => ({ status: 200, json: { code: 0, data: { ...info } } });
  m.settings.bilibiliLive = { enabled: true, intervalMs: 0, accounts: [{ key: '22529843' }] };
  const events = [];
  m.onEvent = (kind, item) => { if (kind === 'item:new' && item.kind === 'live_start') events.push(item); };
  await m.check('bilibiliLive');
  await m.check('bilibiliLive');
  assert.equal(events[0].extra.startSource, 'observed');
  info.live_time = new Date(Date.now() - 2 * 3600000 + 480 * 60000).toISOString().slice(0, 19).replace('T', ' ');
  await m.check('bilibiliLive');
  await m.check('bilibiliLive');
  assert.equal(events.length, 1, 'metadata enrichment is not a second session');
  assert.equal(m.stateFor('bilibiliLive', '22529843').liveStartTs, require('../src/core/timefmt').cnTime(info.live_time));
});

test('Bilibili shares three task slots, reserves live capacity and prioritizes queued live work', async (t) => {
  const m = cleanupHarness(t);
  const started = [];
  const releases = new Map();
  let releaseAll;
  const all = new Promise((resolve) => { releaseAll = resolve; });
  let active = 0;
  let dynamic = 0;
  let peak = 0;
  let dynamicPeak = 0;
  const task = (source, id) => m.runPlatformTask(source, async () => {
    started.push(id);
    peak = Math.max(peak, ++active);
    if (source === 'bilibiliDynamic') dynamicPeak = Math.max(dynamicPeak, ++dynamic);
    const individual = new Promise((resolve) => releases.set(id, resolve));
    await Promise.race([all, individual]);
    active--;
    if (source === 'bilibiliDynamic') dynamic--;
  });
  const jobs = [
    task('bilibiliDynamic', 'd1'), task('bilibiliDynamic', 'd2'), task('bilibiliDynamic', 'd3'),
    task('bilibiliLive', 'l1'), task('bilibiliLive', 'l2'),
  ];
  try {
    assert.deepEqual(started, ['d1', 'd2', 'l1'], 'a live check starts while dynamic work is queued');
    assert.equal(await m.runPlatformTask('youtube', async () => 'free'), 'free', 'other sites are not blocked');
    releases.get('d1')();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(started, ['d1', 'd2', 'l1', 'l2'], 'queued live work takes the next slot before d3');
    assert.equal(peak, 3);
    assert.equal(dynamicPeak, 2);
  } finally {
    releaseAll();
    await Promise.all(jobs);
  }
  await assert.rejects(m.runPlatformTask('bilibiliDynamic', async () => { throw new Error('fixture task failure'); }), /fixture task failure/);
  assert.equal(await m.runPlatformTask('bilibiliDynamic', async () => 'recovered'), 'recovered', 'failed tasks release their slot');
});

test('grouped Bilibili checks keep both sources and archived flags without exceeding the shared limit', async (t) => {
  const m = cleanupHarness(t);
  let active = 0;
  let peak = 0;
  const check = async ({ source, account }) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return { ok: true, items: [{ ...mk(source, account.key, 'post', Date.now()), kind: source === 'bilibiliLive' ? 'live_start' : 'post' }] };
  };
  t.mock.method(m.adapter('bilibiliDynamic'), 'check', check);
  t.mock.method(m.adapter('bilibiliLive'), 'check', check);
  t.mock.method(m.adapter('bilibiliDynamic'), 'loadOlder', async () => ({ items: [], hasMore: false }));
  m.settings.bilibiliDynamic = { enabled: true, intervalMs: 60000, accounts: ['1', '2', '3'].map((key) => ({ key })) };
  m.settings.bilibiliLive = { enabled: true, intervalMs: 15000, accounts: ['10', '20'].map((key) => ({ key })) };
  await m.check('bilibili', { initial: true });
  assert.equal(peak, 3);
  assert.equal(m.feed({ source: 'bilibili' }).length, 5);
  assert.equal(m.feed({ source: 'bilibiliDynamic' }).length, 3);
  assert.equal(m.feed({ source: 'bilibiliLive' }).length, 2);
  m.items[0].star = true;
  const before = JSON.stringify(m.items);
  m.feed({ source: 'bilibili', kind: 'live' });
  assert.equal(JSON.stringify(m.items), before, 'grouping does not migrate or mutate saved rows');
  assert.equal(m.settings.bilibiliDynamic.intervalMs, 60000);
  assert.equal(m.settings.bilibiliLive.intervalMs, 15000);
  m.settings.bilibiliDynamic.enabled = false;
  const liveOnly = await m.check('bilibili', { initial: true });
  assert.equal(liveOnly.results.length, 1, 'disabled subtypes stay disabled');
});

test('grouped Bilibili resync prevents overlapping subtype sweeps and history pulls only dynamic', async (t) => {
  const m = cleanupHarness(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const check = async ({ source, account }) => {
    calls.push(source);
    await gate;
    return { ok: true, items: [mk(source, account.key, 'row', Date.now())] };
  };
  t.mock.method(m.adapter('bilibiliDynamic'), 'check', check);
  t.mock.method(m.adapter('bilibiliLive'), 'check', check);
  let historyCalls = 0;
  t.mock.method(m.adapter('bilibiliDynamic'), 'loadOlder', async ({ account }) => {
    historyCalls++;
    return { items: [mk('bilibiliDynamic', account.key, 'older', Date.now() - DAY)], hasMore: false };
  });
  m.settings.bilibiliDynamic = { enabled: true, intervalMs: 0, accounts: [{ key: '1' }] };
  m.settings.bilibiliLive = { enabled: true, intervalMs: 0, accounts: [{ key: '10' }] };
  const sweep = m.resync('bilibili', { days: 7 });
  try {
    assert.equal((await m.resync('bilibiliDynamic')).pending, true);
    assert.equal((await m.check('bilibiliDynamic')).skipped, 'resync');
  } finally {
    release();
  }
  const report = await sweep;
  assert.deepEqual(report.results.map((row) => row.source), ['bilibiliDynamic', 'bilibiliLive']);
  assert.deepEqual(calls, ['bilibiliDynamic', 'bilibiliLive']);
  assert.equal(m.resyncJobs.size, 0);
  assert.ok(historyCalls > 0, 'forced sync used the dynamic history path');
  historyCalls = 0;
  const older = await m.loadOlder('bilibili');
  assert.equal(older.ok, true);
  assert.equal(historyCalls, 1, 'the grouped history entry does not try unsupported live history');
});

test('QQ housekeeping removes only older unstarred messages and persists without stale queued writes', (t) => {
  const m = cleanupHarness(t);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  m.items = [
    mk('qq', 'a', 'old', now - 31 * DAY),
    mk('qq', 'b', 'boundary', now - 30 * DAY),
    { ...mk('qq', 'a', 'saved', now - 100 * DAY), star: true },
    mk('qq', 'b', 'unknown', 0),
    mk('qq', 'b', 'flagged-unknown', now - 100 * DAY, { timeUnknown: true }),
    mk('twitter', 'u', 'unrelated', now - 100 * DAY),
  ];
  const original = m.items;
  m.state.seen = Object.fromEntries(original.map((item) => [item.id, now]));
  const stateBefore = JSON.stringify(m.state);
  const settingsBefore = JSON.stringify(m.settings);
  m.store.touch('items', original);
  const result = m.housekeepQQ({ mode: 'older', days: 30 });
  assert.deepEqual(result, { removed: 1, keptStarred: 1, keptUnknown: 2, remaining: 4 });
  assert.ok(!m.items.some((item) => item.nativeId === 'old'));
  assert.ok(m.items.includes(original[5]), 'other sources are untouched');
  assert.equal(JSON.stringify(m.state), stateBefore, 'dedupe and account state are retained');
  assert.equal(JSON.stringify(m.settings), settingsBefore);
  assert.deepEqual(m.store.loadItems(), m.items, 'saved immediately');
  m.store.flushNow();
  assert.deepEqual(m.store.loadItems(), m.items, 'queued writes cannot restore removed messages');
});

test('QQ housekeeping clear-all preserves starred records but removes undated QQ messages', (t) => {
  const m = cleanupHarness(t);
  m.items = [
    mk('qq', 'a', 'new', Date.now()),
    mk('qq', 'b', 'unknown', 0),
    { ...mk('qq', 'b', 'saved', 0), star: true },
    mk('youtube', 'c', 'video', Date.now()),
  ];
  const result = m.housekeepQQ({ mode: 'all' });
  assert.deepEqual(result, { removed: 2, keptStarred: 1, keptUnknown: 0, remaining: 1 });
  assert.deepEqual(m.items.map((item) => item.nativeId), ['saved', 'video']);
  assert.deepEqual(m.store.loadItems(), m.items);
});

test('QQ housekeeping rejects invalid options and concurrent sync without changing messages', (t) => {
  const m = cleanupHarness(t);
  m.items = [mk('qq', 'a', 'old', Date.now() - 100 * DAY)];
  const original = m.items;
  for (const options of [null, {}, { mode: 'invalid' }, ...[0, -1, 1.5, NaN, Infinity, '30'].map((days) => ({ mode: 'older', days }))]) {
    assert.throws(() => m.housekeepQQ(options));
    assert.equal(m.items, original);
  }
  m.resyncing.add('qq');
  assert.throws(() => m.housekeepQQ({ mode: 'all' }), /sync is running/);
  assert.equal(m.items, original);
  assert.ok(m.logBuffer.some((line) => line.level === 'error' && line.msg.includes('Housekeeping failed')));
});

test('QQ housekeeping write failure is reported and does not remove in-memory messages', (t) => {
  const m = cleanupHarness(t);
  m.items = [mk('qq', 'a', 'old', Date.now() - 100 * DAY)];
  m.store.saveItems(m.items);
  const original = m.items;
  t.mock.method(m.store, 'replaceItems', () => { throw new Error('fixture write failure'); });
  assert.throws(() => m.housekeepQQ({ mode: 'all' }), /fixture write failure/);
  assert.equal(m.items, original);
  assert.deepEqual(m.store.loadItems(), original);
});

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-resync-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  m.settings.general.backfillDays = 7;
  m.settings.general.maxItems = 800;
  m.settings.talents = [];
  return m;
}
function useAd(name, patch) {
  const ad = require('../src/adapters/' + name);
  const saved = {};
  for (const k of Object.keys(patch)) {
    saved[k] = ad[k];
    ad[k] = patch[k];
  }
  return { restore() { for (const k of Object.keys(saved)) ad[k] = saved[k]; } };
}
const mk = (source, acc, id, ts, extra = {}) => ({
  source,
  accountId: acc,
  accountLabel: acc,
  nativeId: id,
  id: `${source}:${acc}:${id}`,
  kind: 'post',
  title: 'title-' + id,
  text: 'body ' + id,
  url: `https://example/${id}`,
  ts,
  extra,
});

test('resync restores a row that vanished from the feed while still marked seen', async () => {
  const t = useAd('youtube', {
    async check() {
      return { items: [mk('youtube', 'c', 'v1', Date.now() - DAY), mk('youtube', 'c', 'v2', Date.now() - 2 * DAY)], ok: true };
    },
    loadOlder: undefined,
  });
  try {
    const m = harness();
    m.settings.youtube = { enabled: true, intervalMs: 0, accounts: [{ key: 'c', label: 'C' }] };
    await m.check('youtube');
    assert.equal(m.items.filter((i) => i.source === 'youtube').length, 2);

    // simulate a damaged / trimmed archive: one row loses its data, seen map intact
    m.items = m.items.filter((i) => i.nativeId !== 'v1');
    assert.ok(m.state.seen['youtube:c:v1'], 'precondition: seen still thinks we have it');

    await m.check('youtube'); // ordinary poll cannot bring it back
    assert.equal(m.items.filter((i) => i.nativeId === 'v1').length, 0, 'normal polling is dedupe-blocked');

    const rep = await m.resync('youtube');
    assert.equal(rep.added, 1, 'resync must re-insert the lost row');
    assert.equal(rep.refreshed, 1, 'the row we still hold is refreshed, not duplicated');
    assert.equal(m.items.filter((i) => i.nativeId === 'v1').length, 1, 'exactly one copy');
    assert.equal(m.items.filter((i) => i.source === 'youtube').length, 2);
  } finally {
    t.restore();
  }
});

test('resync clears cursors but keeps identity and the live state machine', async () => {
  let seenState = null;
  const t = useAd('twitter', {
    async check(ctx) {
      seenState = ctx.state;
      return { items: [mk('twitter', 'u', 'tw1', Date.now())], ok: true };
    },
    loadOlder: undefined,
  });
  try {
    const m = harness();
    m.settings.twitter = { enabled: true, intervalMs: 0, accounts: [{ key: 'u', label: 'U' }] };
    const st = m.stateFor('twitter', 'u');
    Object.assign(st, {
      sinceId: '1800000000000000000',
      offset: 42,
      historyToken: 'TOK',
      historyCursor: 'CUR',
      coveredFromTs: Date.now() - 40 * DAY,
      windowCoveredAt: Date.now() - 60000,
      channelId: 'UCkeepme',
      userId: '123',
      live: true,
      liveVideoId: 'vid-live',
      startedAt: Date.now() - 3600e3,
    });
    await m.resync('twitter');
    assert.equal(st.sinceId, undefined, 'since_id must be cleared');
    assert.equal(st.offset, undefined);
    assert.equal(st.historyToken, undefined);
    assert.equal(st.historyCursor, undefined);
    assert.ok(st.windowCoveredAt > 0 && Date.now() - st.windowCoveredAt < 5000, 'window stamp refreshed by the sweep');
    assert.equal(st.channelId, 'UCkeepme', 'channel resolution is expensive, never throw it away');
    assert.equal(st.userId, '123');
    assert.equal(st.live, true, 'an ongoing stream must not be re-announced');
    assert.equal(st.liveVideoId, 'vid-live');
    assert.ok(seenState, 'adapter received the cleared state');
  } finally {
    t.restore();
  }
});

test('resync pages back to the window floor and reports coverage', async () => {
  let page = 0;
  const t = useAd('bilibiliDynamic', {
    async check() {
      page = 0;
      return { items: [mk('bilibiliDynamic', 'b', 'd_new', Date.now() - 3600e3)], ok: true };
    },
    async loadOlder(ctx) {
      page++;
      const ts = ctx.win.to - 3 * DAY; // 3-day steps: pages land inside the 7-day window
      return { items: [mk('bilibiliDynamic', 'b', 'd_p' + page, ts)], hasMore: page < 3, mode: 'test' };
    },
    historyHow: 'test',
  });
  try {
    const m = harness();
    m.settings.bilibiliDynamic = { enabled: true, intervalMs: 0, accounts: [{ key: 'b', label: 'B' }] };
    const rep = await m.resync('bilibiliDynamic');
    const acc = rep.results[0].accounts[0];
    assert.ok(acc.pages >= 2, `expected >=2 paging calls, got ${acc.pages}`);
    assert.equal(acc.covered, true, 'window reached');
    assert.ok(acc.added >= 2, `pages should insert as they go, got ${acc.added}`);
    const floor = Date.now() - 7 * DAY;
    for (const i of m.items.filter((x) => x.source === 'bilibiliDynamic')) {
      assert.ok(Number(i.ts) >= floor - DAY, `resync must not park rows beyond the window (${i.nativeId})`);
    }
    const cov = m.historyCoverage('bilibiliDynamic');
    assert.equal(cov.windowCovered, true, 'and the UI agrees');
  } finally {
    t.restore();
  }
});

test('resync is silent and never deletes rows outside the window', async () => {
  const notified = [];
  const t = useAd('missevan', {
    async check() {
      return { items: [mk('missevan', 'me', 'm_new', Date.now() - 3600e3)], ok: true };
    },
    async loadOlder() {
      return { items: [], hasMore: false, unsupported: false };
    },
  });
  try {
    const m = harness();
    m.settings.missevan = { enabled: true, intervalMs: 0, accounts: [{ key: 'me', label: 'ME' }] };
    // an old row outside the 7-day window must survive a resync untouched
    m.items = [mk('missevan', 'me', 'ancient', Date.now() - 200 * DAY)];
    m.items[0].star = true;
    m.notify = (it, kind) => notified.push([it.nativeId, kind]);
    const rep = await m.resync('missevan', { notify: true });
    void rep;
    assert.equal(notified.length, 0, 'resync must not raise alerts even when asked to');
    assert.ok(m.items.some((i) => i.nativeId === 'ancient'), 'out-of-window history is never dropped');
    assert.equal(m.items.find((i) => i.nativeId === 'ancient').star, true);
    assert.ok(m.items.find((i) => i.nativeId === 'm_new').read, 'synced rows land as read');
    assert.equal(m.settings.general.backfillDays, 7);
  } finally {
    t.restore();
  }
});

test('resync refreshes volatile fields without losing read/star state', async () => {
  const t = useAd('qqChannel', {
    async check() {
      return { items: [mk('qq', 'q', 'qq1', Date.now() - DAY)], ok: true };
    },
    loadOlder: undefined,
  });
  try {
    const m = harness();
    m.settings.qq = { enabled: true, intervalMs: 0, pushOnly: true, accounts: [{ key: 'q', label: 'Q' }] };
    await m.check('qq');
    const row = m.items.find((i) => i.nativeId === 'qq1');
    row.read = true;
    row.star = true;
    row.title = 'title-qq1';
    const before = m.items.length;
    const r = await m.resync('qq');
    assert.equal(r.added, 0, 'the row already exists, so nothing is re-inserted');
    assert.equal(r.refreshed, 1, 'the existing row is refreshed in place');
    const after = m.items.find((i) => i.nativeId === 'qq1');
    assert.equal(m.items.length, before, 'no duplicate insert');
    assert.equal(after.star, true, 'user flag preserved');
    assert.equal(after.read, true, 'read state preserved');
  } finally {
    try { t.restore(); } catch {}
  }
});

test('sources without paging say so instead of pretending the window is done', async () => {
  const t = useAd('bilibiliLive', {
    async check() {
      return { items: [], ok: true, live: false, detail: '未开播' };
    },
    loadOlder: undefined,
  });
  try {
    const m = harness();
    m.settings.bilibiliLive = { enabled: true, intervalMs: 0, accounts: [{ key: '25760587', label: '房间' }] };
    const rep = await m.resync('bilibiliLive');
    const acc = rep.results[0].accounts[0];
    assert.equal(acc.ok, true, 'the pass itself succeeded');
    assert.equal(acc.covered, false);
    assert.match(acc.note, /没有可用的翻页接口/);
  } finally {
    t.restore();
  }
});

test('ordinary polling is held off while a source is being force-synced', async () => {
  let releaseFirst;
  const gate = new Promise((r) => (releaseFirst = r));
  const t = useAd('youtube', {
    async check() {
      await gate;
      return { items: [mk('youtube', 'c', 'slow1', Date.now())], ok: true };
    },
    loadOlder: undefined,
  });
  try {
    const m = harness();
    m.settings.youtube = { enabled: true, intervalMs: 0, accounts: [{ key: 'c', label: 'C' }] };
    const p = m.resync('youtube');
    await new Promise((r) => setImmediate(r));
    const during = await m.check('youtube');
    assert.equal(during.skipped, 'resync', 'a timer poll must not interleave with the sweep');
    releaseFirst();
    const rep = await p;
    assert.equal(rep.results[0].added, 1);
    const after = await m.check('youtube');
    assert.equal(after.skipped, undefined, 'polling resumes afterwards');
  } finally {
    t.restore();
  }
});
