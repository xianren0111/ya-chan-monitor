'use strict';
/**
 * Monitoring engine: runs each adapter on its own timer, de-duplicates items,
 * persists everything through Store, and emits events for the UI + notifier.
 * Electron-free on purpose (works headless / in the CLI probe).
 */
const { normalize } = require('./config');
// Node-only and lazy: a WebView build injects its own store and never loads this
const nodeStore = () => require('./store').Store;
const { makeItem } = require('./item');
const { nextWindow, oldestTs, windowStatus, needsWindowFill, fetchedFrontier } = require('./history');
const { resolveAccount } = require('./talent');
const { logText } = require('./util');

const DAY_MS = 86400000;
const BILIBILI_SOURCES = ['bilibiliDynamic', 'bilibiliLive'];
const BILIBILI_CONCURRENCY = 3;

/** tiny non-crypto digest, enough to recognise our own clipboard writes */
function hashText(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return String(h >>> 0) + ':' + str.length;
}

/**
 * Per-account keys that act as *incremental cursors*. A forced resync deletes
 * these so every adapter re-fetches a full window instead of only what changed
 * since the last poll. Identity keys (channelId / userId / wbiKey / buvid) and
 * the live-session machine (live / liveVideoId / startedAt / liveStartSig) are
 * deliberately NOT here: clearing those would make an ongoing stream look like a
 * brand-new 开播 and fire a duplicate alert.
 */
const CURSOR_KEYS = [
  'sinceId', // twitter API v2
  'lastId',
  'maxId',
  'offset', // bilibili dynamic
  'historyOffset', // bilibili backfill cursor (must not be the poll cursor)
  'historyPage',
  'latestOffset',
  'feedHasMore',
  'page',
  'pageCursor',
  'historyToken', // innertube / api continuation
  'historyCursor', // graphql cursor
  'historySeen',
  'historyOlderThan',
  'postsToken', // youtube community posts
  'postsSeen',
  'lastMsgId', // qq channels
  'coveredFromTs', // backfill frontier
  'windowFrontierTs',
  'windowCoveredAt',
  'windowDaysApplied',
  'seen', // adapter-level dedupe map
];

/** how deep one resync may page per account (safety cap, not a coverage promise) */
const RESYNC_MAX_PAGES = 12;


/**
 * Accept-list for clipboard capture: explicit user keywords win, otherwise every
 * identity word of every monitored talent — talent name, its romanised/short
 * forms, its X handles, its B站 uid/room, and the QQ groups the user attached
 * to that talent (qqGroups on the row, or match[] on the derived account).
 */
function buildClipKeywords(m, cfg) {
  if (cfg.clipKeywords && cfg.clipKeywords.length) return cfg.clipKeywords.filter(Boolean);
  const words = new Set();
  for (const t of m.settings.talents.filter((x) => x.enabled !== false)) {
    (t.qqGroups || []).forEach((g) => words.add(String(g).toLowerCase()));
    String(t.name || '')
      .split(/[\s/·()（）-]+/)
      .forEach((p) => p.trim().length >= 2 && words.add(p.toLowerCase()));
    (t.xHandles || []).forEach((h) => words.add(String(h).toLowerCase()));
    if (t.biliUid) words.add(String(t.biliUid));
    if (t.biliRoom) words.add(String(t.biliRoom));
  }
  for (const a of cfg.accounts || []) (a.match || []).forEach((g) => words.add(String(g).toLowerCase()));
  return [...words];
}

const ADAPTERS = [
  require('../adapters/twitter'),
  require('../adapters/bilibiliDynamic'),
  require('../adapters/bilibiliLive'),
  require('../adapters/youtube'),
  require('../adapters/twitch'),
  require('../adapters/qqChannel'),
  require('../adapters/missevan'),
];

class Manager {
  constructor({ dir, browser, onEvent, logger, store, http, forwarder }) {
    if (!store && !dir) throw new Error('Manager needs a store or a data dir');
    this.store = store || new (nodeStore())(dir);
    this.http = http || require('./util').http;
    if (forwarder) this.forwarder = forwarder;
    this.settings = normalize(this.store.loadSettings());
    this.state = this.store.loadState();
    this.items = this.store.loadItems();
    this.browser = browser || { available: false, read: async () => ({ error: 'no browser session' }) };
    this.onEvent = onEvent || (() => {});
    this.logBuffer = [];
    this.timers = new Map();
    this.cleanupTimer = null;
    this.running = new Set();
    this.active = new Map();
    this.syncSuspended = false;
    this.syncGeneration = 0;
    this.resyncing = new Set(); // sources currently being force-synced
    this.resyncJobs = new Set();
    this.bilibiliPool = { active: 0, dynamic: 0, queue: [] };
    this.bootAt = Date.now();
    this.statuses = {};
    // nothing else: set by the host (desktop / headless / webview)
    this.external = {}; // live runtime info injected by the host (qq bridge, etc.)
    this.runtime = { bilibiliCookies: '', twitterAuth: null }; // captured by the browser session
    for (const a of ADAPTERS) this.statuses[a.source] = { source: a.source, label: a.label, icon: a.icon, ok: null, detail: '未检查', hint: '', ts: 0, next: 0, strategy: '' };
  }

  log(msg, level = 'info') {
    msg = logText(msg);
    const line = { ts: Date.now(), level, msg };
    this.logBuffer.push(line);
    if (this.logBuffer.length > 300) this.logBuffer.shift();
    this.onEvent('log', line);
    if (level === 'error') console.error('[monitor]', msg);
    else console.log('[monitor]', msg);
  }

  getSettings() {
    return this.settings;
  }

  /* ------------------------------ settings ------------------------------ */
  saveSettings(patch) {
    const { applyEdits } = require('./config');
    return this.commitSettings(applyEdits(this.settings, patch));
  }

  replaceSettings(settings) {
    return this.commitSettings(normalize(settings));
  }

  removeTalent(key) {
    if (!this.settings.talents.some((person) => person.key === key)) {
      throw new Error('未找到该监控人员');
    }
    const settings = structuredClone(this.settings);
    settings.talents = settings.talents.filter((person) => person.key !== key);
    settings.talentsComplete = true;
    const derived = require('./talent').deriveAccounts(settings.talents);
    for (const source of ['twitter', 'bilibiliDynamic', 'bilibiliLive', 'youtube', 'twitch', 'qq', 'missevan']) {
      const retainedKeys = new Set(derived[source].map((account) => String(account.key)));
      settings[source].accounts = settings[source].accounts.filter(
        (account) => account.talent !== key || retainedKeys.has(String(account.key))
      );
    }
    settings.bilibiliLive.rooms = settings.bilibiliLive.accounts;
    return this.replaceSettings(settings);
  }

  commitSettings(settings) {
    const sync = this.settings.localSync;
    if (sync && sync.enabled) {
      settings.localSync = { ...sync };
      if (sync.paired) {
        const { recordChanges } = require('./syncRecords');
        const { settingsValues } = require('./syncSettings');
        settings.localSync.records = recordChanges(sync.records, settingsValues(settings), sync.deviceId);
      }
      return this.commitSyncedSettings(settings);
    }
    this.settings = settings;
    this.store.saveSettings(this.settings);
    this.log('Settings saved');
    this.reschedule();
    return this.settings;
  }

  commitSyncedSettings(settings, reschedule = true) {
    if (typeof this.store.replaceSettings !== 'function') throw new Error('Persistent local sync storage is unavailable');
    this.store.replaceSettings(settings);
    this.settings = settings;
    this.log('Settings saved');
    if (reschedule) this.reschedule();
    return this.settings;
  }

  configureLocalSync(role, code, deviceId) {
    if (!['desktop', 'phone'].includes(role) || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(code || '') ||
        !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(deviceId || '')) throw new Error('Invalid local sync configuration');
    if (this.settings.localSync && this.settings.localSync.enabled) throw new Error('Local sync is already configured');
    const next = structuredClone(this.settings);
    const paired = role === 'desktop';
    const { recordChanges } = require('./syncRecords');
    const { settingsValues } = require('./syncSettings');
    next.localSync = {
      enabled: true, role, code, deviceId, paired,
      records: paired ? recordChanges([], settingsValues(next), deviceId) : [],
    };
    return this.commitSyncedSettings(next);
  }

  applyLocalSyncRecords(incoming) {
    const sync = this.settings.localSync;
    if (!sync || !sync.enabled) throw new Error('Local sync is not configured');
    const { mergeRecords, recordChanges } = require('./syncRecords');
    const { applySettingsRecords, settingsValues } = require('./syncSettings');
    const merged = mergeRecords(sync.paired ? sync.records : [], incoming);
    const next = applySettingsRecords(this.settings, merged);
    next.localSync = { ...sync, paired: true, records: recordChanges(merged, settingsValues(next), sync.deviceId) };
    if (sync.paired && JSON.stringify(next.localSync.records) === JSON.stringify(sync.records)) return this.settings;
    const changed = JSON.stringify(settingsValues(next)) !== JSON.stringify(settingsValues(this.settings));
    return this.commitSyncedSettings(next, changed);
  }

  disableLocalSync() {
    const next = structuredClone(this.settings);
    delete next.localSync;
    return this.commitSyncedSettings(next, false);
  }

  claimLocalSyncRequest(id, expires, now = Date.now()) {
    if (!/^[A-Za-z0-9_-]{22}$/.test(id || '') || !Number.isSafeInteger(expires) ||
        !Number.isSafeInteger(now) || expires <= now) throw new Error('Invalid sync request claim');
    const previous = this.state.localSyncRequests;
    if (previous !== undefined && (!previous || typeof previous !== 'object' || Array.isArray(previous))) {
      throw new Error('Invalid sync replay state');
    }
    const requests = {};
    for (const [key, until] of Object.entries(previous || {})) {
      if (!/^[A-Za-z0-9_-]{22}$/.test(key) || !Number.isSafeInteger(until)) throw new Error('Invalid sync replay state');
      if (until > now) requests[key] = until;
    }
    if (Object.prototype.hasOwnProperty.call(requests, id)) throw new Error('Replayed sync request');
    if (Object.keys(requests).length >= 10000) throw new Error('Sync request limit reached');
    requests[id] = expires;
    if (typeof this.store.replaceState !== 'function') throw new Error('Persistent local sync storage is unavailable');
    this.store.replaceState({ ...this.state, localSyncRequests: requests });
    this.state.localSyncRequests = requests;
  }

