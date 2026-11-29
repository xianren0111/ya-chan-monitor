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
