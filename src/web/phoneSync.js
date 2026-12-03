'use strict';

const { exchangeWithDesktop } = require('../core/lanSyncClient');
const { pageHistory } = require('../core/syncExchange');

class PhoneSync {
  constructor({ manager, transport, connected, disconnected, alert, changed, log }) {
    this.manager = manager;
    this.transport = transport;
    this.connected = connected;
    this.disconnected = disconnected;
    this.alert = alert;
    this.changed = changed;
    this.log = log;
    this.running = false;
    this.generation = 0;
    this.timer = null;
    this.inFlight = null;
    this.outCursor = null;
    this.inCursor = null;
    this.status = { connected: false, error: '', lastSync: 0 };
  }

  async start() {
    if (this.running) return;
    this.running = true;
    const generation = ++this.generation;
    const loop = async () => {
      await this.runOnce();
      if (this.running && generation === this.generation) this.timer = setTimeout(loop, 10000);
    };
    await loop();
  }

  runOnce() {
    if (!this.running) throw new Error('Local sync is not running');
    if (this.inFlight) return this.inFlight;
    const task = this.exchange(this.generation);
    this.inFlight = task.finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  stop() {
    this.running = false;
    this.generation++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  async exchange(generation) {
    let authenticated = false;
    try {
      const sync = this.manager.settings.localSync;
      if (!sync || !sync.enabled || sync.role !== 'phone') throw new Error('Phone pairing is not configured');
      const history = pageHistory(this.manager.items, this.outCursor);
      const cursor = this.manager.state.localSyncCursor;
      const result = await exchangeWithDesktop(this.transport, sync.code, {
        paired: sync.paired,
        records: sync.paired ? sync.records : [],
        history: history.items,
        historyCursor: this.inCursor,
        alertCursor: Number.isSafeInteger(cursor) ? cursor : null,
      });
      if (!this.running || generation !== this.generation) return;
      authenticated = true;
      this.connected();
      this.status.connected = true;
      if (!result || !Array.isArray(result.records) || !result.history || !Array.isArray(result.history.items) ||
          !(result.history.next === null || typeof result.history.next === 'string') ||
          !result.alerts || !Array.isArray(result.alerts.entries) || !Number.isSafeInteger(result.alerts.cursor) ||
          typeof result.alerts.gap !== 'boolean' || typeof result.alerts.more !== 'boolean') throw new Error('Invalid desktop sync data');
      const before = this.manager.settings;
      this.manager.applyLocalSyncRecords(result.records);
      if (before !== this.manager.settings) this.changed();
      for (const entry of result.alerts.entries) {
        if (!entry || !Number.isSafeInteger(entry.seq) || !entry.item || typeof entry.item.id !== 'string') throw new Error('Invalid synced alert');
        this.manager.mergeSyncedHistory([entry.item]);
        if (!(this.manager.state.localSyncNotified || {})[entry.item.id]) {
          await this.alert(entry.item);
          if (!this.running || generation !== this.generation) return;
        }
        const notified = { ...(this.manager.state.localSyncNotified || {}), [entry.item.id]: Date.now() };
        const keys = Object.keys(notified);
        for (const key of keys.slice(0, Math.max(0, keys.length - 1000))) delete notified[key];
        const updates = { localSyncCursor: entry.seq, localSyncNotified: notified };
        if (entry.item.kind === 'live_start' && ['bilibiliLive', 'twitch'].includes(entry.item.source)) {
          const key = `${entry.item.source}Alerts`;
          updates[key] = { ...(this.manager.state[key] || {}), [entry.item.accountId]: entry.item.id };
        }
        this.manager.store.replaceState({ ...this.manager.state, ...updates });
        Object.assign(this.manager.state, updates);
      }
      this.manager.store.replaceState({ ...this.manager.state, localSyncCursor: result.alerts.cursor });
      this.manager.state.localSyncCursor = result.alerts.cursor;
      if (!result.alerts.more) {
        this.manager.mergeSyncedHistory(result.history.items);
        this.inCursor = result.history.next;
      }
      this.outCursor = history.next;
      if (result.alerts.gap) {
        this.status.warning = 'Some alerts expired while the phone was offline; history is still being synchronized.';
        this.log(`Local sync: ${this.status.warning}`, 'error');
      }
      this.status.error = '';
      this.status.lastSync = Date.now();
    } catch (error) {
      if (!this.running || generation !== this.generation) return;
      if (!authenticated && error.authenticated) {
        authenticated = true;
        this.connected();
        this.status.connected = true;
      }
      if (!authenticated) {
        this.status.connected = false;
        this.disconnected();
      }
      this.status.error = error.message;
      this.log(`Local sync: ${error.message}`, 'error');
    }
  }
}

module.exports = { PhoneSync };
