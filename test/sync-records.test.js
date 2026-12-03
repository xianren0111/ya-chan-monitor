'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeRecords, recordChanges } = require('../src/core/syncRecords');

test('offline edits and deletions merge by last edit and converge', () => {
  const initial = recordChanges([], [
    { key: 'a', value: { name: 'A' } },
    { key: 'b', value: { name: 'B' } },
  ], 'desktop', 100);
  const desktop = recordChanges(initial, [
    { key: 'a', value: { name: 'Desktop' } },
    { key: 'b', value: { name: 'B' } },
  ], 'desktop', 200);
  const phone = recordChanges(initial, [{ key: 'a', value: { name: 'Phone' } }], 'phone', 300);
  const merged = mergeRecords(desktop, phone);
  assert.deepEqual(mergeRecords(phone, desktop), merged);
  assert.deepEqual(merged.map((record) => [record.key, record.value]), [['a', { name: 'Phone' }], ['b', null]]);
  assert.deepEqual(mergeRecords(merged, initial), merged);
});

test('unchanged entries retain their versions; same-millisecond edits advance', () => {
  const first = recordChanges([], [{ key: 'a', value: { b: 2, a: 1 } }], 'phone', 10);
  assert.deepEqual(recordChanges(first, [{ key: 'a', value: { a: 1, b: 2 } }], 'phone', 20), first);
  const second = recordChanges(first, [{ key: 'a', value: { a: 3 } }], 'phone', 10);
  assert.equal(second[0].modifiedAt, 11);
  assert.equal(recordChanges(second, [], 'phone', 10)[0].modifiedAt, 12);
});

test('equal timestamps converge deterministically and inconsistent versions are rejected', () => {
  const a = [{ key: 'x', value: { name: 'A' }, modifiedAt: 12, deviceId: 'a' }];
  const b = [{ key: 'x', value: { name: 'B' }, modifiedAt: 12, deviceId: 'b' }];
  assert.deepEqual(mergeRecords(a, b), b);
  assert.deepEqual(mergeRecords(b, a), b);
  assert.throws(() => mergeRecords(a, [{ ...a[0], value: { name: 'different' } }]), /share a version/);
  assert.throws(() => mergeRecords(a, [b[0], b[0]]), /Duplicate/);
  assert.throws(() => recordChanges([], [{ key: 'x', value: { bad: Infinity } }], 'a', 1), /Invalid/);
  assert.throws(() => recordChanges([], [{ key: 'x', value: { bad: Array(1) } }], 'a', 1), /Invalid/);
});
