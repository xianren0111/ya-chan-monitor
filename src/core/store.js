'use strict';
/**
 * Tiny JSON file store with atomic writes. Three buckets:
 *  settings.json  -> user config
 *  state.json     -> adapter cursors, seen ids, live-session bookkeeping
 *  items.json     -> merged feed (ring buffer, newest first)
 *
 * Integrity layer: every load records what happened (this.integrity), a damaged
 * file self-repairs from the rolling .bak1/.bak2 backups, an unrecoverable file
 * is quarantined as .corrupt-<epochMs> before anything overwrites it, and
 * shrinking writes force a backup so a half-broken save can never silently
 * wipe the archive.
 */
const fs = require('fs');
const path = require('path');

const KINDS = ['settings', 'state', 'items'];
const DEFAULT_BACKUP_INTERVAL = 5 * 60 * 1000; // per-kind backup rate limit (disk wear)

function countOf(v) {
  if (Array.isArray(v)) return v.length;
  if (v && typeof v === 'object') return Object.keys(v).length;
  return null;
}

class Store {
  constructor(dir, opts = {}) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.paths = {
      settings: path.join(dir, 'settings.json'),
      state: path.join(dir, 'state.json'),
      items: path.join(dir, 'items.json'),
    };
    this.flushTimer = null;
    this.pending = new Set();
    this.backupIntervalMs = Number.isFinite(opts.backupIntervalMs)
      ? opts.backupIntervalMs
      : DEFAULT_BACKUP_INTERVAL;
    this.lastBackupAt = {}; // kind -> tsMs
    this.corruptionSeen = false; // true once any load needed a backup or the fallback
    this.lastShrink = null; // {kind, before, after, at} of the last <30% trim
    this.lastWriteError = null; // {kind, file, code, message, at} of the last failed write
    this.integrity = { lastShrinkGuard: null };
    for (const k of KINDS) {
      this.integrity[k] = { ok: true, source: 'missing', error: null, mtime: null, size: 0 };
    }
  }

  kindFor(file) {
    for (const k of KINDS) if (this.paths[k] === file) return k;
    return path.basename(file).replace(/\.json$/, '');
  }

  /**
   * Load + parse `file`, recording the outcome on this.integrity[kind].
   * source: 'file' | 'backup' | 'fallback-empty' | 'missing'.
   * Never throws; damaged bytes are preserved, never silently overwritten.
   */
  read(file, fallback, kind) {
    kind = kind || this.kindFor(file);
    const rec = { ok: true, source: 'missing', error: null, mtime: null, size: 0 };
    this.integrity[kind] = rec;
    let st = null;
    try {
      st = fs.statSync(file);
    } catch { /* no file yet */ }
    if (st) {
      rec.size = st.size;
      rec.mtime = st.mtimeMs;
      try {
        const val = JSON.parse(fs.readFileSync(file, 'utf8'));
        rec.source = 'file';
        return val;
      } catch (e) {
        rec.ok = false;
        rec.error = e.message;
      }
      // main file damaged -> repair from the newest readable backup
      for (const suffix of ['.bak1', '.bak2']) {
        try {
          const val = JSON.parse(fs.readFileSync(file + suffix, 'utf8'));
          rec.source = 'backup';
          this.corruptionSeen = true;
          return val;
        } catch { /* try the next generation */ }
      }
      // nothing parses: keep the forensic bytes, hand back the empty fallback
      rec.source = 'fallback-empty';
      this.corruptionSeen = true;
      this.quarantine(file);
      return structuredClone(fallback);
    }
    // main file absent, but a backup may still hold the archive
    for (const suffix of ['.bak1', '.bak2']) {
      try {
        const val = JSON.parse(fs.readFileSync(file + suffix, 'utf8'));
        rec.source = 'backup';
        this.corruptionSeen = true;
        return val;
      } catch { /* keep looking */ }
    }
    return structuredClone(fallback);
  }

  /** Move a destroyed file aside once, so a later save cannot lose the evidence. */
  quarantine(file) {
    const dst = file + '.corrupt-' + Date.now();
    try {
      fs.renameSync(file, dst);
      return dst;
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'EEXIST') {
        console.error('[store] quarantine failed', file, e.message);
      }
      return null;
    }
  }

  /**
   * Decide whether to snapshot the current (valid) content before replacing it.
   * Rate-limited per kind, but a dangerous shrink always forces a backup.
   */
  preWriteBackup(file, kind, json, newData) {
    let st = null;
    try { st = fs.statSync(file); } catch { return; } // no previous file -> nothing to back up
    let oldObj = null;
    try { oldObj = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; } // damaged bytes are not worth a backup slot
    const oldSize = st.size;
    const newSize = Buffer.byteLength(json);
    const oCount = countOf(oldObj);
    const nCount = countOf(newData);
    const sizeShrink = newSize !== oldSize && newSize < oldSize * 0.6; // archive wipe by payload size
    const countShrink = (kind === 'items' || kind === 'state')
      && oCount !== null && nCount !== null && oCount > 0
      && nCount < oCount * 0.3; // legitimate trim: still record, never block
    const now = Date.now();
    // a file nobody ever backed up falls back to its own mtime as the baseline
    const baseline = this.lastBackupAt[kind] !== undefined ? this.lastBackupAt[kind] : st.mtimeMs;
    // The interval only throttles REDUNDANT copies. A usable recovery point must
    // exist at all times: without this, a fresh store that is written twice inside
    // one interval keeps no backup, and a truncation in that window destroys the
    // archive (measured: load=0 after corrupting items.json with no .bak1 present).
    const usable = this.hasUsableBackup(file);
    const due = !usable || this.backupIntervalMs <= 0 || now - baseline >= this.backupIntervalMs;
    if (!sizeShrink && !countShrink && !due) return;
    if (!this.rotateBackup(file)) return;
    this.lastBackupAt[kind] = now;
    if (sizeShrink) this.integrity.lastShrinkGuard = { kind, oldSize, newSize, at: now };
    if (countShrink) this.lastShrink = { kind, before: oCount, after: nCount, at: now };
  }

  /** true when some backup of this file still parses, i.e. recovery is possible */
  hasUsableBackup(file) {
    for (const suffix of ['.bak1', '.bak2']) {
      try {
        JSON.parse(fs.readFileSync(file + suffix, 'utf8'));
        return true;
      } catch { /* missing or damaged: try the older generation */ }
    }
    return false;
  }

  /**
   * Guarantee a recovery point exists AFTER a write, not only before the next one.
   * A brand-new store may be written exactly once and then sit untouched, so a
   * truncation in that window had nothing to fall back to (measured: an
   * after-one-write archive loading as 0 rows). One extra copy per flush, only when
   * no valid backup exists yet.
   */
  ensureRecoveryPoint(file, kind) {
    try {
      if (this.hasUsableBackup(file)) return false;
      fs.copyFileSync(file, file + '.bak1');
      this.lastBackupAt[kind] = Date.now();
      return true;
    } catch {
      return false; // a backup must never fail a save that already succeeded
    }
  }

  /** .bak1 -> .bak2, snapshot current -> .bak1, drop anything older than .bak2. */
  rotateBackup(file) {
    try {
      const doomed = fs.readdirSync(this.dir)
        .filter((n) => /\.json\.bak\d+$/.test(n) && !/\.json\.bak[12]$/.test(n))
        .map((n) => path.join(this.dir, n));
      for (const f of doomed) { try { fs.rmSync(f, { force: true }); } catch { /* best effort */ } }
    } catch { /* dir vanished */ }
    const b1 = file + '.bak1';
    const b2 = file + '.bak2';
    try {
      if (fs.existsSync(b1)) fs.renameSync(b1, b2);
      fs.copyFileSync(file, b1);
      return true;
    } catch (e) {
      console.error('[store] backup failed', file, e.message);
      return false;
    }
  }

  /**
   * Atomic save: temp file + fsync + rename. Keeps the old file on ENOSPC and
   * never leaves a .tmp behind. `kind` only drives backup bookkeeping.
   */
  writeAtomic(file, data, kind) {
    kind = kind || this.kindFor(file);
    let json;
    try {
      json = JSON.stringify(data);
    } catch (e) {
      this.lastWriteError = { kind, file, code: e.code || null, message: e.message, at: Date.now() };
      console.error('[store] serialize failed', file, e.message);
      return;
    }
    try {
      this.preWriteBackup(file, kind, json, data);
    } catch (e) {
      console.error('[store] backup pass failed', file, e.message);
    }
    const tmp = file + '.tmp';
    try {
      fs.writeFileSync(tmp, json);
    } catch (e) {
      this.lastWriteError = { kind, file, code: e.code || null, message: e.message, at: Date.now() };
      try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to clean */ }
      if (e.code === 'ENOSPC') {
        console.warn('[store] disk full, kept old file', file);
        return; // old archive stays intact, caller sees lastWriteError
      }
      console.error('[store] write failed', file, e.message);
      return;
    }
    try {
      // harden the temp file before renaming it into place (best effort)
      const fd = fs.openSync(tmp, 'r');
      try { fs.fsyncSync(fd); } catch { /* fsync unsupported here */ }
      fs.closeSync(fd);
    } catch { /* open failed: rename anyway */ }
    try {
      fs.renameSync(tmp, file);
      this.lastWriteError = null;
      this.ensureRecoveryPoint(file, kind);
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to clean */ }
      this.lastWriteError = { kind, file, code: e.code || null, message: e.message, at: Date.now() };
      console.error('[store] write failed', file, e.message);
    }
  }

  loadSettings() {
    return this.read(this.paths.settings, {}, 'settings');
  }
  saveSettings(obj) {
    this.writeAtomic(this.paths.settings, obj, 'settings');
  }

  replaceSettings(obj) {
    this.saveSettings(obj);
    if (this.lastWriteError) throw new Error(`Settings write failed: ${this.lastWriteError.message}`);
  }

  /** state = { [sourceKey]: {...}, __seen__: {itemId: tsMs} } */
  loadState() {
    return this.read(this.paths.state, { __seen__: {} }, 'state');
  }
  saveState(s) {
    this.writeAtomic(this.paths.state, s, 'state');
  }

  loadItems() {
    return this.read(this.paths.items, [], 'items');
  }
  saveItems(list) {
    this.writeAtomic(this.paths.items, list, 'items');
  }

  replaceItems(list) {
    this.saveItems(list);
    if (this.lastWriteError) throw new Error(`Items write failed: ${this.lastWriteError.message}`);
    this.itemsCache = null;
  }

  replaceState(state) {
    this.saveState(state);
    if (this.lastWriteError) throw new Error(`State write failed: ${this.lastWriteError.message}`);
    this.stateCache = null;
  }

  /** Plain JSON-serialisable snapshot, cheap enough for an IPC handler. */
  integrityReport() {
    const files = KINDS.map((k) => {
      const r = this.integrity[k] || { ok: true, source: 'missing', error: null, mtime: null, size: 0 };
      return { kind: k, path: this.paths[k], size: r.size, mtime: r.mtime, source: r.source, error: r.error };
    });
    const backups = [];
    const corruptFiles = [];
    try {
      for (const n of fs.readdirSync(this.dir)) {
        if (/\.json\.bak[12]$/.test(n)) backups.push(n);
        else if (/\.json\.corrupt-\d+$/.test(n)) corruptFiles.push(n);
      }
    } catch { /* dir unreadable: report what we know */ }
    const ok = files.every((f) => f.source === 'file' || f.source === 'missing');
    return {
      ok,
      files,
      backups,
      recovered: this.corruptionSeen,
      lastShrink: this.lastShrink || null,
      corruptFiles,
    };
  }

  /** Debounced save so a burst of new items writes once. */
  touch(kind, payload) {
    if (kind === 'settings') return this.saveSettings(payload);
    if (kind === 'items') {
      this.itemsCache = payload;
    } else {
      this.stateCache = payload;
    }
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (this.itemsCache) {
        this.saveItems(this.itemsCache);
        this.itemsCache = null;
      }
      if (this.stateCache) {
        this.saveState(this.stateCache);
        this.stateCache = null;
      }
    }, 800);
    if (this.flushTimer.unref) this.flushTimer.unref();
  }

  flushNow() {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (this.itemsCache) {
      this.saveItems(this.itemsCache);
      this.itemsCache = null;
    }
    if (this.stateCache) {
      this.saveState(this.stateCache);
      this.stateCache = null;
    }
  }
}

module.exports = { Store };