  /* ------------------------------ lifecycle ----------------------------- */
  /**
   * Backfill the `talent` key on stored rows that predate tagging, by matching the row's
   * accountId against the accounts derived from the monitored people. Rows that still
   * cannot be matched keep an empty talent and the UI falls back to the account label.
   */
  /**
   * Undo cross-channel duplication. Before v1.6.7 every YouTube account polled ONE channel,
   * so the same video was archived several times under different people (the user saw the
   * same stream title on people who were not streaming at all). A row can only belong to the
   * account that actually published it, so for a repeated native id we keep a row whose
   * accountId matches the owning account when we can tell, otherwise the oldest copy, and
   * drop the rest.
   */
  dedupeCrossChannel() {
    const byKey = new Map();
    for (const it of this.items) {
      if (!it || !it.nativeId) continue;
      // only feed-backed sources can duplicate one post across accounts; QQ rows are
      // per-message and legitimately share ids across conversations
      if (it.source === 'qq' || it.source === 'missevan') continue;
      const k = `${it.source}:${it.nativeId}`;
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(it);
    }
    const drop = new Set();
    for (const [k, rows] of byKey) {
      if (rows.length < 2) continue;
      // the source that has a distinct monitored account winning the race is the owner:
      // keep the copy whose accountId equals the row's own account label channel when the
      // talent table says so, else keep the earliest stored copy (the real publication)
      const owners = rows.filter((r) => r.talent && this._talentOwns(r.source, r.talent, r.accountId));
      const keep = owners[0] || rows[0];
      for (const r of rows) if (r !== keep) drop.add(r.id);
    }
    if (!drop.size) return { removed: 0 };
    this.items = this.items.filter((i) => !drop.has(i.id));
    const seen = this.state.seen || {};
    for (const id of drop) delete seen[id];
    this.store.touch('items', this.savedItems());
    this.store.touch('state', this.state);
    this.log(`Removed ${drop.size} duplicate items attributed to multiple accounts`);
    return { removed: drop.size };
  }

