'use strict';
/**
 * Browser / Android-WebView host for the same engine the desktop app uses.
 * No Node APIs: WebStore instead of fs, fetch instead of the hidden Chromium
 * session, and alerts go out through the forwarder (ntfy etc.) or the Capacitor
 * LocalNotifications plugin when it is present.
 *
 * It installs window.YWEngine, and window.yw when no Electron preload exists, so
 * the existing renderer (app.js) runs unchanged in a WebView.
 */
const { Manager, ADAPTERS } = require('../core/manager');
const { WebStore } = require('./webStore');
const { Forwarder } = require('../core/forwarders');
const { addFromText, inspect } = require('../core/talent');
const { TelegramBot } = require('../core/telegram');
const { renderWebCard } = require('../core/telegramCard');
const { fmtCN } = require('../core/timefmt');
const { logText } = require('../core/util');
const { PhoneSync } = require('./phoneSync');
const { newPairingCode } = require('../core/syncCrypto');

/** fetch with a timeout, mirroring core/util.http's result shape */
async function webHttp(url, opts = {}) {
  const { method = 'GET', headers = {}, body, timeoutMs = 20000, retries = 1 } = opts;
  let last;
  for (let i = 0; i <= retries; i++) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(url, { method, headers, body, signal: ac.signal, credentials: 'omit' });
      clearTimeout(t);
      if (opts.raw) {
        const buf = new Uint8Array(await res.arrayBuffer());
        const hd = {};
        try {
          res.headers.forEach((v, k) => {
            hd[k] = v;
          });
        } catch {}
        return { ok: res.ok, status: res.status, body: buf, headers: hd };
      }
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      if (!res.ok) return { ok: false, status: res.status, text, json, error: `HTTP ${res.status}`, headers: {} };
      return { ok: true, status: res.status, text, json, headers: {} };
    } catch (e) {
      clearTimeout(t);
      last = e;
    }
  }
  throw last || new Error('fetch failed');
}

/**
 * In a packaged app, route through Capacitor's native HTTP when available —
 * api.bilibili.com / api.live.bilibili.com do not send CORS headers, so plain
 * fetch() only works in the desktop app or behind a proxy.
 */
function nativeHttp() {
  const C = typeof window !== 'undefined' && window.Capacitor;
  const H = C && C.Plugins && C.Plugins.Http;
  if (!H) return webHttp;
  return async (url, opts = {}) => {
    if (typeof FormData === 'function' && opts.body instanceof FormData) return webHttp(url, opts);
    try {
      const r = await H.request({
        url,
        method: opts.method || 'GET',
        headers: opts.headers || {},
        data: opts.body || undefined,
        connectTimeout: opts.timeoutMs || 20000,
        readTimeout: opts.timeoutMs || 20000,
        ...(opts.raw ? { responseType: 'arraybuffer' } : {}),
      });
      if (opts.raw) {
        const ok = r.status >= 200 && r.status < 300;
        if (!ok) return { ok: false, status: r.status, body: null, error: `HTTP ${r.status}`, headers: r.headers || {} };
        if (typeof r.data !== 'string') return { ok: false, status: r.status, body: null, error: 'Invalid binary response', headers: r.headers || {} };
        const binary = atob(r.data);
        return { ok: true, status: r.status, body: Uint8Array.from(binary, (c) => c.charCodeAt(0)), headers: r.headers || {} };
      }
      const text = typeof r.data === 'string' ? r.data : JSON.stringify(r.data ?? '');
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      return { ok: r.status >= 200 && r.status < 300, status: r.status, text, json, headers: r.headers || {} };
    } catch (e) {
      return { ok: false, status: 0, text: '', json: null, error: e.message, headers: {} };
    }
  };
}

