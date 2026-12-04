'use strict';
/** Default settings, deep-merge with user file, secret redaction for logs/UI. */
const { TALENTS, deriveAccounts, mergeAccounts } = require('./talent');

const DEFAULTS = {
  version: 2,
  talents: TALENTS,
  general: {
    notifications: true,
    sound: true,
    notifyOnPosts: true,
    notifyOnLive: true,
    notifyOnUpload: true,
    quietHours: { enabled: false, from: '23:00', to: '07:00' },
    keywordAlerts: ['配信', '直播', 'LIVE', 'ガチャ', '緊急'],
    onlyMentions: false,
    minimizeToTray: true,
    startHidden: false,
    autostart: false,
    maxItems: 600,
    theme: 'light', // 'light' | 'dark' | 'sys'  (v1.2 default flipped: the dark theme was hard to read)
    fontScale: 110, // 100 = tiny, 115 = comfortable default, up to 170
    density: 'comfortable', // 'comfortable' | 'compact'
    // 初次抓取回溯天数；每次「载入更早」再往前提同样天数
    backfillDays: 7,
    autoCleanup: true,
    historyChunkDays: 0, // 0 = 与 backfillDays 相同
    historyAutoPull: false, // 自动补历史（默认仅手动点击时）
  },
  browser: {
    // Browser-session fallback (real Chromium inside this app). Needed for
    // sources that block plain HTTP scrapers (Bilibili risk control, X).
    enabled: true,
    autoHeal: true,
    bilibiliCookies: '',
  },
  twitter: {
    enabled: true,
    intervalMs: 120000,
    strategy: 'auto', // auto | browser | syndication | api | rss
    bearer: '', // optional X API v2 bearer token
    authCookie: '', // optional auth_token cookie for GraphQL path
    ct0: '', // optional CSRF token (ct0 cookie) paired with authCookie
    rssUrl: '', // optional RSSHub / Nitter feed base, e.g. https://rss.example.com/twitter/user
    accounts: [], // derived from `talents` unless the user edits them explicitly
  },
  bilibiliDynamic: {
    enabled: true,
    intervalMs: 180000,
    strategy: 'auto', // auto | api | browser
    accounts: [],
  },
  bilibiliLive: {
    enabled: true,
    intervalMs: 45000,
    strategy: 'api', // api | auto | browser
    accounts: [],
  },
  youtube: {
    enabled: true,
    intervalMs: 120000,
    channelId: 'UC5k7bnDqybM_etGKfVMXWvQ',
    handle: '@Ya-chan',
    notifyUploads: true,
    liveStrategies: ['live_stream', 'innertube', 'html'],
    accounts: [],
  },
  twitch: {
    enabled: true,
    intervalMs: 120000,
    accounts: [],
  },
  network: {
    // empty = direct connection (what the app did before). Bilibili/YouTube work like
    // this in most regions; X usually cannot, because api.x.com is unreachable directly
    // and Node's global fetch ignores the system proxy the user's browser relies on.
    proxy: '',
    testTargets: ['https://api.x.com', 'https://x.com', 'https://api.bilibili.com', 'https://www.youtube.com', 'https://www.missevan.com'],
  },

  telegram: {
    // The bot's identity is forward.telegramToken / forward.telegramChat — one place
    // to paste a token, no second copy that can drift out of date.
    alerts: false, // also push alerts through the bot (skipped when forwarder already is telegram)
    commands: true, // long-poll getUpdates and answer /status /sync /latest /mute
    urgentOnly: true, // alerts only for 开播/关键词 unless this is off
    silent: false, // disable_notification on pushed alerts
    preview: false, // link previews
    pollTimeout: 25, // getUpdates long-poll seconds (0..50)
    apiBase: 'https://api.telegram.org', // point at a mirror/proxy if api.telegram.org is blocked
    allowChats: [], // extra chat ids allowed to issue commands
    bootstrap: true, // before a chat_id is configured, reply to whoever says /start
  },

  forward: {
    enabled: false,
    provider: 'ntfy', // ntfy | telegram | pushover | webhook
    server: 'https://ntfy.sh',
    topic: '',
    ntfyToken: '',
    telegramToken: '',
    telegramChat: '',
    telegramPhoto: true, // Telegram 转发使用图片通知；关闭时保留文字通知
    telegramPreview: true, // 纯文字通知保留链接预览卡片
    telegramLink: false, // 另发链接文字消息
    telegramNoPreview: false, // 旧字段名，保留兼容（等价于 telegramPreview: false）
    pushoverApp: '',
    pushoverUser: '',
    webhookUrl: '',
    webhookToken: '',
    sendLive: true,
    sendPosts: true,
    sendVideos: true,
    maxPerMinute: 8, // ordinary posts; 开播/关键词命中不受限制
  },
  mobile: {
    // optional read-only phone view served by this machine over the LAN
    enabled: false,
    port: 8790,
    token: '',
  },
  phoneSync: {
    independentForwarding: false,
  },
  missevan: {
    enabled: true,
    intervalMs: 300000,
    strategy: 'auto', // auto | api | browser
    pageSize: 30,
    accounts: [],
  },
  qq: {
    enabled: true,
    intervalMs: 0, // push-based
    mode: 'bridge', // bridge | gateway | bot
    bridgePort: 8789,
    bridgeToken: '',
    botAppId: '',
    botSecret: '',
    // clipboard capture rules (mode: 'clipboard')
    clipPollMs: 1200,
    clipMinLen: 4,
    clipMaxLen: 2000,
    clipRequireKeyword: true,
    clipKeywords: [],
    clipIgnore: ['密码', 'password', '验证码'],
    guildIds: [],
    channelIds: [],
    // official gateway: intents bitmask + 沙箱 switch (see core/qqGateway.js)
    sessionUrl: '', // QQ 网页版频道页（登录后自动读取，适合你只是成员的频道）
    intents: 0, // 0 = default (PUBLIC_GUILD_MESSAGES|GUILD_MESSAGES)
    sandbox: false,
    accounts: [],
  },
};

function isObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function merge(base, over) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  if (!isObj(over)) return over === undefined ? out : over;
  for (const k of Object.keys(over)) {
    if ((k === 'accounts' || k === 'talents') && Array.isArray(over[k])) {
      out[k] = k === 'talents' ? reconcileTalents(base[k] || [], over[k]) : reconcileAccounts(base[k] || [], over[k]);
    } else if (isObj(over[k]) && isObj(base[k])) {
      out[k] = merge(base[k], over[k]);
    } else if (over[k] !== undefined) {
      out[k] = over[k];
    }
  }
  return out;
}

/** patch a named list by its `key`, so {talents:[{key:'kanoa',enabled:false}]} works */
function samePerson(a, b) {
  const eq = (x, y) => x && y && String(x) === String(y);
  if (eq(a.biliUid, b.biliUid)) return true;
  if (eq(a.biliRoom, b.biliRoom)) return true;
  if (a.twitchHandle && b.twitchHandle && String(a.twitchHandle).toLowerCase() === String(b.twitchHandle).toLowerCase()) return true;
  return (a.xHandles || []).some((h) => (b.xHandles || []).some((x) => x.toLowerCase() === String(h).toLowerCase()));
}

function reconcileTalents(defs, user) {
  const out = defs.map((d) => ({ ...d }));
  for (const u of user) {
    let i = out.findIndex((d) => d.key === u.key);
    if (i < 0) i = out.findIndex((d) => u.key && samePerson(d, u)); // survive key drift
    if (i >= 0) out[i] = { ...out[i], ...u, key: out[i].key, xHandles: u.xHandles ?? out[i].xHandles };
    else if (u.key) out.push({ ...u });
  }
  return out;
}