  /** newest archived image, used by 发送测试消息 so the photo path is really exercised */
  latestImage() {
    for (const it of this.items) {
      const u = (it.images || [])[0];
      if (u && /^https?:\/\//i.test(u)) return u;
    }
    return '';
  }

  /** a recent item shaped into an alert, so the test message looks like a real card */
  sampleAlert() {
    const it = this.items.find((x) => (x.images || [])[0] && x.url) || this.items[0];
    if (!it) return null;
    const t = (this.settings.talents || []).find((x) => x && x.key === it.talent);
    return {
      kind: it.kind,
      source: it.source,
      accountId: it.accountId,
      roomId: (it.extra || {}).roomId || (it.source === 'bilibiliLive' ? it.accountId : ''),
      handle: (it.extra || {}).handle || (it.extra || {}).channelId || '',
      online: (it.metrics || {}).online || 0,
      text: it.text || '',
      emoji: it.kind === 'live_end' ? '⏹' : it.kind === 'live_start' ? '🔴' : '📝',
      name: (t && t.name) || String(it.accountLabel || '').split(' · ')[0] || it.accountLabel,
      title: it.title || '',
      image: (it.images || [])[0] || '',
      avatar: this.alertAvatar(it),
      ts: it.ts,
      extra: { emojis: (it.extra || {}).emojis, timeUnknown: (it.extra || {}).timeUnknown, tsApprox: (it.extra || {}).tsApprox },
      startTs: (it.extra || {}).startTs || 0,
      scheduledStartTs: (it.extra || {}).scheduledStartTs || 0,
      endTs: (it.extra || {}).endTs || 0,
      durationMin: (it.extra || {}).durationMin || 0,
      url: it.url || '',
    };
  }

  /** does this talent's own configuration include that account id? */
  /**
   * Two monitored people pointing at the same channel means one of them is misconfigured
   * (that is how the same video appeared on people who never posted it) - say so once.
   */
  warnSharedChannels() {
    const derived = require('./talent').deriveAccounts(this.settings.talents || []);
    const seen = new Map();
    const dupes = [];
    for (const acc of (derived.youtube || []).concat(derived.bilibiliDynamic || [])) {
      const k = `${acc.mid || acc.channelId || acc.key}`;
      if (!k || k === 'undefined' || k === '0') continue;
      if (seen.has(k)) dupes.push(`${seen.get(k)} / ${acc.talent || acc.label} → ${k}`);
      else seen.set(k, acc.talent || acc.label);
    }
    if (dupes.length) this.log(`Multiple talents share the same account: ${dupes.join('; ')}. Check the monitored UID / channel ID`, 'warn');
    return { dupes };
  }

    _talentOwns(source, talentKey, accountId) {
    const t = (this.settings.talents || []).find((x) => x && x.key === talentKey);
    if (!t) return false;
    const id = String(accountId || '');
    const derived = require('./talent').deriveAccounts([t]) || {};
    const list = derived[source] || [];
    return list.some((a) => String(a.key) === id || String(a.mid || '') === id || String(a.roomId || '') === id);
  }

  reattributeTalents() {
    const map = new Map();
    const derived = require('./talent').deriveAccounts(this.settings.talents || []);
    for (const [source, list] of Object.entries(derived || {})) {
      for (const acc of list || []) {
        if (!acc.talent) continue;
        map.set(`${source}:${acc.key}`, acc.talent);
        if (acc.mid) map.set(`${source}:${acc.mid}`, acc.talent);
        if (acc.roomId) map.set(`${source}:${acc.roomId}`, acc.talent);
      }
    }
    let fixed = 0;
    for (const it of this.items) {
      if (it.talent) continue;
      const key = it.talent || map.get(`${it.source}:${it.accountId}`) || map.get(`${it.source}:${it.accountKey}`);
      if (key) {
        it.talent = key;
        fixed++;
      }
    }
    if (fixed) {
      this.store.touch('items', this.savedItems());
      this.log(`Assigned talent ownership to ${fixed} archived items`);
    }
    return { fixed };
  }

  start(options = {}) {
    this.log(`Monitoring started. Sources: ${this.enabledSources().join(', ') || '(all disabled)'}`);
    this.runDailyCleanup();
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.cleanupTimer = setInterval(() => this.runDailyCleanup(), 60000);
    if (this.cleanupTimer.unref) this.cleanupTimer.unref();
    this.reattributeTalents();
    this.dedupeCrossChannel();
    this.warnSharedChannels();
    this.reschedule();
    for (const s of this.enabledSources()) this.check(s, { initial: options.initial !== false });
  }

  stop() {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.cleanupTimer = null;
    for (const t of this.timers.values()) clearInterval(t);
    this.timers.clear();
    this.store.flushNow();
  }

  setSyncSuspended(suspended) {
    suspended = !!suspended;
    if (suspended === this.syncSuspended) return;
    this.syncSuspended = suspended;
    const generation = ++this.syncGeneration;
    if (suspended) {
      for (const key of Object.keys(this.state)) {
        if (ADAPTERS.some((adapter) => key.startsWith(`${adapter.source}:`))) {
          this.state[key] = structuredClone(this.state[key]);
        }
      }
      this.stop();
    } else {
      const pending = new Map(this.active);
      this.start({ initial: false });
      for (const [source, task] of pending) {
        Promise.resolve(task).finally(() => {
          if (!this.syncSuspended && this.syncGeneration === generation && this.cfgFor(source).enabled) {
            return this.check(source).catch((error) => this.log(`Failover check failed: ${error.message}`, 'error'));
          }
        }).catch((error) => this.log(`Previous check failed during failover: ${error.message}`, 'error'));
      }
    }
  }

  syncCheckCurrent(generation) {
    return !this.syncSuspended && this.syncGeneration === generation;
  }

  cfgFor(source) {
    return this.settings[source] || {};
  }

  enabledSources() {
    return ADAPTERS.filter((a) => {
      const c = this.cfgFor(a.source);
      return c.enabled && (a.kind === 'push' || (c.accounts || []).length);
    }).map((a) => a.source);
  }

  adapter(source) {
    return ADAPTERS.find((a) => a.source === source);
  }

  bilibiliSources() {
    const sources = BILIBILI_SOURCES.filter((source) => this.cfgFor(source).enabled);
    if (!sources.length) {
      const message = 'Enable Bilibili dynamic or live monitoring before checking this platform.';
      this.log(message, 'error');
      throw new Error(message);
    }
    return sources;
  }

  runPlatformTask(source, task) {
    if (!BILIBILI_SOURCES.includes(source)) return task();
    return new Promise((resolve, reject) => {
      this.bilibiliPool.queue.push({ source, task, resolve, reject });
      this.drainBilibiliQueue();
    });
  }

  drainBilibiliQueue() {
    const pool = this.bilibiliPool;
    while (pool.active < BILIBILI_CONCURRENCY && pool.queue.length) {
      const live = pool.queue.findIndex((job) => job.source === 'bilibiliLive');
      // Leave one slot available for live checks even during a long history sweep.
      const index = live >= 0 ? live : pool.dynamic < BILIBILI_CONCURRENCY - 1 ? 0 : -1;
      if (index < 0) break;
      const job = pool.queue.splice(index, 1)[0];
      pool.active++;
      if (job.source === 'bilibiliDynamic') pool.dynamic++;
      (async () => {
        try {
          job.resolve(await job.task());
        } catch (error) {
          job.reject(error);
        } finally {
          pool.active--;
          if (job.source === 'bilibiliDynamic') pool.dynamic--;
          this.drainBilibiliQueue();
        }
      })();
    }
  }

  /**
   * Remember text that THIS app wrote to the clipboard, so the QQ clipboard watcher
   * never ingests our own UI strings as if the user had copied a QQ message
   * (observed in the wild: a card label  やーちゃん · QQ 频道  came back as a 消息).
   */
  noteSelfCopy(text) {
    const v = String(text || '');
    if (!v) return { ok: false };
    this.selfCopies = this.selfCopies instanceof Map ? this.selfCopies : new Map();
    this.selfCopies.set(hashText(v), Date.now());
    const cutoff = Date.now() - 10 * 60000;
    for (const [k, at] of this.selfCopies) if (at < cutoff) this.selfCopies.delete(k);
    return { ok: true, tracked: this.selfCopies.size };
  }

  isSelfCopy(text) {
    if (!(this.selfCopies instanceof Map)) return false;
    const at = this.selfCopies.get(hashText(String(text || '')));
    return !!at && Date.now() - at < 10 * 60000;
  }

  /**
   * Are X credentials in play, and from where? `graphql:empty` in the sync table looked
   * like a login problem and was actually a parser gap, so the UI now states the cookie
   * presence explicitly instead of leaving the user to guess.
   */
  xAuth() {
    const cfg = this.settings.twitter || {};
    const live = this.runtime.twitterAuth || null;
    const auth = cfg.authCookie || (live && live.auth_token) || '';
    const ct0 = cfg.ct0 || (live && live.ct0) || '';
    return {
      hasCookies: !!(auth && ct0),
      hasBearer: !!cfg.bearer,
      from: auth ? (cfg.authCookie ? 'pasted' : 'browser') : 'none',
      // syndication is the anonymous fallback and gets 429 frequently; honour a cooldown
      cooldownUntil: (this.state.twitter && this.state.twitter.__429Until) || 0,
    };
  }

  /**
   * Are Bilibili login cookies actually in play? Needed because "I logged in" and the
   * engine *having* SESSDATA are different facts: the hidden browser session is per
   * partition and is not captured before the first page load, so a dynamic request can
   * silently run anonymously. The adapter turns this into a precise hint instead of a
   * generic 正常-with-no-rows.
   */
  bilibiliAuth() {
    const pasted = String(this.settings.browser?.bilibiliCookies || '');
    const live = String(this.runtime?.bilibiliCookies || '');
    const hasSessdata = /SESSDATA=/.test(pasted) || /SESSDATA=/.test(live);
    const hasJct = /bili_jct=/.test(pasted) || /bili_jct=/.test(live);
    return {
      hasSessdata,
      hasJct,
      from: hasSessdata ? (/SESSDATA=/.test(live) ? 'browser' : 'pasted') : pasted.trim() ? 'pasted-partial' : live.trim() ? 'browser-partial' : 'none',
      length: (pasted.length || 0) + (live.length || 0),
    };
  }

  reschedule() {
    for (const a of ADAPTERS) {
      const cfg = this.cfgFor(a.source);
      const old = this.timers.get(a.source);
      if (old) clearInterval(old);
      this.timers.delete(a.source);
      if (this.syncSuspended) continue;
      if (!cfg.enabled || !cfg.intervalMs || (!a.pushOnly && !(cfg.accounts || []).length)) continue;
      const jitter = Math.min(8000, Math.round(cfg.intervalMs * 0.1));
      const t = setInterval(
        () => this.check(a.source, { backoffAware: true }),
        Math.max(15000, cfg.intervalMs + Math.random() * jitter)
      );
      if (t.unref) t.unref();
      this.timers.set(a.source, t);
    }
  }

  stateFor(source, accountKey) {
    const k = `${source}:${accountKey}`;
    if (!this.state[k]) this.state[k] = {};
    return this.state[k];
  }

  /* ------------------------------- checking ----------------------------- */
  async check(source, opts = {}) {
    if (this.syncSuspended) return { skipped: 'desktop monitoring', items: [] };
    if (source === 'bilibili') {
      const results = await Promise.all(this.bilibiliSources().map((member) => this.check(member, opts)));
      return { source, items: results.flatMap((result) => result.items || []), results };
    }
    const a = this.adapter(source);
    if (!a) return { error: 'unknown source' };
    if (!a.pushOnly && !(this.cfgFor(source).accounts || []).length) {
      return { skipped: 'no accounts', items: [], status: this.statuses[source] };
    }
    // during a forced sync the cursors are intentionally empty: a regular poll
    // landing here would double-fetch and re-seed them halfway through the sweep
    if ((this.resyncing.has(source) || this.resyncJobs.has(source)) && !(a.kind === 'live')) {
      return { skipped: 'resync', items: [], status: this.statuses[source] };
    }
    // live rooms are exempt: waiting for a long 30-day sweep to finish would hold the
    // 开播 alert hostage for minutes, which is exactly the reported 12-minute delay
    if (source === 'all') return this.resyncAllOnly(opts);
    // a manual "check now" that lands mid-poll joins the running pass
    if (this.active.has(source)) return this.active.get(source);
    const run = this._check(source, a, opts);
    this.active.set(source, run);
    try {
      return await run;
    } finally {
      this.active.delete(source);
    }
  }

  async _check(source, a, opts = {}) {
    const generation = this.syncGeneration;
    const run = this.running;
    run.add(source);
    const cfg = this.cfgFor(source);
    const st = this.statuses[source];
    st.started = Date.now();
    st.running = true; // a slow pass (browser session) must not look like a stale result

    let collected = [];
    let aggregate = {};
    const per = [];
    const all = cfg.accounts && cfg.accounts.length ? cfg.accounts : [{ key: source, label: a.label, enabled: true }];
    // push sources (QQ bridge) fan in from one listener, so they run once and
    // attribute each message to its talent at ingest() time
    const accounts = a.pushOnly ? [all[0]] : all;
    try {
      const tasks = [];
      for (const account of accounts) {
        if (account.enabled === false) continue;
        const idx = tasks.length;
        tasks.push((async () => {
        const cfg2 = { ...cfg, account };
        // cookies the built-in browser picked up (after 设置→登录) upgrade the
        // cheap API strategies, so we do not need to render a page every poll
        if (source === 'twitter' && this.runtime.twitterAuth) {
          if (!cfg2.authCookie) cfg2.authCookie = this.runtime.twitterAuth.auth_token;
          if (!cfg2.ct0) cfg2.ct0 = this.runtime.twitterAuth.ct0;
        }
        const ctx = {
          source,
          cfg: cfg2,
          account,
          days: this.settings.general.backfillDays || 7, // 抓取深度跟着窗口走
          http: this.http,
          state: this.stateFor(source, account.key || 'default'),
          syncGeneration: generation,
          browser: this.browser,
          bilibiliCookies: [this.settings.browser.bilibiliCookies, this.runtime.bilibiliCookies].filter(Boolean).join('; '),
          bilibiliHasAuth: this.bilibiliAuth().hasSessdata,          xHasAuth: this.xAuth().hasCookies,
          qqBridge: this.external.qqBridge,
          gateway: this.external.gateway,
          clip: this.external.clip,
          log: (m) => this.log(`[${source}] ${m}`),
        };
        const entry = { key: account.key, label: account.label || account.key, talent: account.talent || null };
        try {
          let res = await this.runPlatformTask(source, () => this.syncCheckCurrent(generation) ? a.check(ctx) : null);
          if (!this.syncCheckCurrent(generation)) return;
          if (source === 'bilibiliLive' || source === 'twitch') res = this.withPendingLiveStart(res, source);
          if (account.talent) for (const it of res.items || []) it.talent = it.talent || account.talent;
        // 窗口过滤：常规轮询只收录最近 backfillDays 天内的内容；更早的只有用户
        // 主动点「载入更早」时才写入（loadOlder 走另一条路径，不受此限制）
        if (res.items && res.items.length) {
          const days = this.settings.general.backfillDays || 7;
          const floor = Date.now() - days * 86400000;
          const keep = [];
          let dropped = 0;
          for (const it of res.items) {
            const t = Number(it.ts) || 0;
            // 未知时间(=刚收到的)保留；明确早于窗口的丢弃
            const currentLive = (source === 'bilibiliLive' || source === 'twitch') && it.kind === 'live_start' && it.live && it.extra?.currentLive;
            if (t && t < floor && !it.extra?.timeUnknown && !currentLive) dropped++;
            else keep.push(it);
          }
          if (dropped) {
            entry.droppedOlder = dropped;
            this.log(`[${source}] Skipped ${dropped} newly fetched items older than the ${days}-day window; saved records unchanged (use "Load older" to retrieve them)`);
          }
          res = { ...res, items: keep };
        }
          if (source === 'bilibiliDynamic') {
            // Other accounts share a serial browser session and may take minutes.
            const fresh = this.accept(res.items || [], source, !!opts.initial);
            collected.push(...fresh);
            this.store.touch('items', this.savedItems());
            this.store.touch('state', this.state);
            this.publish(fresh);
          } else collected.push(...(res.items || []));
          aggregate = { ...aggregate, ...res };
          entry.ok = res.ok !== undefined ? !!res.ok : !res.tried && !res.error;
          entry.detail = res.detail || '';
          entry.hint = res.hint || '';
          entry.live = !!res.live;
          entry.count = (res.items || []).length;
        const accState = this.stateFor(source, account.key || 'default');
        const oldest = oldestTs(res.items || []);
        if (oldest && (!accState.coveredFromTs || oldest < accState.coveredFromTs)) accState.coveredFromTs = oldest;
        entry.hasMore = res.hasMore;
        // 补齐窗口：库里的数据还没铺到 backfillDays 之前时，自动向更早翻页 ——
        // 「检查更新」交代的必须是完整的近 7 天，而不是接口第一页那十几条
        const winDays = this.settings.general.backfillDays || 7;
        if (needsWindowFill(accState, winDays)) {
          const filled = await this.fillWindow(source, a, ctx, winDays);
          if (filled.pages) entry.windowFilled = filled.pages;
          if (!accState.windowFrontierTs) accState.windowFrontierTs = fetchedFrontier(accState);
          if (filled.note) entry.windowNote = filled.note;
          accState.windowDaysApplied = winDays;
          accState.windowCoveredAt = Date.now();
        }
        // the paging frontier is what we can actually show; keeping a monotonic
        // minimum from an older build made the sidebar claim 「现至 2021年」forever
        const realOldest = oldestTs(this.itemsFor(source, account.key));
        if (realOldest) accState.coveredFromTs = realOldest;
        entry.coveredFromTs = accState.coveredFromTs || 0;
        entry.window = windowStatus(this.itemsFor(source, account.key), winDays);
        if (entry.windowFilled || entry.windowNote) {
          this.log(`[${source}/${account.key}] Window backfill: ${entry.windowFilled || 0} pages; ${entry.window.days}-day window ${entry.window.covered ? 'covered' : 'incomplete'}; ${entry.window.inside} items${entry.windowNote ? '; backfill stopped (see source status for details)' : ''}`);
        }
          if (res.strategy) st.strategy = res.strategy;
        } catch (e) {
          entry.ok = false;
          entry.error = e.message;
          entry.detail = `失败：${e.message}`.slice(0, 120);
          entry.hint = e.hint || hintFor(e);
          this.log(`[${source}/${account.key}] ${e.message}`, 'error');
        }
        per[idx] = entry;
        })().catch((e) => {
          // a task must never reject the whole pass: record it as a failed account
          per[idx] = { key: account.key, label: account.label || account.key, talent: account.talent || null, ok: false, detail: `异常：${e.message}`.slice(0, 120), error: e.message };
          this.log(`[${source}/${account.key}] uncaught: ${e.message}`, 'error');
        }));
      }
      await Promise.all(tasks);
      for (let i = per.length; i-- > 0; ) if (!per[i]) per.splice(i, 1);
    } finally {
      run.delete(source);
      st.ts = Date.now();
      st.running = false;
      st.next = st.ts + Math.max(15000, cfg.intervalMs || 0);
      // one row per monitored account, plus the roll-up the sidebar/table shows
      st.accounts = per;
      if (per.length) {
        st.ok = per.every((p) => p.ok);
        st.partial = per.some((p) => p.ok) && !per.every((p) => p.ok !== false);
        st.live = per.some((p) => p.live);
        st.detail = per
          .map((p) => {
            const bad = p.window && !p.window.covered ? `（近${p.window.days}天未取全:${p.window.inside}条）` : '';
            const why = p.windowNote ? `（${p.windowNote}）` : '';
            return `${per.length > 1 ? shortLabel(p.label) + ': ' : ''}${p.detail}${bad}${why}`.slice(0, 160);
          })
          .join(' · ');
        st.hint = (per.find((p) => p.hint) || {}).hint || '';
        st.error = (per.find((p) => p.error) || {}).error || '';
      }
    }

    if (!this.syncCheckCurrent(generation)) return { skipped: 'desktop monitoring', items: [], status: st };
    const fresh = source === 'bilibiliDynamic' ? collected : this.accept(collected, source, !!opts.initial);
    if (source !== 'bilibiliDynamic') this.publish(fresh);
    this.store.touch('items', this.savedItems());
    this.store.touch('state', this.state);
    this.onEvent('status', { ...st });
    return { items: fresh, status: st };
  }

  withPendingLiveStart(result, source = 'bilibiliLive') {
    const item = result.liveStartItem;
    if (!item || this.state[`${source}Alerts`]?.[item.accountId] === item.id ||
        (result.items || []).some((existing) => existing.id === item.id)) return result;
    return { ...result, items: [...(result.items || []), item] };
  }

  /** dedupe + append; returns items that should trigger notifications */
  accept(list, source, initial) {
    if (!list || !list.length) return [];
    const seen = (this.state.seen = this.state.seen || {});
    const fresh = [];
    const minTs = this.bootAt - 30 * 60 * 1000; // ignore old历史 as "new"
    for (const raw of list) {
      const it = makeItem(raw);
      if (!it.nativeId && !it.url) continue;
      const key = it.id;
      if ((source === 'bilibiliLive' || source === 'twitch') && it.kind === 'live_start' && it.live && it.extra?.currentLive) {
        const alertKey = `${source}Alerts`;
        const alerted = this.state[alertKey] || (this.state[alertKey] = {});
        if (alerted[it.accountId] === key) continue;
        this.mergeItem(it, source);
        const current = this.items.find((item) => item.id === key);
        current.read = false;
        alerted[it.accountId] = key;
        fresh.push(current);
        continue;
      }
      if (seen[key]) {
        const existing = source === 'youtube' && this.items.find((item) => item.id === key);
        if (existing && ['video', 'live_upcoming'].includes(existing.kind) &&
            it.extra?.broadcastStatus && it.extra.broadcastStatus !== 'unknown' &&
            (existing.kind !== it.kind || it.kind === 'live_upcoming')) {
          const started = it.kind === 'live_start';
          this.mergeItem(it, source);
          existing.live = !!it.live;
          if (started) {
            this.sortFeed();
            if (!initial && it.ts >= minTs) { existing.read = false; fresh.push(existing); }
          }
        }
        continue;
      }
      seen[key] = Date.now();
      this.insertSorted(it);
      // first run: keep history visible but silent
      const silent = initial || it.ts < minTs;
      if (silent) it.read = true;
      else fresh.push(it);
    }
    if (!this.settings.general.autoCleanup && this.items.length > this.settings.general.maxItems * 1.5) {
      this.items.length = this.settings.general.maxItems;
    }
    // prune seen map
    const keys = Object.keys(seen);
    if (keys.length) this.store.touch('state', this.state);
    if (keys.length > 6000) {
      const keep = Object.fromEntries(keys.slice(-3000).map((k) => [k, seen[k]]));
      this.state.seen = keep;
    }
    return fresh;
  }

  /** attach a candidate group name to a talent and re-ingest it */
  adoptClipCandidate(index, talentKey) {
    const list = this.clipCandidates || [];
    const c = list[Number(index) || 0];
    if (!c) return { ok: false, error: 'candidate 不存在' };
    const t = this.settings.talents.find((x) => x.key === talentKey);
    if (!t) return { ok: false, error: '找不到该人员' };
    const group = (c.guess || '').trim();
    if (group) t.qqGroups = [...new Set([...(t.qqGroups || []), group])];
    this.saveSettings({ talents: this.settings.talents });
    this.clipCandidates = list.filter((x) => x !== c);
    const r = this.ingestClipboard(c.text);
    return { ok: true, group, talent: t.name, ingested: !!r.accept, account: r.account, keywords: this.settings.talents.map((x) => x.name + ':' + (x.qqGroups || []).join('/')) };
  }

  /**
   * Insert keeping the feed newest-first. Previously every insert used
   * unshift(), so a 「载入更早」 pull pushed 4-year-old items ABOVE today's ones —
   * which is exactly the ordering complaint.
   */
  insertSorted(item) {
    const ts = Number(item.ts) || 0;
    let i = 0;
    while (i < this.items.length && (Number(this.items[i].ts) || 0) >= ts) i++;
    this.items.splice(i, 0, item);
  }

  sortFeed() {
    // stable: Array.prototype.sort is stable in V8, so equals keep relative order
    this.items.sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));
  }

  /**
   * Text our own notification/toast pipeline produced. The Windows toast watcher matches on
   * the word 'QQ' and our notification titles contain 「🐧 QQ 频道 · …」, so our own alerts were
   * being read back and stored as fake QQ messages (reported as: QQ 号是空的，怎么有 qq 消息).
   */
  isSelfEcho(text) {
    const t = String(text || '');
    if (/^[\u2000-\u2bff\uD800-\uDFFF]*\s*(QQ\s*频道|B站动态|B站开播|直播结束|直播信息更新|新视频|新推文)/i.test(t.trim())) return true;
    if (/(🐧|🔴|⏹|📣|▶️|𝕏|📝)\s*(QQ 频道|B站|开播|直播|新视频|新推文)/.test(t)) return true;
    if (/^\s*(\S.{0,40}?)\s*·\s*(QQ 频道|B站动态|直播\s*\d+|猫耳FM|YouTube)\s*$/.test(t)) return true;
    return false;
  }

  /** push ingestion (QQ bridge / external tools); routes to the right talent */
  ingest(payload, meta = {}) {
    if (this.syncSuspended) return { accept: false, reason: 'desktop monitoring' };
    if (this.isSelfEcho(payload && (payload.text || payload.title || payload.content))) {
      this.log('[qq] Ignored this app\'s own notification text to prevent a toast capture loop');
      return { accept: false, reason: 'self-echo' };
    }
    const a = this.adapter('qq');
    const cfg = this.cfgFor('qq');
    const account = resolveAccount(cfg.accounts, this.settings.talents, payload.account || payload.account_key || payload.channel);
    const it = a.fromBridge(payload, account);
    if (account.talent) it.talent = account.talent;
    const st = this.stateFor('qq', account.key);
    st.bridge = { lastAt: Date.now(), error: meta.error || null, port: this.cfgFor('qq').bridgePort };
    const fresh = this.accept([it], 'qq', false);
    this.publish(fresh);
    this.store.touch('items', this.savedItems());
    this.store.touch('state', this.state);
    return it;
  }

  /** emit new items to the UI + desktop notifier, and mirror them to the phone */
  publish(fresh) {
    if (this.syncSuspended) return;
    if (!fresh || !fresh.length) return;
    if (this.noNotify) {
      // still show them in the timeline, just silently
      this.onEvent('items', { source: fresh[0].source, items: fresh, silent: true });
      return;
    }
    this.onEvent('items', { source: fresh[0].source, items: fresh });
    for (const it of fresh) this.onEvent('item:new', it);
    this.mirror(fresh);
    this.liveFastLane(fresh);
  }

  /**
   * Fast lane for 开播. A Bilibili 动态 announcement (开播提醒) usually appears before our
   * next scheduled room poll, so the alert could otherwise wait out the whole interval.
   * When one arrives for a person who has a live room, poll that room immediately
   * (20s cooldown, and never while a pass is already running).
   */
  liveFastLane(fresh) {
    try {
      const trig = (fresh || []).filter((i) => i && (i.kind === 'live_start' || i.live) && i.source !== 'bilibiliLive');
      if (!trig.length) return;
      const now = Date.now();
      this.fastLaneAt = this.fastLaneAt || 0;
      if (now - this.fastLaneAt < 20000) return;
      const cfg = this.cfgFor('bilibiliLive');
      if (!cfg.enabled) return;
      const talents = new Set(trig.map((i) => i.talent).filter(Boolean));
      const rooms = (cfg.accounts || []).filter((a) => !talents.size || !a.talent || talents.has(a.talent));
      if (!rooms.length) return;
      this.fastLaneAt = now;
      this.log(`[live] Post announcement triggered an immediate check of ${rooms.length} rooms`);
      // do not await: the notify path must not be blocked by the network
      Promise.resolve()
        .then(() => this.check('bilibiliLive'))
        .catch(() => {});
    } catch (e) {
      this.log(`[live] Fast check failed: ${e.message}`, 'warn');
    }
  }

  alertAvatar(item) {
    const usable = (row) => row && /^https?:\/\//i.test(String(row.avatar || '')) &&
      !(row.images || []).includes(row.avatar);
    if (usable(item)) return item.avatar;
    if (!item.talent) return '';
    const post = this.items.find((row) => row.source === 'bilibiliDynamic' &&
      row.talent === item.talent && usable(row));
    return post ? post.avatar : '';
  }

  mirror(fresh) {
    if (!this.forwarder || !this.forwarder.enabled) return;
    for (const it of fresh) {
      const urgent =
        (String(it.kind).startsWith('live') && it.kind !== 'live_upcoming') ||
        !!it.live ||
        require('./notifyRules').matchesKeyword(it, this.settings.general.keywordAlerts);
      this.forwarder
        .send({ ...it, avatar: this.alertAvatar(it), urgent })
        .then((r) => {
          if (r.ok) this.log(`Mobile push delivered (${this.getSettings().forward.provider})`);
          else if (r.error) this.log(`Mobile push failed: ${r.error}`);
        })
        .catch(() => {});
    }
  }

  /**
   * 「载入更早」：每个账号再往前提 historyChunkDays 天。
   * 结果静默写入信息流（不弹通知），因为这是用户主动要的历史。
   */
  async loadOlder(source, accountKey) {
    if (this.syncSuspended) return { ok: false, error: 'Desktop is monitoring; history fetching is paused on this device.' };
    const generation = this.syncGeneration;
    if (source === 'bilibili') {
      const members = this.bilibiliSources().filter((member) => this.adapter(member).loadOlder);
      if (!members.length) {
        const message = 'Enable Bilibili dynamic monitoring to load platform history.';
        this.log(message, 'warn');
        throw new Error(message);
      }
      const reports = await Promise.all(members.map((member) => this.loadOlder(member, accountKey)));
      return { ok: reports.some((report) => report.ok), results: reports.flatMap((report) => report.results || []) };
    }
    const a = this.adapter(source);
    if (!a) return { ok: false, error: 'unknown source' };
    if (!a.loadOlder) {
      return { ok: false, error: (a.historyHow && a.historyHow.length ? a.historyHow : '该来源不支持回溯'), unsupported: true };
    }
    const cfg = this.cfgFor(source);
    const all = cfg.accounts && cfg.accounts.length ? cfg.accounts : [{ key: source, label: a.label }];
    const accounts = accountKey ? all.filter((x) => String(x.key) === String(accountKey)) : all;
    const chunk = this.settings.general.historyChunkDays || this.settings.general.backfillDays;
    const results = [];
    for (const account of accounts) {
      if (account.enabled === false) continue;
      const state = this.stateFor(source, account.key || 'default');
      const covered = state.coveredFromTs || this.bootAt;
      const win = nextWindow(covered, chunk, Date.now());
      const st = (this.statuses[source] = this.statuses[source] || { source, label: a.label, ok: null, detail: '', hint: '', ts: 0, next: 0 });
      st.history = { ...(st.history || {}), [account.key]: { loading: true } };
      this.onEvent('status', { ...st });
      try {
        const ctx = {
          source,
          cfg: { ...cfg, account },
          account,
          state,
          http: this.http,
          browser: this.browser,
          win,
          bilibiliCookies: [this.settings.browser.bilibiliCookies, this.runtime.bilibiliCookies].filter(Boolean).join('; '),
          bilibiliHasAuth: this.bilibiliAuth().hasSessdata,          xHasAuth: this.xAuth().hasCookies,
          qqBridge: this.external.qqBridge,
          gateway: this.external.gateway,
          clip: this.external.clip,
          log: (m) => this.log(`[${source}] ${m}`),
        };
        const res = await this.runPlatformTask(source, () => this.syncCheckCurrent(generation) ? a.loadOlder(ctx) : null);
        if (!this.syncCheckCurrent(generation)) return { ok: false, error: 'Desktop took over monitoring.' };
        if (res.unsupported) {
          results.push({ account: account.label || account.key, ok: false, unsupported: true, error: res.unsupported });
          st.history[account.key] = { loading: false, error: res.unsupported, supported: false };
          continue;
        }
        const items = (res.items || []).filter((it) => {
          const t = Number(it.ts) || 0;
          if (!it) return false;
          if (it.extra && it.extra.timeUnknown) return true; // unknown time: keep, UI flags it
          // chunk bounds are inclusive; allow a small clock/rounding slack at both
          // ends so an item published exactly at the boundary is never dropped
          if (t > win.to + 3600000) return false; // newer than this chunk (already covered)
          if (t && t < win.from - 3600000) return false; // older than the chunk -> next pull
          return true;
        });
        const before = this.items.length;
        this.noNotify = true; // explicit history pull: never raises notifications
        let added = [];
        try {
          added = this.accept(items, source, true); // silent insert
        } finally {
          this.noNotify = false;
        }
        void added;
        const oldest = oldestTs(items) || state.coveredFromTs || win.from;
        if (oldest) state.coveredFromTs = Math.min(state.coveredFromTs || Date.now(), oldest);
        results.push({
          account: account.label || account.key,
          ok: true,
          fetched: items.length,
          newItems: items.length, // accept() dedupes; feed length delta is the real addition
          addedNow: this.items.length - before,
          hasMore: !!res.hasMore,
          oldestTs: state.coveredFromTs,
          mode: res.mode || res.strategy || '',
        });
        if (items.length) this.onEvent('items', { source, items, silent: true });
        st.history[account.key] = {
          loading: false,
          supported: true,
          coveredFromTs: state.coveredFromTs,
          hasMore: !!res.hasMore,
          lastAt: Date.now(),
          lastAdded: this.items.length - before,
        };
      } catch (e) {
        results.push({ account: account.label || account.key, ok: false, error: e.message });
        st.history[account.key] = { loading: false, error: e.message, supported: true };
        this.log(`[${source}] History backfill failed: ${e.message}`, 'error');
      }
      this.store.touch('state', this.state);
      this.store.touch('items', this.savedItems());
    }
    this.onEvent('status', { ...this.statuses[source] });
    this.onEvent('history:done', { source, results });
    const anyOk = results.some((r) => r.ok);
    return { ok: anyOk, source, results };
  }

  /** stored rows of one source (optionally narrowed to one account) */
  itemsFor(source, accountKey) {
    const mine = this.items.filter((i) => i.source === source);
    if (!accountKey || !mine.some((i) => i.accountId)) return mine;
    return mine.filter((i) => String(i.accountId) === String(accountKey));
  }

  /**
   * Walk a source's own backfill paging until the N-day window is continuous.
   * Only rows inside the window are inserted (older rows still require an
   * explicit 载入更早), and nothing here may raise an alert.
   */
  async fillWindow(source, a, ctx, days) {
    if (!a || !a.loadOlder) return { pages: 0, note: '该来源不支持自动补齐窗口' };
    const floor = Date.now() - days * 86400000;
    let pages = 0;
    let note = '';
    let guard = 0;
    ctx.state.windowFrontierTs = 0; // recomputed from scratch on every fill
    const coveredNow = () =>
      windowStatus(this.itemsFor(source, ctx.account.key), days, Date.now(), { fetchedFrontier: ctx.state.windowFrontierTs }).covered;
    while (guard++ < 3 && !coveredNow()) {
      if (!this.syncCheckCurrent(ctx.syncGeneration)) return { pages, note: 'Desktop took over monitoring.' };
      try {
        const res = await this.runPlatformTask(source, () => this.syncCheckCurrent(ctx.syncGeneration) ? a.loadOlder({ ...ctx, win: { from: floor, to: Date.now(), days } }) : null);
        if (!this.syncCheckCurrent(ctx.syncGeneration)) return { pages, note: 'Desktop took over monitoring.' };
        if (res && res.unsupported) { note = res.unsupported; break; }
        const walked = oldestTs(res.items || []);
        if (walked && (!ctx.state.windowFrontierTs || walked < ctx.state.windowFrontierTs)) ctx.state.windowFrontierTs = walked;
        const items = (res.items || []).filter((it) => {
          if (it.extra && it.extra.timeUnknown) return false; // do not seed undated rows here
          const t = Number(it.ts) || 0;
          return t >= floor - 3600000;
        });
        if (items.length) {
          this.noNotify = true;
          try {
            this.accept(items, source, true);
          } finally {
            this.noNotify = false;
          }
          this.onEvent('items', { source, items, silent: true });
          pages++;
        }
        if (!res.hasMore) { note = '已到最早内容，窗口内没有更多了'; break; }
        if (!items.length) { note = '翻页没有新内容（该策略可能只给最新一页）'; break; }
        if (coveredNow()) note = ''; // the page walked past the floor: that IS coverage
      } catch (e) {
        note = `自动补齐失败：${e.message}`.slice(0, 140);
        this.log(`[${source}] Automatic window backfill failed: ${e.message}`, 'warn');
        break;
      }
    }
    return { pages, note };
  }

  /** check('all') fan-out, honouring the per-source resync guard */
  async resyncAllOnly(opts) {
    const list = this.enabledSources();
    const out = await Promise.all(list.map((x) => this.check(x, opts)));
    return { items: out.flatMap((r) => r.items || []), results: out };
  }

  /** 覆盖情况，供界面显示「已覆盖到 …」 */
  historyCoverage(source) {
    const a = this.adapter(source);
    const cfg = this.cfgFor(source);
    const accounts = (cfg.accounts && cfg.accounts.length ? cfg.accounts : [{ key: source, label: a && a.label }]).map((acc) => {
      const st = this.stateFor(source, acc.key || 'default');
      const daysI = this.settings.general.backfillDays || 7;
      const wI = windowStatus(this.itemsFor(source, acc.key), daysI, Date.now(), { fetchedFrontier: fetchedFrontier(st) });
      return {
        key: acc.key,
        label: acc.label || acc.key,
        talent: acc.talent || null,
        // frontier = how far our paging walked; storedOldest = what is really in
        // the feed. They used to be the same number, which made the sidebar claim
        // 「现至 2021年」for years after those rows were gone.
        coveredFromTs: st.coveredFromTs || 0,
        frontierTs: st.coveredFromTs || 0,
        windowFrontierTs: fetchedFrontier(st),
        storedOldest: wI.oldest,
        storedCount: wI.total,
        windowCovered: wI.covered,
        windowDays: wI.days,
        windowInside: wI.inside,
        hasMore: !!(this.statuses[source] && this.statuses[source].history && this.statuses[source].history[acc.key] && this.statuses[source].history[acc.key].hasMore),
      };
    });
    const days = this.settings.general.backfillDays || 7;
    // a frontier around "now" is not a horizon, so it must not become 现至 …
    const deep = (accounts.map((x) => x.frontierTs).filter(Boolean)).filter((t) => t < Date.now() - 864e5);
    const wf = accounts.map((x) => x.windowFrontierTs).filter(Boolean);
    const w = windowStatus(this.itemsFor(source), days, Date.now(), { fetchedFrontier: wf.length ? Math.min(...wf) : 0 });
    const front = accounts.map((x) => x.frontierTs).filter(Boolean);
    return {
      supported: !!(a && a.loadOlder) && !(source === 'bilibiliDynamic' && cfg.strategy === 'browser'),
      how: source === 'bilibiliDynamic' && cfg.strategy === 'browser'
        ? '仅网页模式不调用历史 API；只能同步网页当前显示的动态，不能保证覆盖完整时间窗口。'
        : (a && a.historyHow) || '',
      accounts,
      // prefer real rows; only fall back to the fetch frontier when this
      // source holds nothing at all, otherwise a stale 2021 marker outlives the data
      oldest: w.oldest || (w.total ? 0 : deep.length ? Math.min(...deep) : 0),
      storedOldest: w.oldest,
      frontierTs: front.length ? Math.min(...front) : 0,
      window: w,
      windowDays: days,
      windowCovered: w.covered,
      windowInside: w.inside,
      windowTotal: w.total,
      windowUnknown: w.unknown,
    };
  }

  /* ------------------------------ resync ------------------------------- */

  /** drop incremental cursors for one account state, keep identity + live machine */
  resetCursors(st) {
    for (const k of CURSOR_KEYS) delete st[k];
    return st;
  }

  /**
   * 强制同步：把每个平台最近 N 天的内容重新完整拉一遍。
   *
   * 与常规轮询的区别：
   *  - 无视 since_id / offset / continuation 等增量游标（先清空再拉）；
   *  - 绕过 seen 去重的"跳过"分支：本地条目丢了也会重新写回；
   *  - 已存在的条目做字段刷新，不重复插入，也不动用户的 已读/收藏 状态；
   *  - 历史全程静默；当前 B站或 Twitch 直播尚未提醒时补发一次开播提醒；
   *  - 只写窗口内的行，绝不删除窗口外的历史数据。
   *
   * 用途：怀疑本地资料丢失/损坏后的重建，或长时间没运行后的补齐。
   */
  async resync(source, opts = {}) {
    if (this.syncSuspended) return { ok: false, error: 'Desktop is monitoring; forced sync is paused on this device.' };
    opts = { ...opts, syncGeneration: this.syncGeneration };
    const days = Math.max(1, Math.min(365, Math.round(Number(opts.days) || this.settings.general.backfillDays || 7)));
    const list = source === 'all' ? this.enabledSources() : source === 'bilibili' ? this.bilibiliSources() : [source];
    if (list.some((member) => this.resyncJobs.has(member))) return { ok: false, pending: true };
    for (const member of list) this.resyncJobs.add(member);
    try {
      const t0 = Date.now();
      const results = [];
      this.log(`Starting forced sync: ${list.length} sources, ${days} days (reset incremental cursors and fetch the full window)`);
      this.onEvent('resync', { phase: 'start', days, sources: list });
      const jobs = list.map((src) => this._resyncSource(src, days, opts, t0).catch((e) => ({ source: src, ok: false, error: e.message, accounts: [] })));
      const done = await Promise.all(jobs);
      for (const r of done) {
        results.push(r);
        this.log(
          `[${r.source}] Forced sync: fetched ${r.fetched}, discarded ${r.outside} outside the window, added ${r.added}, refreshed ${r.refreshed}, pages ${r.pages}, errors ${r.errors.length}${r.note ? '; see sync report for details' : ''}`,
          r.errors.length && !r.added && !r.refreshed ? 'warn' : 'info'
        );
      }
      this.store.touch('items', this.savedItems());
      this.store.touch('state', this.state);
      this.store.flushNow && this.store.flushNow();
      const sum = results.reduce(
        (a, r) => ({ added: a.added + r.added, refreshed: a.refreshed + r.refreshed, fetched: a.fetched + r.fetched, pages: a.pages + r.pages }),
        { added: 0, refreshed: 0, fetched: 0, pages: 0 }
      );
      const rep = { ok: results.some((r) => r.ok), days, results, ...sum, ms: Date.now() - t0 };
      this.onEvent('resync', { phase: 'done', days, results, total: sum, ms: rep.ms });
      return rep;
    } finally {
      for (const member of list) this.resyncJobs.delete(member);
    }
  }

  async _resyncSource(src, days, opts, t0) {
    const a = this.adapter(src);
    const base = { source: src, ok: false, days, fetched: 0, added: 0, refreshed: 0, outside: 0, pages: 0, errors: [], accounts: [], note: '' };
    if (!a) return { ...base, note: '未知来源' };
    // join any poll already running for this source, so state is never mutated twice
    const busy = this.active.get(src);
    if (busy) await Promise.resolve(busy).catch(() => {});
    if (!this.syncCheckCurrent(opts.syncGeneration)) return { ...base, note: 'Desktop took over monitoring.' };
    if (opts.notify) base.note = '提醒开启';
    this.resyncing.add(src);
    const st0 = this.statuses[src];
    if (st0) {
      st0.resync = { running: true, days, at: Date.now() };
      this.onEvent('status', { ...st0 });
    }
    try {
      const cfg = this.cfgFor(src);
      const all = cfg.accounts && cfg.accounts.length ? cfg.accounts : [{ key: src, label: a.label, enabled: true }];
      const accounts = a.pushOnly ? [all[0]] : all.filter((x) => x.enabled !== false);
      const per = await Promise.all(accounts.map((acc) => this._resyncAccount(src, a, acc, cfg, days, base, t0, opts.syncGeneration)));
      for (const r of per) {
        base.accounts.push(r);
        base.fetched += r.fetched;
        base.added += r.added;
        base.refreshed += r.refreshed;
        base.outside += r.outside;
        base.pages += r.pages;
        base.errors.push(...(r.errors || []));
      }
      base.ok = per.some((r) => r.ok);
      if (!base.ok && per.length && per.every((r) => r.note)) base.note = per[0].note;
      else if (base.ok) base.note = per.map((r) => r.note).filter(Boolean)[0] || '';
    } finally {
      this.resyncing.delete(src);
      if (st0) {
        st0.resync = { running: false, days, at: Date.now(), added: base.added, refreshed: base.refreshed };
        this.onEvent('status', { ...st0 });
      }
    }
    return base;
  }

  async _resyncAccount(src, a, account, cfg, days, shell, t0, generation) {
    const state = this.resetCursors(this.stateFor(src, account.key || 'default'));
    const r = { account: account.label || account.key, ok: false, fetched: 0, added: 0, refreshed: 0, outside: 0, pages: 0, errors: [], note: '', oldest: 0, newestSeen: 0 };
    const now = Date.now();
    const floor = now - days * DAY_MS;
    const cfg2 = { ...cfg, account };
    if (src === 'twitter' && this.runtime.twitterAuth) {
      if (!cfg2.authCookie) cfg2.authCookie = this.runtime.twitterAuth.auth_token;
      if (!cfg2.ct0) cfg2.ct0 = this.runtime.twitterAuth.ct0;
    }
    const ctx = {
      source: src,
      cfg: cfg2,
      account,
      days,
      http: this.http,
      state,
      browser: this.browser,
      bilibiliCookies: [this.settings.browser.bilibiliCookies, this.runtime.bilibiliCookies].filter(Boolean).join('; '),
      bilibiliHasAuth: this.bilibiliAuth().hasSessdata,      xHasAuth: this.xAuth().hasCookies,
      qqBridge: this.external.qqBridge,
      gateway: this.external.gateway,
      clip: this.external.clip,
      log: (m) => this.log(`[${src}/sync] ${m}`),
    };
    const take = (list) => {
      for (const raw of list || []) {
        const seenTs = Number(raw && raw.ts) || 0;
        if (seenTs > r.newestSeen) r.newestSeen = seenTs;
        // fetched counts everything the adapter handed back; outside is the subset dropped
        // by the window. Counting them apart made 「抓取 0 · 窗口外 26」, which reads as a
        // contradiction instead of "26 rows, all older than the window".
        r.fetched++;
        if (raw && raw.__outside) {
          r.outside++;
          continue;
        }
        // 载入更早 / 强制同步 inserts through mergeItem, which bypasses the per-account
        // tagging done in _checkAccount - without this a backfilled 动态 row arrives with
        // no talent and the card renders 「动态 ·」 with an empty name
        if (raw && !raw.__outside && account.talent && !raw.talent) raw.talent = account.talent;
        const res = this.mergeItem(raw, src);
        if (res === 'added') r.added++;
        else if (res === 'refreshed') r.refreshed++;
      }
    };
    try {
      // pass 1: newest page. Cursors are empty, so this yields a full page (not a delta)
      let first = await this.runPlatformTask(src, () => this.syncCheckCurrent(generation) ? a.check(ctx) : null);
      if (!this.syncCheckCurrent(generation)) return { ...r, note: 'Desktop took over monitoring.' };
      if (src === 'bilibiliLive' || src === 'twitch') first = this.withPendingLiveStart(first, src);
      take(this._window(first.items || [], days));
      if ((src === 'bilibiliLive' || src === 'twitch') && first.liveStartItem) {
        if (account.talent) first.liveStartItem.talent = account.talent;
        this.publish(this.accept([first.liveStartItem], src, false));
      }
      r.oldest = oldestTs(first.items || []);
      // an adapter that fetched nothing because of risk control or an unparsable shape
      // reports ok:false - carrying it through keeps the sync table honest
      r.ok = first.ok !== false;
      if (first.resyncNote) r.note = first.resyncNote;
      // when a pass collected nothing, combine WHAT happened (detail: which strategy was
      // tried, what it returned) with HOW to fix it (hint) - showing only one of the two
      // made users read a stale 说明 and guess
      else if (!(first.items || []).length) {
        r.note = [first.detail, first.hint].filter(Boolean).join(' · ').slice(0, 180);
        if (first.ok === false && !r.note) r.note = '该来源本次检查失败';
      }
      if (!r.ok && first.hint && !r.hintRaw) r.hintRaw = first.hint;
    } catch (e) {
      r.errors.push(e.message);
      r.note = e.hint || hintFor(e) || e.message;
      this.log(`[${src}/sync/${account.key}] First page failed: ${e.message}`, 'warn');
    }
    // pass 2: sweep back to the floor using each adapter's own paging
    let anchor = r.oldest || now;
    let guard = 0;
    let covered = !!r.oldest && r.oldest <= floor;
    let reachedEnd = false;
    while (!covered && guard++ < RESYNC_MAX_PAGES && a.loadOlder) {
      if (!this.syncCheckCurrent(generation)) return { ...r, note: 'Desktop took over monitoring.' };
      let res2;
      try {
        res2 = await this.runPlatformTask(src, () => this.syncCheckCurrent(generation) ? a.loadOlder({ ...ctx, win: { from: floor, to: anchor, days } }) : null);
        if (!this.syncCheckCurrent(generation)) return { ...r, note: 'Desktop took over monitoring.' };
      } catch (e) {
        r.errors.push(e.message);
        r.note = `翻页失败：${e.message}`.slice(0, 140);
        break;
      }
      if (res2 && res2.unsupported) {
        r.note = r.ok ? res2.unsupported : [r.note, res2.unsupported].filter(Boolean).join(' · ');
        break;
      }
      r.pages++;
      const items = (res2 && res2.items) || [];
      const walked = oldestTs(items);
      take(this._window(items, days));
      if (walked) {
        anchor = Math.min(anchor, walked + 1000);
        if (!r.oldest || walked < r.oldest) r.oldest = walked;
      }
      covered = !!walked && walked <= floor;
      if (!items.length && !walked) break; // cursor is not moving: stop instead of spinning
      if (!(res2 && res2.hasMore)) {
        // the platform says there is nothing older: that proves continuity just as well as
        // crossing the floor did, and ✗ 未到窗口起点 would blame the app for an empty account
        reachedEnd = true;
        if (!covered) r.note = r.note || '已到最早内容：窗口内确实没有更多';
        break;
      }
      this.onEvent('resync', { phase: 'page', source: src, account: r.account, pages: r.pages, fetched: r.fetched, added: r.added, oldest: r.oldest });
    }
    if (!a.loadOlder && !covered) {
      const why = '该来源没有可用的翻页接口：强制同步只能重取最新一页';
      const reached = r.oldest ? `已回到 ${require('./timefmt').fmtCN(r.oldest, true)}` : '';
      r.note = [r.note, why, reached].filter(Boolean).join(' · ').slice(0, 190);
    }
    // coverage means "we walked continuously to the window start". An account that answered
    // nothing at all (risk control, no login, dead handle) has not proven anything, so
    // claiming ✓ 已覆盖 there was plain wrong.
    if (reachedEnd && !covered && (r.fetched || r.outside)) {
      covered = true;
      r.note = `已到该账号最早内容（翻到 ${require('./timefmt').fmtCN(r.oldest || now, true)}），近 ${days} 天窗口已完整覆盖`;
    }
    r.covered = covered && r.fetched > 0;
    if (!r.covered && !r.fetched && !r.note) {
      r.note = '本次没有抓到任何条目（不是“窗口内没有内容”）：见说明列的原因'.slice(0, 160);
    } else if (!r.covered && r.fetched && r.note) {
      r.note = `${r.note} · 已回到 ${require('./timefmt').fmtCN(r.oldest || now, true)}，未到 ${days} 天前的窗口起点`.slice(0, 190);
    } else if (!r.covered && r.fetched && !r.note) {
      // an unexplained ✗ made the table look like the app gave up: name how far we got
      r.note = `已回到 ${require('./timefmt').fmtCN(r.oldest || now, true)}，仍未到 ${days} 天前的窗口起点 —— 可能这已是该账号最早的内容`.slice(0, 170);
    }
    // "抓到 0 条" alone is ambiguous: it can mean login failed, or that this account's
    // newest post really is outside the window. Showing the newest row settles it.
    const mine = this.itemsFor(src, account.key);
    const newestTs = mine.reduce((m, i) => Math.max(m, Number(i.ts) || 0), 0);
    if (newestTs) r.newestTs = newestTs;
    // newestSeen covers rows rejected by the window filter, which is exactly the case
    // "this account really has nothing inside N days"
    if (!r.newestSeen && newestTs) r.newestSeen = newestTs;
    // frontier bookkeeping so the ordinary window logic agrees with what we just did
    state.windowDaysApplied = days;
    state.windowCoveredAt = Date.now();
    // record how deep we actually walked: a page that landed past the floor proves
    // continuity even when its overshoot rows were not inserted
    if (r.oldest) state.windowFrontierTs = state.windowFrontierTs ? Math.min(state.windowFrontierTs, r.oldest) : r.oldest;
    const real = oldestTs(this.itemsFor(src, account.key));
    if (real) state.coveredFromTs = real;
    if (r.oldest && (!state.coveredFromTs || r.oldest < state.coveredFromTs)) state.coveredFromTs = r.oldest;
    this.store.touch('state', this.state);
    return r;
  }

  /**
   * Split a page into rows inside the sync window and rows beyond it.
   * Pure per-call (no instance state) because accounts run concurrently.
   */
  /**
   * `runDays` matters: a 强制同步近 60 天 used to page 60 days deep while this filter kept
   * reading settings.general.backfillDays (7), so every row between 8 and 60 days ago was
   * reported as 窗口外 and nothing was written - the table said 近 60 天 but behaved as 7.
   */
  _window(list, runDays) {
    const days = Math.max(1, Math.min(365, Math.round(Number(runDays) || this.settings.general.backfillDays || 7)));
    const floor = Date.now() - days * DAY_MS;
    const out = [];
    for (const it of list || []) {
      if (!it) continue;
      if (it.extra && it.extra.timeUnknown) out.push(it); // undated: keep, UI flags it
      else if (Number(it.ts) >= floor - DAY_MS) out.push(it);
      else out.push({ __outside: true, ts: it.ts });  // keep ts so the report can say what the newest row really was
    }
    return out;
  }

  /**
   * Insert-or-refresh. Unlike accept() this ignores "already seen": a row that
   * dropped out of items.json (corruption, trimming, a bad merge) must come back,
   * while a row we already hold must keep the user's read/star state.
   */
  mergeItem(raw, source) {
    const it = makeItem(raw);
    if (!it.nativeId && !it.url) return 'invalid';
    const existing = this.items.find((x) => x.id === it.id);
    if (existing) {
      existing.ts = it.ts;
      if (it.title) existing.title = it.title;
      if (it.text) existing.text = it.text;
      if (it.images && it.images.length) existing.images = it.images;
      if (it.url) existing.url = it.url;
      const unverifiedPreview = source === 'youtube' && existing.kind === 'live_upcoming' &&
        it.kind === 'video' && !['video', 'ended'].includes(it.extra?.broadcastStatus);
      if (it.kind && it.kind !== 'post' && !unverifiedPreview) existing.kind = it.kind;
      existing.metrics = { ...(existing.metrics || {}), ...(it.metrics || {}) };
      existing.extra = { ...(existing.extra || {}), ...(it.extra || {}) };
      if (!existing.talent && (it.talent || (raw && raw.talent))) existing.talent = it.talent || raw.talent;
      if (it.live) existing.live = true;
      return 'refreshed';
    }
    it.read = true; // resynced rows are history, never news
    const seen = (this.state.seen = this.state.seen || {});
    seen[it.id] = Date.now();
    this.insertSorted(it);
    this.onEvent('items', { source: it.source, items: [it], silent: true });
    return 'added';
  }

  mergeSyncedHistory(incoming) {
    if (!Array.isArray(incoming) || incoming.length > 5000) throw new Error('Invalid sync history');
    const ids = new Set(this.items.map((item) => item.id));
    const additions = [];
    for (const raw of incoming) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
          typeof raw.id !== 'string' || !raw.id || typeof raw.source !== 'string' || !raw.source ||
          (!raw.nativeId && !raw.url) || !Number.isFinite(raw.ts) || raw.ts <= 0) {
        throw new Error('Invalid sync history item');
      }
      if (ids.has(raw.id)) continue;
      const item = makeItem(structuredClone(raw));
      item.read = true;
      delete item.star;
      ids.add(item.id);
      additions.push(item);
    }
    if (!additions.length) return { added: 0 };
    const items = this.items.concat(additions).sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));
    const state = structuredClone(this.state);
    state.seen = state.seen || {};
    for (const item of additions) state.seen[item.id] = Date.now();
    this.store.replaceItems(items);
    try {
      this.store.replaceState(state);
    } catch (error) {
      try {
        this.store.replaceItems(this.items);
      } catch (restoreError) {
        throw new Error(`Sync history state write failed: ${error.message}; items restore failed: ${restoreError.message}`);
      }
      throw new Error(`Sync history state write failed: ${error.message}`);
    }
    this.items = items;
    this.state.seen = state.seen;
    this.onEvent('items', { source: 'all', items: additions, silent: true });
    return { added: additions.length };
  }

  /**
   * One-time repair: earlier builds stored the app's own UI strings (account labels, the
   * curl example) as QQ messages. Remove those rows so the feed stops showing fakes that
   * the user correctly describes as "obviously not QQ".
   */
  purgeSelfCaptured() {
    const LABEL = /^[^\n]{1,40}\s*·\s*(QQ 频道|B站动态|直播\s*\d+|猫耳FM|YouTube|X \(Twitter\))$/;
    const labels = this.uiLabelPatterns();
    const before = this.items.length;
    const isFake = (it) => {
      if (it.source !== 'qq') return false;
      const t = String(it.text || '').trim();
      const t2 = String(it.title || '').trim();
      return LABEL.test(t) || LABEL.test(t2) || labels.includes(t) || labels.includes(t2) || /curl -X POST http:\/\/127\.0\.0\.1.*\/qq/.test(t) || this.isSelfEcho(t) || this.isSelfEcho(t2);
    };
    this.items = this.items.filter((it) => !isFake(it));
    const removed = before - this.items.length;
    if (removed) {
      for (const it of this.items.slice(0, 0)) void it;
      // forget the ids too, otherwise a legitimate future copy would be deduped away
      const seen = this.state.seen || {};
      for (const k of Object.keys(seen)) if (/^qq:/.test(k) && !this.items.some((i) => i.id === k)) delete seen[k];
      this.store.touch('items', this.savedItems());
      this.store.touch('state', this.state);
      this.log(`Removed ${removed} QQ messages incorrectly captured from this app's text`);
    }
    return { removed };
  }

  /** strings this app renders as account labels; used to reject self-captured UI text */
  uiLabelPatterns() {
    const names = (this.settings.talents || []).map((t) => t && t.name).filter(Boolean);
    const out = [];
    for (const n of names) {
      out.push(`${n} · QQ 频道`, `${n} · B站动态`, `${n} · 猫耳FM`, `${n} · YouTube`);
    }
    return out;
  }

  /** clipboard-captured QQ message: routed to a talent, then ingested */
  ingestClipboard(text, meta = {}) {
    if (this.syncSuspended) return { accept: false, reason: 'desktop monitoring' };
    const { interpretClipboard, clipboardToItem, routeClipboard } = require('./qqClip');
    const cfg = this.cfgFor('qq');
    const rules = {
      minLen: cfg.clipMinLen || 4,
      maxLen: cfg.clipMaxLen || 2000,
      keywords: buildClipKeywords(this, cfg),
      ignore: cfg.clipIgnore || [],
      requireKeyword: cfg.clipRequireKeyword !== false,
      // our own derived labels ("X · QQ 频道", "X · B站动态") are UI text, not messages
      labelPatterns: this.uiLabelPatterns(),
    };
    if (this.isSelfCopy(text)) {
      this.log('[qq] Ignored text copied by this app (not a QQ message)');
      return { accept: false, reason: 'self-copy' };
    }
    const interp = interpretClipboard(text, rules);
    if (!interp.accept) {
      // A line that clearly looks like a chat entry ("群名/发送人：内容") but whose
      // group is unknown is kept as a candidate, so the user can attach it to a
      // talent in one click instead of being silently dropped.
      if (/^no keyword/.test(interp.reason || '')) {
        const guess = (String(text).split('\n')[0] || '').slice(0, 40);
        this.clipCandidates = (this.clipCandidates || []).filter((c) => c.text !== String(text));
        this.clipCandidates.unshift({ text: String(text).slice(0, 400), guess, at: Date.now() });
        if (this.clipCandidates.length > 12) this.clipCandidates.length = 12;
        this.onEvent('clip:candidate', { guess, text: String(text).slice(0, 400), at: Date.now() });
      }
      return { accept: false, reason: interp.reason, candidate: /^no keyword/.test(interp.reason || '') };
    }
    const account = routeClipboard(this.settings.talents, cfg.accounts, interp);
    const it = clipboardToItem(interp, account, meta);
    const before = this.items.length;
    const fresh = this.accept([it], 'qq', false);
    if (!fresh.length) return { accept: false, reason: 'duplicate', item: it };
    this.publish(fresh);
    const st = this.stateFor('qq', account.key);
    st.clip = { lastAt: Date.now(), lastText: String(interp.text).slice(0, 60) };
    return { accept: true, item: it, account: account.label || account.key, added: this.items.length - before, matched: interp.matched };
  }

  setRuntime(patch) {
    Object.assign(this.runtime, patch || {});
  }

  /** events pushed by the official QQ bot gateway (see core/qqGateway.js) */
  ingestGateway(evt, meta = {}) {
    if (this.syncSuspended) return { accept: false, reason: 'desktop monitoring' };
    const cfg = this.cfgFor('qq');
    const account = resolveAccount(cfg.accounts, this.settings.talents, evt.channelId || evt.channel || evt.guildId || '');
    const it = makeItem({
      source: 'qq',
      accountId: account.key,
      accountLabel: account.label || 'QQ \u9891\u9053',
      talent: account.talent || null,
      nativeId: String(evt.nativeId || evt.id || Date.now()),
      id: 'qq:' + (evt.channelId || account.key) + ':' + (evt.nativeId || evt.id),
      kind: evt.kind === 'live' ? 'live_start' : 'post',
      live: evt.kind === 'live',
      title: evt.author || account.label || 'QQ \u9891\u9053',
      text: evt.text || '',
      url: evt.url || '',
      author: evt.author || 'QQ',
      ts: evt.ts || Date.now(),
      images: evt.images || [],
      extra: { via: 'gateway', event: evt.event || 'GUILD_MSG_CREATE', channel: String(evt.channelId || ''), guild: String(evt.guildId || '') },
    });
    const st = this.stateFor('qq', account.key);
    st.gateway = { lastAt: Date.now(), event: evt.event || '' };
    const fresh = this.accept([it], 'qq', false);
    this.publish(fresh);
    return it;
  }

  /** the host reports gateway connection state here so 诊断 can show it */
  setGatewayStatus(patch) {
    this.external.gateway = Object.assign({}, this.external.gateway, patch || {});
    return this.external.gateway;
  }

  setExternal(key, value) {
    this.external[key] = value;
  }

  /* -------------------------------- views ------------------------------- */
  feed(filter = {}) {
    let list = this.items;
    if (filter.source && filter.source !== 'all') {
      const sources = filter.source === 'bilibili' ? BILIBILI_SOURCES : [filter.source];
      list = list.filter((i) => sources.includes(i.source));
    }
    if (filter.query) {
      const q = filter.query.toLowerCase();
      list = list.filter((i) => `${i.title} ${i.text} ${i.author} ${(i.extra?.topics || '')}`.toLowerCase().includes(q));
    }
    if (filter.kind === 'live') list = list.filter((i) => i.kind.startsWith('live') || i.live);
    return list.slice(0, filter.limit || 300);
  }

  liveBoard() {
    const rows = [];
    for (const a of ADAPTERS) {
      if (!['bilibiliLive', 'youtube', 'missevan', 'twitch'].includes(a.source)) continue;
      const cfg = this.cfgFor(a.source);
      if (a.source === 'twitch' && !(cfg.accounts || []).length) continue;
      const accounts = cfg.accounts && cfg.accounts.length ? cfg.accounts : [{ key: a.source, label: a.label }];
      for (const acc of accounts) {
        const st = this.stateFor(a.source, acc.key || 'default');
        rows.push({
          source: a.source,
          label: acc.label || a.label,
          accountKey: acc.key,
          talent: acc.talent || null,
          live: !!st.live,
          startedAt: a.source === 'twitch' ? null : st.liveStartTs || st.startedAt || null,
          // the previous session, so the board can prove a stream has actually ended
          lastStart: a.source === 'twitch' ? null : st.liveStartTs || st.lastStart || null,
          lastEnd: st.lastEnd || null,
          lastSeenLiveAt: st.lastSeenLiveAt || null,
          endUnknown: !st.lastEnd && !!st.liveStartTs && !st.live,
          title:
            st.snapshot?.title ||
            st.lastTitle ||
            (st.snapshot?.live ? '正在直播' : st.snapshot?.latest?.title ? '上次：' + st.snapshot.latest.title : ''),
          detail: st.snapshot?.area || (st.snapshot?.latest ? '最新投稿 ' + new Date(st.snapshot.latest.ts).toLocaleDateString() : ''),
          latestUrl: st.snapshot?.latest?.url || '',

          online: st.snapshot?.online || 0,
          url:
            a.source === 'twitch'
              ? `https://www.twitch.tv/${acc.username || acc.key}`
              : a.source === 'missevan'
              ? (st.snapshot?.url || (acc.roomId || st.discoveredRoom ? `https://fm.missevan.com/live/${acc.roomId || st.discoveredRoom}` : `https://www.missevan.com/${acc.missEvanId || acc.key}/`))
              : a.source === 'bilibiliLive'
              ? `https://live.bilibili.com/${acc.roomId || acc.key}`
              : (st.snapshot?.live && st.liveVideoId) || st.liveVideoId
              ? `https://www.youtube.com/watch?v=${st.liveVideoId}`
              : 'https://www.youtube.com/' + ((acc.handle || cfg.handle || '@Ya-chan').replace(/^@/, '@') || '@Ya-chan'),
          cover: st.snapshot?.cover || st.snapshot?.latest?.thumb || '',
        });
      }
    }
    return rows;
  }

  unreadCounts() {
    const out = { all: 0 };
    for (const a of ADAPTERS) out[a.source] = 0;
    for (const it of this.items) {
      if (it.read) continue;
      out.all++;
      if (out[it.source] !== undefined) out[it.source]++;
    }
    return out;
  }

  markRead(ids) {
    const set = new Set(Array.isArray(ids) ? ids : []);
    let n = 0;
    for (const it of this.items) {
      if (it.read) continue;
      if (!set.size || set.has(it.id)) {
        it.read = true;
        n++;
      }
    }
    this.store.touch('items', this.savedItems());
    return n;
  }

  clearFeed(source) {
    this.items = source && source !== 'all' ? this.items.filter((i) => i.source !== source) : [];
    this.store.saveItems(this.items);
    this.onEvent('feed:cleared', { source });
    return this.items.length;
  }

  savedItems() {
    return this.settings.general.autoCleanup ? this.items : this.items.slice(0, this.settings.general.maxItems);
  }

  runDailyCleanup() {
    try {
      const result = this.housekeepDaily();
      if (!result.skipped) this.onEvent('cleanup', { ok: true, ...result });
      return result;
    } catch (error) {
      const result = { ok: false, error: error.message };
      this.onEvent('cleanup', result);
      return result;
    }
  }

  housekeepDaily() {
    if (!this.settings.general.autoCleanup) return { skipped: 'disabled' };
    const today = new Date(Date.now());
    const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    if (this.state.dailyCleanup?.day >= day) return { skipped: 'already-cleaned' };
    if (this.active.size || this.running.size || this.resyncing.size || this.resyncJobs.size) return { skipped: 'busy' };
    try {
      const days = this.settings.general.backfillDays;
      const cutoff = new Date(today);
      cutoff.setHours(0, 0, 0, 0);
      cutoff.setDate(cutoff.getDate() - days + 1);
      let keptStarred = 0;
      let keptUnknown = 0;
      const remaining = this.items.filter((item) => {
        if (item.star) { keptStarred++; return true; }
        const ts = Number(item.ts);
        if (!Number.isFinite(ts) || ts <= 0 || item.extra?.timeUnknown) { keptUnknown++; return true; }
        return ts >= cutoff.getTime();
      });
      const removed = this.items.length - remaining.length;
      const nextState = { ...this.state, dailyCleanup: { day, days, removed } };
      if (removed) this.store.replaceItems(remaining);
      try {
        this.store.replaceState(nextState);
      } catch (error) {
        if (removed) {
          try { this.store.replaceItems(this.items); }
          catch (restoreError) {
            this.items = remaining;
            throw new Error(`Cleanup checkpoint failed: ${error.message}; items restore failed: ${restoreError.message}`);
          }
        }
        throw error;
      }
      this.items = remaining;
      this.state = nextState;
      if (removed) this.onEvent('feed:cleared', { source: 'all' });
      this.log(`Daily cleanup (${day}, ${days} local calendar days): removed ${removed}; kept ${keptStarred} starred and ${keptUnknown} undated items`);
      return { day, days, removed, keptStarred, keptUnknown, remaining: remaining.length };
    } catch (error) {
      this.log(`Daily cleanup failed: ${error.message}`, 'error');
      throw error;
    }
  }

  housekeepQQ(options = {}) {
    try {
      if (!options || !['older', 'all'].includes(options.mode)) throw new Error('Choose QQ housekeeping mode: older or all.');
      if (options.mode === 'older' && (!Number.isSafeInteger(options.days) || options.days < 1)) {
        throw new Error('QQ housekeeping days must be a positive integer.');
      }
      if (this.resyncing.has('qq')) throw new Error('QQ sync is running. Try housekeeping after it finishes.');
      const cutoff = options.mode === 'older' ? Date.now() - options.days * DAY_MS : 0;
      let keptStarred = 0;
      let keptUnknown = 0;
      const remaining = this.items.filter((item) => {
        if (item.source !== 'qq') return true;
        if (item.star) { keptStarred++; return true; }
        if (options.mode === 'all') return false;
        const ts = Number(item.ts);
        if (!Number.isFinite(ts) || ts <= 0 || item.extra?.timeUnknown) {
          keptUnknown++;
          return true;
        }
        return ts >= cutoff;
      });
      const removed = this.items.length - remaining.length;
      if (removed) {
        this.store.replaceItems(remaining);
        this.items = remaining;
        // Keep seen IDs so ordinary capture does not immediately restore deleted messages.
        this.onEvent('feed:cleared', { source: 'qq' });
      }
      this.log(`[qq] Housekeeping removed ${removed} messages; kept ${keptStarred} starred and ${keptUnknown} undated messages`);
      return { removed, keptStarred, keptUnknown, remaining: remaining.filter((item) => item.source === 'qq').length };
    } catch (e) {
      this.log(`[qq] Housekeeping failed: ${e.message}`, 'error');
      throw e;
    }
  }

  /** snapshot for the UI: which source supports 回溯 and how far it has gone */
  historyPayload() {
    const out = {};
    for (const a of ADAPTERS) out[a.source] = this.historyCoverage(a.source);
    return out;
  }

  exportJson() {
    return {
      exportedAt: new Date().toISOString(),
      settings: require('./config').redact(this.settings),
      items: this.items,
      statuses: this.statuses,
      log: this.logBuffer.slice(-80),
    };
  }
}

function shortLabel(l) {
  const s = String(l || '');
  return s.split(/ · /)[0].replace(/[()（）]/g, '').slice(0, 12);
}

function hintFor(e) {
  if (/412|banned|risk/i.test(e.message)) return '被风控拦截 (412)：请在设置里粘贴浏览器 Cookie 或启用内置浏览器会话。';
  if (/429/.test(e.message)) return '频率限制 (429)：稍后自动重试，或改用登录会话 / API token。';
  if (/401|403|auth/i.test(e.message)) return '鉴权失败：检查 token / cookie 是否有效。';
  if (/ENOTFOUND|ECONN|fetch failed|timeout|aborted/i.test(e.message || String(e))) return '网络不可达：检查网络或代理。';
  return '';
}

module.exports = { Manager, ADAPTERS };
