'use strict';
/**
 * Store with the same synchronous interface as core/store.js but backed by the
 * Web Storage API — this is what an Android WebView / Capacitor build uses.
 * Values are sharded so a 600-item feed never serialises in one hit.
 */
const PREFIX = 'yachan:';

class WebStore {
  constructor({ prefix = PREFIX, backend } = {}) {
    this.k = prefix;
    // localStorage in a WebView; injectable for tests
    this.ls =
      backend ||
      (typeof localStorage !== 'undefined' ? localStorage : null) ||
      (() => {
        const mem = new Map();
        return {
          getItem: (k) => (mem.has(k) ? mem.get(k) : null),
          setItem: (k, v) => mem.set(k, String(v)),
          removeItem: (k) => mem.delete(k),
        };
      })();
    this.flushTimer = null;
    this.pending = {};
    this.CHUNK = 200 * 1024; // stay under WebView per-entry limits
  }

  read(key, fallback) {
    try {
      const raw = this.ls.getItem(this.k + key);
      return raw ? JSON.parse(raw) : structuredClone(fallback);
    } catch {
      return structuredClone(fallback);
    }
  }

  write(key, value) {
    this.pending[key] = value;
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.flushNow();
      }, 600);
      if (this.flushTimer.unref) this.flushTimer.unref();
    }
  }

  writeNow(key, value, strict = false) {
    try {
      const json = JSON.stringify(value);
      this.rm(key);
      if (json.length <= this.CHUNK) {
        this.ls.setItem(this.k + key, json);
        return;
      }
      const parts = Math.ceil(json.length / this.CHUNK);
      for (let i = 0; i < parts; i++)
        this.ls.setItem(`${this.k + key}:${i}`, json.slice(i * this.CHUNK, (i + 1) * this.CHUNK));
      this.ls.setItem(this.k + key + ':n', String(parts));
    } catch (e) {
      console.warn('webStore write failed', key, e.message); // quota etc
      if (strict) throw e;
    }
  }

  flushNow() {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    const p = this.pending;
    this.pending = {};
    for (const [k, v] of Object.entries(p)) this.writeNow(k, v);
  }

  rm(key) {
    try {
      this.ls.removeItem(this.k + key);
      const n = Number(this.ls.getItem(this.k + key + ':n') || 0);
      for (let i = 0; i < Math.max(n, 32); i++) this.ls.removeItem(`${this.k + key}:${i}`);
      this.ls.removeItem(this.k + key + ':n');
    } catch {}
  }

  readAssembled(key, fallback) {
    try {
      const direct = this.ls.getItem(this.k + key);
      if (direct) return JSON.parse(direct);
      const n = Number(this.ls.getItem(this.k + key + ':n') || 0);
      if (!n) return structuredClone(fallback);
      let s = '';
      for (let i = 0; i < n; i++) s += this.ls.getItem(`${this.k + key}:${i}`) || '';
      return JSON.parse(s);
    } catch {
      return structuredClone(fallback);
    }
  }

  loadSettings() {
    return this.readAssembled('settings', {});
  }
  saveSettings(o) {
    this.write('settings', o);
  }
  replaceSettings(o) {
    const json = JSON.stringify(o);
    this.ls.setItem(this.k + 'settings', json);
    delete this.pending.settings;
  }
  loadState() {
    return this.readAssembled('state', { __seen__: {} });
  }
  saveState(o) {
    this.write('state', o);
  }
  loadItems() {
    return this.readAssembled('items', []);
  }
  saveItems(o) {
    this.write('items', o);
  }
  replaceItems(items) {
    this.replace('items', items);
  }
  replaceState(state) {
    this.replace('state', state);
  }
  replace(key, value) {
    const previous = key === 'items' ? this.loadItems() : this.loadState();
    const label = key === 'items' ? 'Items' : 'State';
    try {
      this.writeNow(key, value, true);
    } catch (e) {
      try {
        this.writeNow(key, previous, true);
      } catch (restoreError) {
        throw new Error(`${label} write failed: ${e.message}; restore failed: ${restoreError.message}`);
      }
      throw e;
    }
    delete this.pending[key];
  }
  touch(kind, payload) {
    if (kind === 'settings') return this.saveSettings(payload);
    if (kind === 'items') return this.write('items', payload);
    return this.write('state', payload);
  }
  usage() {
    let bytes = 0;
    for (let i = 0; i < this.ls.length; i++) {
      const k = this.ls.key(i);
      if (k && k.startsWith(this.k)) bytes += (this.ls.getItem(k) || '').length;
    }
    return bytes;
  }
}

module.exports = { WebStore, PREFIX };
