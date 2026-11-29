'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Manager } = require('../src/core/manager');

const mkItem = (source, acc, id, ts, extra = {}) => ({
  source, accountId: acc, accountLabel: acc, nativeId: id, id: `${source}:${acc}:${id}`,
  kind: 'post', title: 't' + id, text: '', url: `u://${id}`, ts, extra,
});

/** fresh manager with an in-memory store */
/**
 * Adapters are module singletons, so the project convention is: real Manager on a
 * temp dir + patch the adapter methods for the duration of one test.
 */
function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-win-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  m.settings.general.backfillDays = 7;
  m.settings.general.maxItems = 500;
  m.settings.talents = [];
  return m;
}
function useAd(name, patch) {
  const ad = require('../src/adapters/' + name);
  const saved = {};
  for (const k of Object.keys(patch)) { saved[k] = ad[k]; ad[k] = patch[k]; }
  return { ad, restore() { for (const k of Object.keys(saved)) ad[k] = saved[k]; } };
}

test('accounts of one source run concurrently (no serializing await)', async () => {
  const t = useAd('youtube', {
    async check(ctx) {
      await new Promise((r) => setTimeout(r, 150));
      return { items: [mkItem('youtube', ctx.account.key, ctx.account.key, Date.now())], ok: true };
    },
    loadOlder: undefined,
  });
  try {
    const m = harness();
    m.settings.youtube = {
      enabled: true,
      intervalMs: 0,
      accounts: [{ key: 'a1', label: 'A1' }, { key: 'a2', label: 'A2' }, { key: 'a3', label: 'A3' }],
    };
    const t0 = Date.now();
    const res = await m.check('youtube');
    const dt = Date.now() - t0;
    assert.ok(dt < 380, `3 x 150ms accounts took ${dt}ms - still serialized`);
    assert.equal(res.status.accounts.length, 3);
    assert.equal(res.items.length, 3);
    // sidebar rows keep configured account order regardless of completion order
    assert.deepEqual(res.status.accounts.map((x) => x.key), ['a1', 'a2', 'a3']);
  } finally { t.restore(); }
});

test('检查更新 auto-fills the N-day window instead of keeping only page 1', async () => {
  const floor = Date.now() - 7 * 864e5;
  let olderCalls = 0;
  const t = useAd('bilibiliDynamic', {
    async check() {
      // a single page: only the last hour, which is NOT 7 days of coverage
      return { items: [mkItem('bilibiliDynamic', 'p', 'new1', Date.now() - 3600e3)], ok: true };
    },
    async loadOlder(ctx) {
      olderCalls++;
      // each page sits one day-window further back, the way a real cursor would
      const ts = ctx.win.to - olderCalls * 4 * 864e5;
      return { items: [mkItem('bilibiliDynamic', 'p', 'old' + olderCalls, ts)], hasMore: olderCalls < 4, mode: 'test' };
    },
    historyHow: 'test paging',
  });
  void floor;
  try {
  const m = harness();
  m.settings.bilibiliDynamic = { enabled: true, intervalMs: 0, accounts: [{ key: 'p', label: 'P' }] };

  await m.check('bilibiliDynamic');
  const cov = m.historyCoverage('bilibiliDynamic');
  assert.ok(olderCalls >= 1, `loadOlder should have been called automatically (got ${olderCalls})`);
  assert.equal(cov.windowCovered, true, 'window reported as covered after the fill');
  assert.equal(cov.window.days, 7);

  // second poll must not re-page (setting unchanged, window already filled)
  const before = olderCalls;
  await m.check('bilibiliDynamic');
  assert.equal(olderCalls, before, 'no redundant paging on the next poll');

  // changing the setting re-triggers exactly one fill
  m.settings.general.backfillDays = 30;
  await m.check('bilibiliDynamic');
  assert.ok(olderCalls > before, 'a changed window size re-fills');
  } finally {
    t.restore();
  }
});

test('fill inserts nothing older than the window and never alerts', async () => {
  const inserted = [];
  const t = useAd('qqChannel', {
    async check() { return { items: [mkItem('qq', 'o', 'n1', Date.now())], ok: true }; },
    async loadOlder() {
      return {
        items: [
          mkItem('qq', 'o', 'in1', Date.now() - 3 * 864e5),
          mkItem('qq', 'o', 'wayold', Date.now() - 400 * 864e5), // years past the window
          mkItem('qq', 'o', 'nodate', Date.now() - 864e5, { timeUnknown: true }),
        ],
        hasMore: false,
      };
    },
  });
  const m = harness();
  m.onEvent = (ev, payload) => { if (ev === 'items') inserted.push(...(payload.items || [])); };
  m.notify = () => { throw new Error('fill must not notify'); };
  m.settings.qq = { enabled: true, intervalMs: 0, accounts: [{ key: 'o', label: 'O' }] };
  await m.check('qq');
  t.restore();
  const ids = m.items.filter((i) => i.source === 'qq').map((i) => i.nativeId).sort();
  assert.deepEqual(ids, ['in1', 'n1'], `only window rows kept, got ${ids}`);
  assert.ok(m.items.find((i) => i.nativeId === 'in1').read, 'backfilled rows are silent/read');
  void inserted;
});