/** collapse accidental duplicates of the same person (same uid/room/handle) */
function dedupeTalents(list) {
  const out = [];
  for (const t of list) {
    const i = out.findIndex((d) => d.key !== t.key && samePerson(d, t));
    if (i < 0) {
      out.push({ ...t });
      continue;
    }
    const keep = out[i];
    keep.biliUid = keep.biliUid || t.biliUid;
    keep.biliRoom = keep.biliRoom || t.biliRoom;
    keep.youtubeHandle = keep.youtubeHandle || t.youtubeHandle;
    keep.youtubeChannelId = keep.youtubeChannelId || t.youtubeChannelId;
    keep.twitchHandle = keep.twitchHandle || t.twitchHandle;
    keep.qqChannel = keep.qqChannel || t.qqChannel;
    keep.xHandles = [...new Set([...(keep.xHandles || []), ...(t.xHandles || [])])];
    keep.enabled = keep.enabled !== false && t.enabled !== false ? true : keep.enabled !== false;
  }
  return out;
}

/** keep default accounts (with their metadata) but honour user edits/additions */
function reconcileAccounts(defs, user) {
  const byKey = new Map(user.map((a) => [a.key || a.username || String(a.mid || a.roomId), a]));
  const out = defs.map((d) => ({ ...d, ...(byKey.get(d.key) || {}), key: d.key }));
  for (const a of user) {
    const k = a.key || a.username || String(a.mid || a.roomId || '');
    if (!out.some((o) => o.key === k)) out.push({ enabled: true, label: k, ...a, key: k });
  }
  return out;
}

function normalize(user) {
  const cfg = merge(structuredClone(DEFAULTS), user || {});
  // Legacy lists are patches; a list saved after removal is authoritative.
  if (user?.talentsComplete === true && Array.isArray(user.talents)) {
    cfg.talents = reconcileTalents([], user.talents);
  }
  if (user?.forward?.telegramPhoto === false && user.forward.telegramLink === undefined) cfg.forward.telegramLink = true;
  cfg.general.maxItems = Math.max(50, Math.min(5000, Number(cfg.general.maxItems) || 600));
  const { clampDays } = require('./history');
  cfg.network = cfg.network || {};
  cfg.network.proxy = String(cfg.network.proxy || '').trim();
  if (cfg.network.proxy && !/^https?:\/\/[\w.@:\-]+/.test(cfg.network.proxy)) cfg.network.proxy = '';
  cfg.telegram = cfg.telegram || {};
  cfg.telegram.pollTimeout = Math.max(0, Math.min(50, Number(cfg.telegram.pollTimeout) || 25));
  cfg.telegram.commands = cfg.telegram.commands !== false;
  cfg.telegram.bootstrap = cfg.telegram.bootstrap !== false;
  if (!/^https:\/\/[\w.-]+/.test(String(cfg.telegram.apiBase || ''))) cfg.telegram.apiBase = 'https://api.telegram.org';
  cfg.telegram.allowChats = (cfg.telegram.allowChats || []).map(String).filter((x) => /^-?\d{2,22}$/.test(x));

  cfg.general.backfillDays = clampDays(cfg.general.backfillDays);
  cfg.general.autoCleanup = cfg.general.autoCleanup !== false;
  cfg.general.theme = ['light', 'dark', 'sys'].includes(cfg.general.theme) ? cfg.general.theme : 'light';
  cfg.general.fontScale = Math.max(85, Math.min(180, Math.round(Number(cfg.general.fontScale) || 110)));
  cfg.general.density = cfg.general.density === 'compact' ? 'compact' : 'comfortable';
  cfg.general.historyChunkDays = cfg.general.historyChunkDays
    ? clampDays(cfg.general.historyChunkDays)
    : cfg.general.backfillDays;

  // the talent rows decide WHO is monitored; per-source `accounts` only carry
  // edits (custom label / disabled / an extra id) on top of what they derive
  cfg.talents = dedupeTalents(
    (cfg.talents || []).map((t) => ({
      ...t,
      enabled: t.enabled !== false,
      xHandles: (t.xHandles || []).filter(Boolean).map((h) => String(h).replace(/^@/, '')),
    }))
  );
  const derived = deriveAccounts(cfg.talents);
  cfg.mobile.port = Math.max(1024, Math.min(65535, Number(cfg.mobile.port) || 8790));
  for (const key of ['twitter', 'bilibiliDynamic', 'bilibiliLive', 'youtube', 'twitch', 'qq', 'missevan']) {
    const s = cfg[key];
    const min = key === 'qq' ? 0 : 15000;
    s.enabled = !!s.enabled;
    if (key !== 'qq') s.intervalMs = Math.max(min, Number(s.intervalMs) || DEFAULTS[key].intervalMs);
    const legacy = s.accounts || (key === 'bilibiliLive' ? s.rooms : null) || [];
    const overrides = key === 'twitch'
      ? legacy.filter((a) => !a.talent || derived.twitch.some((d) => d.key === a.key))
      : legacy;
    const merged = mergeAccounts(derived[key], overrides).filter((a) => a.enabled !== false);
    // two people pointing at the same account would double-poll one feed and the second
    // one's rows would be deduped away forever - keep one entry and remember both names
    const uniq = new Map();
    for (const a of merged) {
      const k = String(a.key || a.username || a.mid || a.roomId || '');
      if (!k) continue;
      if (uniq.has(k)) {
        const prev = uniq.get(k);
        if (a.label && prev.label !== a.label && !prev.label.includes(a.label)) prev.label = `${prev.label} / ${a.label}`;
        continue;
      }
      uniq.set(k, a);
    }
    s.accounts = [...uniq.values()];
    if (key === 'bilibiliLive') s.rooms = s.accounts;
  }

  // an announcement naming a talent is always worth breaking quiet hours for
  const names = [];
  for (const t of cfg.talents.filter((x) => x.enabled !== false)) {
    const full = String(t.name || '').trim();
    if (full) names.push(full);
    const cjk = full.replace(/[A-Za-z0-9\s()/@._-]+/g, '');
    if (cjk.length >= 2 && cjk !== full) names.push(cjk);
  }
  cfg.general.keywordAlerts = [...new Set([...(cfg.general.keywordAlerts || []), ...names])];
  return cfg;
}

