'use strict';

function canonical(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (!value || typeof value !== 'object' || ancestors.has(value)) throw new Error('Invalid sync value');
  ancestors.add(value);
  let result;
  if (Array.isArray(value)) {
    const items = [];
    for (let i = 0; i < value.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(value, i)) throw new Error('Invalid sync array');
      items.push(canonical(value[i], ancestors));
    }
    result = '[' + items.join(',') + ']';
  } else {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new Error('Invalid sync object');
    result = '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonical(value[key], ancestors)).join(',') + '}';
  }
  ancestors.delete(value);
  return result;
}

function validateRecord(record) {
  if (!record || typeof record.key !== 'string' || !record.key ||
      typeof record.deviceId !== 'string' || !record.deviceId ||
      !Number.isSafeInteger(record.modifiedAt) || record.modifiedAt <= 0 ||
      !(record.value === null || (record.value && typeof record.value === 'object' && !Array.isArray(record.value)))) {
    throw new Error('Invalid sync record');
  }
  canonical(record.value);
}

function indexRecords(records) {
  if (!Array.isArray(records)) throw new Error('Invalid sync records');
  const index = new Map();
  for (const record of records) {
    validateRecord(record);
    if (index.has(record.key)) throw new Error('Duplicate sync key');
    index.set(record.key, structuredClone(record));
  }
  return index;
}

function compareVersion(a, b) {
  if (a.modifiedAt !== b.modifiedAt) return a.modifiedAt < b.modifiedAt ? -1 : 1;
  return a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0;
}

function mergeRecords(local, remote) {
  const merged = indexRecords(local);
  for (const [key, incoming] of indexRecords(remote)) {
    const current = merged.get(key);
    if (!current || compareVersion(current, incoming) < 0) {
      merged.set(key, incoming);
    } else if (compareVersion(current, incoming) === 0 && canonical(current.value) !== canonical(incoming.value)) {
      throw new Error('Conflicting sync records share a version');
    }
  }
  return [...merged.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

function recordChanges(records, values, deviceId, now = Date.now()) {
  if (!Array.isArray(values) || typeof deviceId !== 'string' || !deviceId ||
      !Number.isSafeInteger(now) || now <= 0) throw new Error('Invalid local sync changes');
  const index = indexRecords(records);
  const seen = new Set();
  for (const entry of values) {
    if (!entry || typeof entry.key !== 'string' || !entry.key || seen.has(entry.key) ||
        !entry.value || typeof entry.value !== 'object' || Array.isArray(entry.value)) {
      throw new Error('Invalid local sync value');
    }
    seen.add(entry.key);
    const value = canonical(entry.value);
    const previous = index.get(entry.key);
    if (!previous || previous.value === null || canonical(previous.value) !== value) {
      const modifiedAt = Math.max(now, previous ? previous.modifiedAt + 1 : now);
      if (!Number.isSafeInteger(modifiedAt)) throw new Error('Sync timestamp overflow');
      index.set(entry.key, { key: entry.key, value: structuredClone(entry.value), modifiedAt, deviceId });
    }
  }
  for (const [key, previous] of index) {
    if (!seen.has(key) && previous.value !== null) {
      const modifiedAt = Math.max(now, previous.modifiedAt + 1);
      if (!Number.isSafeInteger(modifiedAt)) throw new Error('Sync timestamp overflow');
      index.set(key, { key, value: null, modifiedAt, deviceId });
    }
  }
  return [...index.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

module.exports = { mergeRecords, recordChanges };
