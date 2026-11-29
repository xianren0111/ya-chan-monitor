'use strict';
/** Archive-survival maths for the store: corruption recovery, rolling backups, shrink guards. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/core/store');

const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'yw-store-'));

test('store: items/state/settings round-trip through a fresh instance', () => {
  const dir = mk();
  const s = new Store(dir);
  s.saveSettings({ general: { nick: 'yacht' } });
  s.saveState({ bili_live: { next: 1 }, __seen__: { a: 1 } });
  s.saveItems([{ id: 'i1', ts: 10 }, { id: 'i2', ts: 11 }]);
  const r = new Store(dir);
  assert.deepEqual(r.loadSettings().general, { nick: 'yacht' });
  assert.deepEqual(r.loadState().bili_live, { next: 1 });
  assert.deepEqual(r.loadItems().map((i) => i.id), ['i1', 'i2']);
  assert.equal(r.corruptionSeen, false);
  assert.equal(r.integrity.items.source, 'file');
  assert.ok(r.integrity.items.size > 0 && typeof r.integrity.items.mtime === 'number');
  const rep = r.integrityReport();
  assert.equal(rep.ok, true);
  assert.equal(rep.recovered, false);
  // the store writes a recovery point after the first save, so a truncation before
  // the NEXT write still has something to fall back to
  assert.ok(fs.existsSync(path.join(dir, 'items.json.bak1')), 'a recovery point must exist');
});

test('store: corrupt items.json self-repairs from .bak1 and flags the recovery', () => {
  const dir = mk();
  const s = new Store(dir, { backupIntervalMs: 0 });
  s.saveItems([{ id: 'old' }]);
  s.saveItems([{ id: 'new1' }, { id: 'new2' }]); // the previous content rotates into .bak1
  assert.ok(fs.existsSync(s.paths.items + '.bak1'), 'backup was taken');
  fs.writeFileSync(s.paths.items, '###garbage##{');
  const r = new Store(dir);
  assert.deepEqual(r.loadItems(), [{ id: 'old' }], 'loads from the newest readable backup');
  assert.equal(r.integrity.items.source, 'backup');
  assert.equal(r.corruptionSeen, true);
  const rep = r.integrityReport();
  assert.equal(rep.recovered, true);
  assert.equal(rep.ok, false, 'the main file is still damaged even though we recovered');
});

test('store: unrecoverable damage is quarantined, never silently overwritten', () => {
  const dir = mk();
  const s = new Store(dir);
  s.saveItems([{ id: 'a' }, { id: 'b' }]);
  // prove the no-backup-at-all path: drop the recovery point on purpose
  for (const n of fs.readdirSync(dir)) if (n.includes('.bak')) fs.rmSync(path.join(dir, n));
  const damaged = 'x] this is not json at all [y';
  fs.writeFileSync(s.paths.items, damaged);
  const r = new Store(dir);
  assert.deepEqual(r.loadItems(), [], 'no backup exists -> fallback, without throwing');
  assert.equal(r.integrity.items.source, 'fallback-empty');
  assert.equal(r.corruptionSeen, true);
  assert.equal(fs.existsSync(s.paths.items), false, 'damaged file was moved aside before any new write');
  const corrupt = fs.readdirSync(dir).filter((n) => /^items\.json\.corrupt-\d+$/.test(n));
  assert.equal(corrupt.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, corrupt[0]), 'utf8'), damaged, 'forensic bytes preserved');
  r.saveItems([{ id: 'fresh' }]);
  assert.deepEqual(r.loadItems(), [{ id: 'fresh' }]);
  assert.ok(fs.readdirSync(dir).some((n) => n === corrupt[0]), 'corrupt copy survives the next save');
  if (fs.existsSync(s.paths.items + '.bak1')) {
    const bak = fs.readFileSync(s.paths.items + '.bak1', 'utf8');
    assert.ok(!bak.includes('this is not json'), 'junk is never promoted to a backup');
    assert.deepEqual(JSON.parse(bak), [{ id: 'fresh' }]);
  }
  assert.ok(r.integrityReport().corruptFiles.includes(corrupt[0]));
});

test('store: rolling backups keep exactly two generations, demoting .bak1 to .bak2', () => {
  const dir = mk();
  const s = new Store(dir, { backupIntervalMs: 0 });
  const A = [{ id: 'a' }];
  const B = [{ id: 'a' }, { id: 'b' }];
  const C = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  s.saveItems(A);
  s.saveItems(B);
  s.saveItems(C);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.paths.items + '.bak1', 'utf8')), B, '.bak1 is the immediately previous content');
  assert.deepEqual(JSON.parse(fs.readFileSync(s.paths.items + '.bak2', 'utf8')), A);
  fs.writeFileSync(s.paths.items + '.bak3', 'stale leftover');
  s.saveItems([...C, { id: 'd' }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.paths.items + '.bak1', 'utf8')), C);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.paths.items + '.bak2', 'utf8')), B);
  assert.equal(fs.existsSync(s.paths.items + '.bak3'), false, 'anything older than .bak2 is deleted');
});

test('store: shrink guard forces a backup past the interval and records lastShrink', () => {
  const dir = mk();
  const s = new Store(dir, { backupIntervalMs: 1e9 });
  const many = Array.from({ length: 100 }, (_, i) => ({ id: 'i' + i }));
  const few = Array.from({ length: 10 }, (_, i) => ({ id: 'i' + i }));
  s.saveItems(many);
  s.saveItems(few);
  assert.equal(fs.existsSync(s.paths.items + '.bak1'), true, 'a backup was forced even though the interval says no');
  assert.equal(JSON.parse(fs.readFileSync(s.paths.items + '.bak1', 'utf8')).length, 100);
  assert.equal(s.lastShrink.kind, 'items');
  assert.equal(s.lastShrink.before, 100);
  assert.equal(s.lastShrink.after, 10);
  assert.ok(s.lastShrink.at > 0);
  assert.ok(s.integrity.lastShrinkGuard && s.integrity.lastShrinkGuard.kind === 'items', 'size-shrink path is recorded too');
  assert.deepEqual(s.loadItems(), few, 'the legitimate trim still lands');
  assert.doesNotThrow(() => s.saveItems(few.slice(0, 2)));
});

test('store: a truncated/partial JSON write does not throw on load and reports ok=false', () => {
  const dir = mk();
  fs.writeFileSync(path.join(dir, 'items.json'), '[{"a":1},');
  const r = new Store(dir);
  assert.deepEqual(r.loadItems(), [], 'fallback empty list, no exception');
  assert.equal(r.integrity.items.ok, false);
  assert.equal(typeof r.integrity.items.error, 'string');
  assert.deepEqual(r.loadState().__seen__, {}, 'a missing file still hands back the fallback');
  assert.equal(r.integrity.state.source, 'missing');
  const rep = r.integrityReport();
  assert.equal(rep.ok, false);
  assert.equal(rep.files.find((f) => f.kind === 'state').source, 'missing');
});

test('store: ENOSPC keeps the old archive, records lastWriteError, leaves no .tmp', () => {
  const dir = mk();
  const s = new Store(dir, { backupIntervalMs: 0 });
  const good = [{ id: 'k1' }, { id: 'k2' }];
  s.saveItems(good);
  const orig = fs.writeFileSync;
  try {
    fs.writeFileSync = () => {
      const e = new Error('ENOSPC: no space left on device, write');
      e.code = 'ENOSPC';
      throw e;
    };
    assert.doesNotThrow(() => s.saveItems([...good, { id: 'k3' }]), 'disk full must not crash the app');
  } finally {
    fs.writeFileSync = orig;
  }
  assert.equal(s.lastWriteError && s.lastWriteError.code, 'ENOSPC');
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')).length, 0, 'the stale .tmp was removed');
  assert.equal(JSON.parse(fs.readFileSync(s.paths.items, 'utf8')).length, 2, 'old file untouched on disk');
  const r = new Store(dir);
  assert.deepEqual(r.loadItems(), good, 'loading still works after the failed write');
});

test('store: integrityReport is JSON-serialisable and safe on a fresh empty dir', () => {
  const dir = mk();
  const r = new Store(dir);
  let rep;
  assert.doesNotThrow(() => { rep = r.integrityReport(); });
  assert.deepEqual(JSON.parse(JSON.stringify(rep)), rep, 'plain serialisable object');
  assert.equal(rep.ok, true);
  assert.equal(rep.recovered, false);
  assert.equal(rep.lastShrink, null);
  assert.deepEqual(rep.backups, []);
  assert.deepEqual(rep.corruptFiles, []);
  assert.deepEqual(rep.files.map((f) => f.kind).sort(), ['items', 'settings', 'state']);
  assert.equal(rep.files.find((f) => f.kind === 'items').source, 'missing');
});

test('store: touch + flushNow persist items/state; settings save straight away', () => {
  const dir = mk();
  const s = new Store(dir);
  s.touch('items', [{ id: 't1' }]);
  s.touch('state', { __seen__: { t1: 123 } });
  assert.deepEqual(new Store(dir).loadItems(), [], 'debounced write has not landed yet');
  s.flushNow();
  const r = new Store(dir);
  assert.deepEqual(r.loadItems(), [{ id: 't1' }]);
  assert.equal(r.loadState().__seen__.t1, 123);
  s.touch('settings', { general: { x: 1 } });
  assert.equal(new Store(dir).loadSettings().general.x, 1, 'settings bypass the debounce');
});

test('store: replaceItems surfaces failed writes and retains pending items', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-replace-items-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const original = [{ id: 'qq:old' }];
  store.itemsCache = original;
  t.mock.method(store, 'saveItems', () => {
    store.lastWriteError = { kind: 'items', message: 'fixture disk full' };
  });
  assert.throws(() => store.replaceItems([]), /fixture disk full/);
  assert.equal(store.itemsCache, original, 'failed replacement must not discard queued data');
});

test('a recovery point always exists, even for a brand-new store', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-store-always-'));
  try {
    const s = new Store(dir, { backupIntervalMs: 5 * 60 * 1000 }); // long interval on purpose
    s.saveItems([{ id: 'a', ts: 1 }]);
    s.saveItems([{ id: 'a', ts: 1 }, { id: 'b', ts: 2 }]); // seconds later, same interval
    assert.ok(fs.existsSync(path.join(dir, 'items.json.bak1')), 'a usable backup must exist already');
    // truncation now loses nothing
    fs.writeFileSync(path.join(dir, 'items.json'), '[{"id":"trunc');
    const s2 = new Store(dir, { backupIntervalMs: 5 * 60 * 1000 });
    const items = s2.loadItems();
    assert.equal(s2.integrity.items.source, 'backup');
    assert.ok(items.length >= 1, `must recover rows, got ${items.length}`);
    assert.ok(s2.corruptionSeen);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hasUsableBackup ignores a damaged backup generation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-store-usable-'));
  try {
    const s = new Store(dir);
    const f = path.join(dir, 'items.json');
    fs.writeFileSync(f, '[]');
    assert.equal(s.hasUsableBackup(f), false, 'no backups at all');
    fs.writeFileSync(f + '.bak1', 'garbage{');
    assert.equal(s.hasUsableBackup(f), false, '.bak1 unparseable does not count');
    fs.writeFileSync(f + '.bak2', '[{"id":"x"}]');
    assert.equal(s.hasUsableBackup(f), true, 'the older generation still counts');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
