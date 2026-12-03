'use strict';

const MAX_PAGE_BYTES = 192 * 1024;
const MAX_ALERTS = 500;
const encoder = new TextEncoder();

function transferable(item) {
  const copy = structuredClone(item);
  delete copy.read;
  delete copy.star;
  return copy;
}

function pageHistory(items, cursor) {
  if (cursor !== null && (typeof cursor !== 'string' || cursor.length > 1024)) throw new Error('Invalid history cursor');
  const sorted = items.slice().sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const remaining = sorted.filter((item) => cursor === null || item.id > cursor);
  const page = [];
  let bytes = 0;
  for (const raw of remaining) {
    const item = transferable(raw);
    const size = encoder.encode(JSON.stringify(item)).length + 1;
    if (size > MAX_PAGE_BYTES) throw new Error(`History item is too large to sync: ${String(item.id).slice(0, 100)}`);
    if (bytes + size > MAX_PAGE_BYTES || page.length === 100) break;
    page.push(item);
    bytes += size;
  }
  return { items: page, next: page.length < remaining.length ? page[page.length - 1].id : null };
}

function recordAlert(manager, item) {
  const config = manager.settings.localSync;
  if (!config || !config.enabled || config.role !== 'desktop') return;
  const queue = manager.state.localSyncAlerts || { next: 1, entries: [] };
  if (!Number.isSafeInteger(queue.next) || queue.next < 1 || !Array.isArray(queue.entries)) throw new Error('Invalid sync alert queue');
  const alert = { seq: queue.next, item: transferable(item) };
  if (encoder.encode(JSON.stringify(alert)).length > MAX_PAGE_BYTES) throw new Error('Alert is too large to sync');
  const next = { next: queue.next + 1, entries: [...queue.entries, alert].slice(-MAX_ALERTS) };
  manager.store.replaceState({ ...manager.state, localSyncAlerts: next });
  manager.state.localSyncAlerts = next;
}

function pageAlerts(manager, cursor) {
  const queue = manager.state.localSyncAlerts || { next: 1, entries: [] };
  if (!Number.isSafeInteger(queue.next) || queue.next < 1 || !Array.isArray(queue.entries)) throw new Error('Invalid sync alert queue');
  const latest = queue.next - 1;
  if (cursor === null) return { entries: [], cursor: latest, gap: false, more: false };
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > latest) throw new Error('Invalid alert cursor');
  const first = queue.entries.length ? queue.entries[0].seq : queue.next;
  const gap = cursor < first - 1;
  const remaining = queue.entries.filter((entry) => entry.seq > cursor);
  const entries = [];
  let bytes = 0;
  for (const entry of remaining) {
    const size = encoder.encode(JSON.stringify(entry)).length + 1;
    if (size > MAX_PAGE_BYTES) throw new Error('Sync alert is too large');
    if (bytes + size > MAX_PAGE_BYTES || entries.length === 50) break;
    entries.push(entry);
    bytes += size;
  }
  return { entries, cursor: entries.length ? entries[entries.length - 1].seq : latest, gap, more: entries.length < remaining.length };
}

function exchangeDesktop(manager, payload) {
  if (!payload || typeof payload.paired !== 'boolean' || !Array.isArray(payload.records) ||
      !Array.isArray(payload.history) || payload.history.length > 100) throw new Error('Invalid sync exchange');
  if (payload.paired) manager.applyLocalSyncRecords(payload.records);
  else if (payload.records.length) throw new Error('Unpaired device sent local settings');
  manager.mergeSyncedHistory(payload.history);
  return {
    records: manager.settings.localSync.records,
    history: pageHistory(manager.items, payload.historyCursor),
    alerts: pageAlerts(manager, payload.alertCursor),
  };
}

module.exports = { pageHistory, recordAlert, pageAlerts, exchangeDesktop };