/** where secrets live, so redact/applyEdits stay generic */
const SECRET_GROUPS = {
  twitter: ['bearer', 'authCookie', 'ct0'],
  browser: ['bilibiliCookies'],
  qq: ['botSecret', 'bridgeToken'],
  forward: ['ntfyToken', 'telegramToken', 'pushoverApp', 'pushoverUser', 'webhookToken'],
  mobile: ['token'],
  localSync: ['code'],
};

/** Replace secret values with a presence marker so settings can be sent to the UI. */
function redact(cfg) {
  const out = structuredClone(cfg);
  for (const [group, keys] of Object.entries(SECRET_GROUPS)) {
    for (const k of keys) {
      const v = out[group] && out[group][k];
      if (typeof v === 'string' && v) out[group][k] = '__SET__'; // never leak a tail of the secret
    }
  }
  if (out.localSync) delete out.localSync.records;
  return out;
}

/** Apply an edited settings payload, keeping existing secrets when UI sent back the marker. */
function applyEdits(current, edits) {
  const clean = structuredClone(current);
  for (const [group, keys] of Object.entries(SECRET_GROUPS)) {
    if (!edits[group]) continue;
    for (const k of keys) {
      const v = edits[group][k];
      if (typeof v === 'string' && v.startsWith('__SET__')) edits[group][k] = (clean[group] || {})[k] || '';
    }
  }
  return normalize(merge(clean, edits));
}

module.exports = { DEFAULTS, normalize, redact, applyEdits, merge, SECRET_GROUPS, dedupeTalents, reconcileTalents };