test('coverage tells the truth after rows vanish (the 现至2021 regression)', async () => {
  const t = useAd('twitter', {
    async check() { return { items: [mkItem('twitter', 't', 'r1', Date.now(), { timeUnknown: true })], ok: true }; },
    loadOlder: undefined,
  });
  const m = harness();
  m.settings.twitter = { enabled: true, intervalMs: 0, accounts: [{ key: 't', label: 'T' }] };
  await m.check('twitter');
  t.restore();
  // simulate a frontier left over from an old deep backfill whose rows are gone
  m.state['twitter:t'] = { coveredFromTs: Date.UTC(2021, 11, 2), windowDaysApplied: 7, windowCoveredAt: Date.now() };
  const cov = m.historyCoverage('twitter');
  assert.equal(cov.oldest, 0, 'no real date in the feed => cannot claim a 2021 horizon');
  assert.equal(cov.windowCovered, false, 'window is honestly reported as not covered');
  assert.ok(cov.frontierTs > 0, 'the fetch frontier is still available for paging anchors');
});

test('resync notes state why an account yielded nothing', async () => {
  const t = useAd('youtube', {
    async check() {
      return { items: [], ok: false, detail: 'rss 429', hint: 'YouTube 接口受限，请重试或登录' };
    },
    loadOlder: undefined,
  });
  try {
    const m = harness();
    m.settings.youtube = { enabled: true, intervalMs: 0, accounts: [{ key: 'c', label: 'C' }] };
    const rep = await m.resync('youtube');
    const acc = rep.results[0].accounts[0];
    assert.match(acc.note, /YouTube 接口受限/, 'the adapter hint is surfaced in the sync table');
    assert.equal(acc.covered, false);
  } finally {
    t.restore();
  }
});

test('resync reports the newest stored row so 0 items is interpretable', async () => {
  const t = useAd('twitter', {
    async check() {
      return { items: [mkItem('twitter', 'u', 'old1', Date.now() - 200 * 864e5, { timeUnknown: false })], ok: true };
    },
    loadOlder: undefined,
  });
  try {
    const m = harness();
    m.settings.twitter = { enabled: true, intervalMs: 0, accounts: [{ key: 'u', label: 'U' }] };
    const rep = await m.resync('twitter');
    const acc = rep.results[0].accounts[0];
    assert.ok(acc.newestSeen > 0, 'the sweep records the newest row it saw, even when the window rejected it');
    assert.ok(Date.now() - acc.newestSeen > 30 * 864e5, 'and that row really is outside the window => "nothing posted", not a login failure');
    assert.equal(acc.added, 0, 'while still inserting nothing outside the window');
  } finally {
    t.restore();
  }
});

/* ---------------- transient day counts (v1.6.9) ----------------
 * 强制同步近 60 天 used to page 60 days deep while the write filter kept reading
 * settings.general.backfillDays (7): the user saw 抓取 0 / 窗口外 26 next to a header
 * claiming 60 天, and 8-60 day rows never landed. */

test('resync honours the day count of THIS run, not the saved setting', async () => {
  const DAY = 864e5;
  const rows = [mkItem('twitter', 'u', 'recent', Date.now() - 2 * DAY), mkItem('twitter', 'u', 'mid', Date.now() - 30 * DAY), mkItem('twitter', 'u', 'far', Date.now() - 55 * DAY)];
  const t = useAd('twitter', {
    async check() {
      return { items: rows.map((r) => ({ ...r })), ok: true };
    },
    loadOlder: undefined,
  });
  try {
    const m = harness(); // backfillDays = 7 on purpose
    m.settings.twitter = { enabled: true, intervalMs: 0, accounts: [{ key: 'u', label: 'U' }] };
    const rep = await m.resync('twitter', { days: 60 });
    const acc = rep.results[0].accounts[0];
    assert.equal(acc.fetched, 3, 'all three rows the adapter returned are counted');
    assert.equal(acc.outside, 0, 'none of them is outside a 60-day window');
    assert.equal(acc.added, 3, 'the 30-day and 55-day rows really get archived');
    assert.equal(m.itemsFor('twitter').length, 3);
  } finally {
    t.restore();
  }
});

