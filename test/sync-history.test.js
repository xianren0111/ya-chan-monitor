'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Manager } = require('../src/core/manager');
const { WebStore } = require('../src/web/webStore');

function row(id, time, extra = {}) {
  return { id, source: 'twitter', accountId: 'user', nativeId: id, text: id, ts: time, ...extra };
}

test('synced history merges without changing local read or starred state', () => {
  const store = new WebStore();
  const events = [];
  const manager = new Manager({ store, onEvent: (kind, value) => events.push({ kind, value }) });
  manager.items = [row('existing', 10, { read: false, star: true })];
  const incoming = [row('existing', 10, { read: true, star: false }), row('new', 20, { read: false, star: true })];
  assert.deepEqual(manager.mergeSyncedHistory(incoming), { added: 1 });
  assert.equal(manager.items[0].id, 'new');
  assert.equal(manager.items[0].read, true);
  assert.equal(manager.items[0].star, undefined);
  assert.equal(manager.items[1].read, false);
  assert.equal(manager.items[1].star, true);
  assert.ok(manager.state.seen.new);
  assert.deepEqual(manager.mergeSyncedHistory(incoming), { added: 0 });
  assert.equal(events.filter((event) => event.kind === 'item:new').length, 0);
  assert.equal(store.loadItems().length, 2);
});

test('history rejects malformed batches and rolls back if state persistence fails', () => {
  const store = new WebStore();
  const manager = new Manager({ store });
  manager.items = [row('existing', 10)];
  store.replaceItems(manager.items);
  assert.throws(() => manager.mergeSyncedHistory([row('new', 20), { id: 'invalid' }]), /Invalid sync history/);
  assert.equal(manager.items.length, 1);
  store.replaceState = () => { throw new Error('storage unavailable'); };
  assert.throws(() => manager.mergeSyncedHistory([row('new', 20)]), /storage unavailable/);
  assert.deepEqual(store.loadItems(), manager.items);
  assert.equal(manager.items.length, 1);
});
