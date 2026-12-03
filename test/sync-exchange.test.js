'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Manager } = require('../src/core/manager');
const { WebStore } = require('../src/web/webStore');
const { newPairingCode } = require('../src/core/syncCrypto');
const { pageHistory, recordAlert, pageAlerts, exchangeDesktop } = require('../src/core/syncExchange');

const item = (id) => ({ id, source: 'twitter', accountId: 'user', nativeId: id, ts: 100, text: id, read: false, star: true });

test('history pages cover the archive without syncing local read or starred state', () => {
  const rows = Array.from({ length: 205 }, (_, i) => item(String(i).padStart(3, '0')));
  const first = pageHistory(rows, null);
  const second = pageHistory(rows, first.next);
  const third = pageHistory(rows, second.next);
  assert.equal(first.items.length, 100);
  assert.equal(second.items.length, 100);
  assert.equal(third.items.length, 5);
  assert.equal(third.next, null);
  assert.equal(first.items[0].read, undefined);
  assert.equal(first.items[0].star, undefined);
});

test('alert queue persists, skips old alerts on pairing, and reports dropped entries', () => {
  const store = new WebStore();
  const manager = new Manager({ store });
  manager.configureLocalSync('desktop', newPairingCode(), newPairingCode());
  for (let i = 0; i < 502; i++) recordAlert(manager, item(String(i)));
  const restored = new Manager({ store });
  assert.equal(pageAlerts(restored, null).cursor, 502);
  const page = pageAlerts(restored, 0);
  assert.equal(page.gap, true);
  assert.equal(page.entries[0].seq, 3);
  assert.equal(page.entries[0].item.read, undefined);
  assert.equal(page.more, true);
  assert.throws(() => pageAlerts(restored, 503), /Invalid alert cursor/);
  manager.stop();
});

test('desktop accepts phone history while initial pairing keeps desktop settings authoritative', () => {
  const desktop = new Manager({ store: new WebStore() });
  desktop.configureLocalSync('desktop', newPairingCode(), newPairingCode());
  const response = exchangeDesktop(desktop, { paired: false, records: [], history: [item('phone')], historyCursor: null, alertCursor: null });
  assert.ok(desktop.items.some((row) => row.id === 'phone'));
  assert.ok(response.records.length);
  assert.equal(response.alerts.entries.length, 0);
  desktop.stop();
});