test('a narrow run still rejects what is beyond its own window', async () => {
  const DAY = 864e5;
  const t = useAd('twitter', {
    async check() {
      return { items: [mkItem('twitter', 'u', 'a', Date.now() - 1 * DAY), mkItem('twitter', 'u', 'b', Date.now() - 40 * DAY)], ok: true };
    },
    loadOlder: undefined,
  });
  try {
    const m = harness();
    m.settings.twitter = { enabled: true, intervalMs: 0, accounts: [{ key: 'u', label: 'U' }] };
    const rep = await m.resync('twitter', { days: 7 });
    const acc = rep.results[0].accounts[0];
    assert.equal(acc.fetched, 2, 'fetched counts everything handed back...');
    assert.equal(acc.outside, 1, '...and outside is the subset that got dropped');
    assert.equal(acc.added, 1, 'so 抓取 2 / 窗口外 1 / 新增 1 reads as a story, not a contradiction');
  } finally {
    t.restore();
  }
});

test('an account that returned nothing never claims coverage', async () => {
  const t = useAd('twitter', {
    async check() {
      return { items: [], ok: false, detail: 'graphql:empty', hint: '请在内置浏览器登录' };
    },
    loadOlder: undefined,
  });
  try {
    const m = harness();
    m.settings.twitter = { enabled: true, intervalMs: 0, accounts: [{ key: 'u', label: 'U' }] };
    const acc = (await m.resync('twitter', { days: 30 })).results[0].accounts[0];
    assert.equal(acc.covered, false, 'an empty sweep proves nothing about the window');
    assert.match(acc.note, /graphql:empty/, 'the adapter reason survives');
    assert.match(acc.note, /翻页接口|没有抓到任何条目/, 'and the user is told why nothing landed');
  } finally {
    t.restore();
  }
});

test('partial coverage explains how far the sweep actually got', async () => {
  const DAY = 864e5;
  const t = useAd('twitter', {
    async check() {
      return { items: [mkItem('twitter', 'u', 'a', Date.now() - 20 * DAY)], ok: true };
    },
    loadOlder: undefined,
  });
  try {
    const m = harness();
    m.settings.twitter = { enabled: true, intervalMs: 0, accounts: [{ key: 'u', label: 'U' }] };
    const acc = (await m.resync('twitter', { days: 90 })).results[0].accounts[0];
    assert.equal(acc.covered, false, 'one page ending 20 days back did not reach a 90-day floor');
    assert.match(acc.note, /已回到/, 'the depth actually reached is named');
  } finally {
    t.restore();
  }
});

test('an exhausted timeline counts as coverage, not as a failed sweep', async () => {
  const DAY = 864e5;
  const t = useAd('twitter', {
    async check() {
      return { items: [mkItem('twitter', 'u', 'a', Date.now() - 12 * DAY)], ok: true };
    },
    async loadOlder() {
      return { items: [mkItem('twitter', 'u', 'b', Date.now() - 20 * DAY)], hasMore: false };
    },
  });
  try {
    const m = harness();
    m.settings.twitter = { enabled: true, intervalMs: 0, accounts: [{ key: 'u', label: 'U' }] };
    const acc = (await m.resync('twitter', { days: 90 })).results[0].accounts[0];
    assert.equal(acc.covered, true, 'the platform said nothing is older, so the window IS fully covered');
    assert.match(acc.note, /已到该账号最早内容/);
    assert.equal(acc.added, 2);
  } finally {
    t.restore();
  }
});

test('a capped page walk still reports the truth instead of ✓', async () => {
  const DAY = 864e5;
  const t = useAd('twitter', {
    async check() {
      return { items: [mkItem('twitter', 'u', 'a', Date.now() - 12 * DAY)], ok: true };
    },
    async loadOlder(ctx) {
      // endless pages that never advance past day 15: coverage must not be claimed
      ctx.state.guard = (ctx.state.guard || 0) + 1;
      const id = 'p' + ctx.state.guard;
      return { items: [mkItem('twitter', 'u', id, Date.now() - 15 * DAY)], hasMore: true };
    },
  });
  try {
    const m = harness();
    m.settings.twitter = { enabled: true, intervalMs: 0, accounts: [{ key: 'u', label: 'U' }] };
    const acc = (await m.resync('twitter', { days: 90 })).results[0].accounts[0];
    assert.equal(acc.covered, false, 'more pages existed, so we never proved continuity to the floor');
    assert.match(acc.note, /已回到/);
  } finally {
    t.restore();
  }
});