function createEngine({ onNotify, http, store } = {}) {
  const httpFn = http || nativeHttp();
  const st = store || new WebStore();
  const forwarder = new Forwarder({ getSettings: () => manager.getSettings(), http: httpFn, log: (m) => manager.log(m), renderCard: renderWebCard });
  const manager = new Manager({ store: st, http: httpFn, forwarder, onEvent });
  let phoneSync = null;
  let phoneConnected = false;
  let engineStarted = false;
  const monitors = require('../core/monitorCommands').createMonitorCommands(manager, () => emit('settings:changed'));

  /* A Capacitor WebView *is* the user's monitor app on Android, so this host runs a
     real TelegramBot: alerts can go through it and remote commands work. Only the
     long-poll loop is opt-in-ish — it starts when a token exists and commands are on,
     and tgStop() can shut it down. */
  let mutedUntil = 0;
  const tgBot = new TelegramBot({
    http: httpFn,
    syncAware: () => !!manager.settings.localSync?.enabled,
    renderCard: renderWebCard,
    getConfig: () => manager.getSettings(),
    // offset lives in the persisted store: a restart must not replay old commands
    state: manager.stateFor('telegram', 'bot'),
    log: (m, lvl) => manager.log(m, lvl || 'info'),
    hooks: {
      monitors,
      async status() {
        const rows = Object.values(manager.statuses).map(
          (st2) => `· ${st2.label}：${st2.ok === false ? '✗ ' : '✓ '}${String(st2.detail || '').slice(0, 60)}`
        );
        return ['<b>监控状态</b>', ...rows, '', `信息流 ${manager.items.length} 条`].join('\n');
      },
      async check(src) {
        const r = await manager.check(src || 'all');
        return { newCount: (r.items || []).length, detail: (r.status && r.status.detail) || '' };
      },
      netTest: async () => { const rows = await Promise.all(((manager.settings.network || {}).testTargets || []).map(async (t) => { const t0 = Date.now(); try { const r = await httpFn(t, { retries: 0, timeoutMs: 8000 }); const st2 = r.status || 0; return { url: t, ok: st2 > 0, status: st2, ms: Date.now() - t0, error: r.error || '', note: st2 >= 400 ? '可达（' + st2 + '）' : '' }; } catch (e) { return { url: t, ok: false, status: 0, ms: Date.now() - t0, error: e.message }; } })); return { ok: true, proxy: (manager.settings.network || {}).proxy || '', rows }; },
    selfCopied: (text) => manager.noteSelfCopy(text),
    resync: (src, days) => manager.resync(src || 'all', { days }),
      async latest(n) {
        return manager.feed({ limit: n }).map((i) => ({ title: i.title || i.text, url: i.url, source: i.source, when: fmtCN(i.ts) }));
      },
      setChatId: async (chatId) => {
        const id = String(chatId || '').trim();
        if (!id) return { ok: false, error: '空 chat_id' };
        manager.saveSettings({ forward: { telegramChat: id } });
        return { ok: true, chatId: id };
      },
      async mute(minutes) {
        mutedUntil = minutes > 0 ? Date.now() + minutes * 60000 : 0;
        return { ok: true, until: mutedUntil };
      },
    },
  });

  // one fan-out for every alert, mirroring the desktop router: the configured
  // forwarder plus an optional bot copy, de-duplicated when the forwarder IS telegram
  manager.forwarder = {
    get enabled() {
      const t = manager.settings.telegram || {};
      return (forwarder && forwarder.enabled) || (!!t.alerts && tgBot.configured());
    },
    get stats() {
      const f = forwarder ? forwarder.stats : {};
      const t = tgBot.stats;
      return { ...f, tgSent: t.sent || 0, tgFailed: t.failed || 0, tgLastError: t.lastError || '' };
    },
    async send(msg) {
      let out = { ok: false, skipped: 'nothing configured' };
      const t = manager.settings.telegram || {};
      const fwdTelegram = forwarder && forwarder.enabled && manager.settings.forward.provider === 'telegram';
      if (forwarder && forwarder.enabled) out = await forwarder.send(msg);
      if (t.alerts && !fwdTelegram) {
        if (t.urgentOnly !== false && !msg.urgent) out = { ...out, tg: { ok: false, skipped: 'urgentOnly' } };
        else {
          // compact alert: who / what / cover image / link (same shape as the desktop)
          const talents = manager.settings.talents || [];
          const person = talents.find((x) => x && (x.key === msg.talent || x.name === msg.accountLabel));
          out = {
            ...out,
            tg: await tgBot.sendAlert({
              kind: msg.kind,
              source: msg.source,
              accountId: msg.accountId,
              roomId: (msg.extra || {}).roomId || (msg.source === 'bilibiliLive' ? msg.accountId : ''),
              handle: (msg.extra || {}).handle || (msg.extra || {}).channelId || '',
              online: (msg.metrics || {}).online || 0,
              text: msg.text || '',
              ts: msg.ts,
              extra: { emojis: (msg.extra || {}).emojis, timeUnknown: (msg.extra || {}).timeUnknown, tsApprox: (msg.extra || {}).tsApprox },
              emoji: msg.kind === 'live_end' ? '⏹' : msg.kind === 'live_start' ? '🚨' : msg.urgent ? '🚨' : '🔔',
              name: (person && person.name) || String(msg.accountLabel || msg.author || '').split(' · ')[0].trim() || msg.accountId || '',
              title: msg.title || '',
              image: (msg.images || [])[0] || '',
              avatar: msg.avatar || '',
              startTs: (msg.extra || {}).startTs || 0,
              scheduledStartTs: (msg.extra || {}).scheduledStartTs || 0,
              endTs: (msg.extra || {}).endTs || 0,
              durationMin: (msg.extra || {}).durationMin || 0,
              runningMin: (msg.extra || {}).runningMin || 0,
              endUnknown: !!(msg.extra || {}).endUnknown,
              endApprox: !!(msg.extra || {}).endApprox,
              url: msg.url || '',
              silent: !!t.silent,
            }),
          };
        }
      }
      return out;
    },
  };

  function startTelegram() {
    const t = manager.settings.telegram || {};
    const hasToken = !!(manager.settings.forward && String(manager.settings.forward.telegramToken || '').trim());
    try {
      if (!hasToken || t.commands === false || manager.syncSuspended || phoneConnected) {
        if (tgBot.running) tgBot.stop();
        return;
      }
      if (!tgBot.running) tgBot.start().catch((error) => manager.log(`telegram startup failed: ${error.message}`, 'error'));
    } catch (error) {
      manager.log(`telegram startup failed: ${error.message}`, 'error');
    }
  }
  if (!(manager.settings.localSync && manager.settings.localSync.enabled && manager.settings.localSync.role === 'phone')) startTelegram();

  function localTransport() {
    const capacitor = typeof window !== 'undefined' && window.Capacitor;
    if (!capacitor || !capacitor.isPluginAvailable || !capacitor.isPluginAvailable('LanSync')) return null;
    return (capacitor.Plugins && capacitor.Plugins.LanSync) || capacitor.registerPlugin('LanSync');
  }

  function makePhoneSync() {
    return new PhoneSync({
      manager,
      transport: localTransport(),
      connected: () => {
        phoneConnected = true;
        tgBot.stop();
        updatePhoneMonitoring();
      },
      disconnected: () => {
        phoneConnected = false;
        updatePhoneMonitoring();
        if (engineStarted) startTelegram();
      },
      alert: async (item) => {
        if (manager.settings.phoneSync.independentForwarding === true &&
            !(manager.state.localSyncForwarded || {})[item.id]) {
          const forwarded = { ...(manager.state.localSyncForwarded || {}), [item.id]: Date.now() };
          const keys = Object.keys(forwarded);
          for (const key of keys.slice(0, Math.max(0, keys.length - 1000))) delete forwarded[key];
          manager.store.replaceState({ ...manager.state, localSyncForwarded: forwarded });
          manager.state.localSyncForwarded = forwarded;
          manager.mirror([item]);
        }
        await deliver(item, true);
        emit('feed:new', { item, notify: true, urgent: String(item.kind || '').startsWith('live') });
      },
      changed: () => {
        updatePhoneMonitoring();
        emit('settings:changed');
      },
      log: (message, level) => manager.log(message, level),
    });
  }

  function updatePhoneMonitoring() {
    if (!engineStarted) return;
    const independent = manager.settings.phoneSync.independentForwarding === true;
    const paired = manager.settings.localSync?.paired;
    manager.setSyncSuspended(phoneConnected && (!independent || !paired));
  }

  function localSyncStatus() {
    const config = manager.settings.localSync || {};
    return { role: 'phone', available: !!localTransport(), enabled: !!config.enabled,
      independentForwarding: manager.settings.phoneSync.independentForwarding === true,
      ...(phoneSync ? phoneSync.status : { connected: false, error: '', lastSync: 0 }) };
  }

  function onEvent(kind, payload) {
    if (kind === 'log') return;
    if (['feed:cleared', 'status', 'items'].includes(kind)) { emit('engine:status', payload); return; }
    if (kind === 'cleanup') { emit('engine:cleanup', payload); return; }
    // resync progress goes out on the channel the desktop host uses, so app.js
    // can watch page-by-page counts the same way in both builds
    if (kind === 'resync') { emit('engine:resync', payload); return; }
    if (kind !== 'item:new') return;
    if (manager.settings.localSync?.enabled && manager.settings.localSync.role === 'phone') {
      try {
        const notified = { ...(manager.state.localSyncNotified || {}), [payload.id]: Date.now() };
        const keys = Object.keys(notified);
        for (const key of keys.slice(0, Math.max(0, keys.length - 1000))) delete notified[key];
        manager.store.replaceState({ ...manager.state, localSyncNotified: notified });
        manager.state.localSyncNotified = notified;
      } catch (error) {
        manager.log(`Local sync alert deduplication failed: ${error.message}`, 'error');
      }
    }
    deliver(payload);
    emit('feed:new', { item: payload, notify: true, urgent: String(payload.kind || '').startsWith('live') });
  }

  async function ensureNotifPermission() {
    const LN = typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.LocalNotifications;
    if (!LN) return 'none';
    try {
      const cur = await LN.checkPermissions();
      if (cur.display === 'granted') return 'granted';
      const req = await LN.requestPermissions();
      return req && req.display === 'granted' ? 'granted' : 'denied';
    } catch (e) {
      return 'error:' + e.message;
    }
  }

  async function deliver(item, strict = false) {
    // native notification when the Capacitor plugin exists, otherwise the
    // configured outbound forwarder (ntfy / telegram / webhook)
    const LN = typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.LocalNotifications;
    if (LN) {
      try {
        await LN.schedule({
          notifications: [
            {
              id: Math.abs(hash32(item.id)),
              title: item.kind === 'live_start' ? '🔴 开播 · ' + (item.accountLabel || '') : item.accountLabel || item.title,
              body: String(item.text || item.title || '').slice(0, 200),
              largeBody: String(item.text || '').slice(0, 400),
              smallIcon: 'ic_stat_icon_config_sample',
              iconColor: '#ff5f6d',
              extra: { url: item.url || '' },
            },
          ],
        });
      } catch (e) {
        manager.log('Local notification failed: ' + e.message, 'error');
        if (strict) throw e;
      }
    } else if (strict) throw new Error('Local notifications are unavailable');
    // /mute from the bot also silences the local banner while the window is open
    if (onNotify && !(mutedUntil && Date.now() < mutedUntil)) onNotify(item);
  }

  const listeners = {};
  function emit(ch, data) {
    (listeners[ch] || []).forEach((f) => f(data));
  }

  const api = {
    platform: 'web',
    async state() {
      return {
        settings: require('../core/config').redact(manager.settings),
        statuses: Object.values(manager.statuses),
        items: manager.feed({ limit: 200 }),
        live: manager.liveBoard(),
        unread: manager.unreadCounts().all,
        paused: false,
        sources: ADAPTERS.map((a) => ({ source: a.source, label: a.label, icon: a.icon, kind: a.kind })),
        app: { version: '1.0.0-web', dataDir: 'localStorage', electron: '-', chrome: (navigator.userAgent.match(/Chrome\/([\d.]+)/) || [])[1] || '-' },
      };
    },
    feed: (f) => manager.feed(f || {}),
    monitors: () => monitors.list(),
    monitorAdd: (link) => monitors.add(link),
    monitorRemove: (selector) => monitors.remove(selector),
    markRead: (ids) => manager.markRead(ids),
    clearFeed: (s) => manager.clearFeed(s),
    housekeepQQ: (options) => manager.housekeepQQ(options),
    async setSettings(patch) {
      manager.saveSettings(patch);
      return require('../core/config').redact(manager.settings);
    },
    async removeTalent(key) {
      return { ok: true, settings: require('../core/config').redact(manager.removeTalent(key)) };
    },
    async loadOlder(source, accountKey) {
      const res = await manager.loadOlder(source, accountKey);
      emit('history:done', { source, results: res.results });
      return res;
    },
    // same engine call the desktop IPC handler uses, so both hosts stay in sync;
    // falsy `days` means "use the configured backfill window"
    resync: (source, days) => manager.resync(source || 'all', { days }),
    integrity: async () => integritySnapshot(manager.store),
    /* ---- Telegram bot surface (mirrors the desktop tg:* IPC handlers) ----
       A web page must never spawn a background long-poller, so everything here
       either drives an attached in-process bot or says so via one helper shape. */
    tgStatus: async () => (tgBot ? { ...(tgBot.status ? tgBot.status() : {}), mutedUntil } : tgStatusFallback()),
    tgTest: async () => tgBot.getMe(),
    tgSend: async (text) =>
      text
        ? tgBot.send(String(text))
        : tgBot.sendAlert({
            emoji: '🔔',
            name: 'やーちゃん',
            title: '测试图片通知',
            text: '这是一条用于测试图片通知的示例内容。',
            url: 'https://space.bilibili.com/1377545740/dynamic',
          }),
    tgSetChat: async (chatId) => {
      const id = String(chatId == null ? '' : chatId).trim();
      if (!id) return { ok: false, error: 'chat id 为空' };
      manager.saveSettings({ forward: { telegramChat: id } });
      return { ok: true, chatId: id };
    },
    tgStart: async () => (manager.syncSuspended || phoneConnected) ? { ok: false, error: '桌面端正在运行，手机机器人已暂停' } : tgBot.start(),
    tgStop: async () => tgBot.stop(),
    tgMute: async (minutes) => {
      mutedUntil = Number(minutes) > 0 ? Date.now() + Number(minutes) * 60000 : 0;
      return { ok: true, until: mutedUntil };
    },
    history: () => manager.historyPayload(),
    async qqClipTest(text) {
      return manager.ingestClipboard(String(text || ''), { hashSeed: 'manual' });
    },
    async qqClipStatus() {
      return { running: manager.settings.qq.mode === 'clipboard', mode: manager.settings.qq.mode, pollMs: manager.settings.qq.clipPollMs || 1200, sample: '' };
    },
    async clipCandidates() {
      return manager.clipCandidates || [];
    },
    async adoptCandidate(index, talentKey) {
      const r = manager.adoptClipCandidate(index, talentKey);
      return r;
    },
    async check(s) {
      if (!s || s === 'all') {
        await Promise.all(ADAPTERS.map((a) => manager.check(a.source)));
        return manager.statuses;
      }
      return manager.check(s);
    },
    httpFlavor: httpFn === webHttp ? 'fetch' : 'injected/native',
    loginBrowser: async () => ({ ok: false, error: 'WebView 构建没有内置浏览器会话；请在设置里填写 Cookie / token，或用桌面端登录' }),
    browserStatus: async () => ({}),
    inspectTalent: (row) => inspect(httpFn, row || {}),
    addTalent: async (text) => {
      const res = await addFromText(httpFn, manager.settings.talents, String(text || ''));
      if (!res.error) manager.saveSettings({ talents: res.talents });
      return res;
    },
    testForward: () =>
      forwarder.send({
        kind: 'post',
        source: 'test',
        accountLabel: 'やーちゃん Watch',
        title: '测试推送 · やーちゃん Watch',
        text: '如果你在手机上看到这条，说明转发配置正确。',
        url: 'https://ntfy.sh',
        ts: Date.now(),
        urgent: true,
      }),
    forwardStats: () => ({ enabled: forwarder.enabled, provider: manager.settings.forward.provider, ...forwarder.stats }),
    mobileStatus: async () => ({ running: false, enabled: false, error: '手机页面由桌面端提供' }),
    localSyncStatus: async () => localSyncStatus(),
    async localSyncSetIndependentForwarding(enabled) {
      if (typeof enabled !== 'boolean') throw new Error('Invalid independent forwarding setting');
      manager.saveSettings({ phoneSync: { independentForwarding: enabled } });
      updatePhoneMonitoring();
      return localSyncStatus();
    },
    async localSyncNow() {
      if (!phoneSync) throw new Error('Phone is not paired');
      await phoneSync.runOnce();
      return localSyncStatus();
    },
    async localSyncPair(code) {
      if (!localTransport()) throw new Error('Local sync is available only in the Android app');
      if (manager.settings.localSync?.enabled) throw new Error('Local sync is already configured');
      const state = { ...manager.state };
      delete state.localSyncCursor;
      delete state.localSyncNotified;
      delete state.localSyncForwarded;
      manager.store.replaceState(state);
      delete manager.state.localSyncCursor;
      delete manager.state.localSyncNotified;
      delete manager.state.localSyncForwarded;
      manager.configureLocalSync('phone', String(code || '').trim(), newPairingCode());
      phoneSync = makePhoneSync();
      await phoneSync.start();
      return localSyncStatus();
    },
    async localSyncStop() {
      manager.disableLocalSync();
      if (phoneSync) phoneSync.stop();
      phoneSync = null;
      phoneConnected = false;
      if (engineStarted && manager.syncSuspended) manager.setSyncSuspended(false);
      startTelegram();
      return localSyncStatus();
    },
    exportJson: () => JSON.stringify(manager.exportJson()),
    openExternal: (u) => {
      if (/^https?:\/\//i.test(u || '')) window.open(u, '_blank', 'noopener');
      return true;
    },
    autostart: async () => false,
    quit: async () => {},
    logTail: async () => manager.logBuffer.slice(-120),
    pause: async () => false,
    on: (channel, fn) => {
      const map = { feed: 'feed:new', status: 'engine:status', sound: 'play:sound' };
      const ch = map[channel] || channel;
      (listeners[ch] = listeners[ch] || []).push(fn);
      return () => {
        listeners[ch] = (listeners[ch] || []).filter((f) => f !== fn);
      };
    },
    async start() {
      if (engineStarted) return true;
      const perm = await ensureNotifPermission();
      if (perm !== 'none') manager.log(`Notification permission: ${perm}`);
      engineStarted = true;
      if (manager.settings.localSync?.enabled && manager.settings.localSync.role === 'phone') {
        manager.setSyncSuspended(true);
        phoneSync = makePhoneSync();
        await phoneSync.start();
      } else {
        manager.start();
      }
      return true;
    },
    notifPermission: ensureNotifPermission,
    stop() {
      engineStarted = false;
      if (phoneSync) phoneSync.stop();
      phoneConnected = false;
      if (manager.settings.localSync?.enabled) tgBot.stop();
      manager.stop();
    },
    manager,
  };
  return api;
}

function hash32(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return h;
}

/**
 * Same shape the desktop IPC handler returns. A storage backend that predates the
 * integrity layer (or an injected mock store) is reported as `unsupported` rather
 * than throwing, so the UI can just hide the badge.
 */
function integritySnapshot(store) {
  const rep = typeof store?.integrityReport === 'function' ? store.integrityReport() : null;
  return rep ? { ok: true, ...rep } : { ok: true, unsupported: true };
}

/** one unsupported-operation shape for all tg:* web fallbacks (never throws) */
function tgUnsupported(msg) {
  return { ok: false, error: msg || '当前运行环境不支持 Telegram 长轮询，请在桌面版使用' };
}

/** empty TelegramBot.status() clone: the strip renders "已停止 / ✗" instead of crashing */
function tgStatusFallback() {
  return {
    running: false, configured: false, hasToken: false, chatId: '', chats: [],
    lastChatId: '', lastGroupId: '', offset: 0, lastPollError: '', fatal: '',
    nextPollAt: 0, api: '', commandsEnabled: false, unsupported: true,
    stats: { sent: 0, failed: 0, updates: 0, commands: 0, lastAt: 0, lastError: '', lastStatus: 0, nextPollAt: 0 },
  };
}

if (typeof window !== 'undefined') {
  window.YWEngine = { createEngine, webHttp, nativeHttp };
  if (!window.yw) {
    try {
      // ?offline=1 uses bundled fixtures (demo / CI); a packaged app uses
      // Capacitor's native HTTP, a plain browser falls back to fetch
      const wantOffline = /[?&]offline=1/.test(location.search);
      const http = wantOffline ? require('./offlineFixtures').makeOfflineHttp() : undefined;
      const e = createEngine({ http });
      if (wantOffline) {
        // demo mode: give the X strategy something to bite on so the timeline is full
        e.manager.saveSettings({ twitter: { bearer: 'offline-demo-token' } });
      }
      window.yw = e;
      window.__ywEngine = e;
      Promise.resolve(e.start()).catch((err) => console.warn('engine start:', logText(err && err.message)));
    } catch (err) {
      console.error('engine boot failed', logText(err.stack || err.message));
    }
  }
}

module.exports = { createEngine, webHttp, nativeHttp, integritySnapshot };
