'use strict';
/* Renderer logic. Talks to main through window.yw (preload); when opened in a
   plain browser (npm run webdev) demo.js installs window.__DEMO_API__ instead. */

/* single date implementation, loaded from timefmt.js; guarded so a missing
   script can never blank the whole UI (the crash-on-boot class of bug) */
const YWT =
  window.YWT ||
  (() => {
    console.error('timefmt.js missing; falling back to minimal date formatting');
    const pad = (n) => String(n).padStart(2, '0');
    const fmtCN = (ts, withTime = true) => {
      const t = Number(ts) || 0;
      if (!t) return '未知时间';
      const d = new Date(t);
      const s = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
      return withTime ? `${s} ${pad(d.getHours())}:${pad(d.getMinutes())}` : s;
    };
    return { fmtCN, fmtDateTime: (t) => fmtCN(t), fmtShort: (t) => (t ? fmtCN(t) : '时间未知'), dayLabel: (t) => (t ? fmtCN(t, false) : '时间未知'), rel: () => '' };
  })();
const { fmtCN, fmtDateTime, fmtShort, dayLabel, rel, liveEndLine } = YWT;
const api = window.yw || window.__DEMO_API__;
const SOURCE_META = {
  twitter: { label: 'X (Twitter)', icon: '𝕏', cls: 'x' },
  bilibili: { label: 'Bilibili', icon: '📝', cls: 'bilibiliDynamic', sources: ['bilibiliDynamic', 'bilibiliLive'] },
  bilibiliDynamic: { label: 'Bilibili 动态', icon: '📝', cls: 'bilibiliDynamic' },
  bilibiliLive: { label: 'Bilibili 直播', icon: '🔴', cls: 'bilibiliLive' },
  youtube: { label: 'YouTube', icon: '▶️', cls: 'youtube' },
  twitch: { label: 'Twitch', icon: '🟣', cls: 'twitch' },
  qq: { label: 'QQ 消息 / 频道', icon: '🐧', cls: 'qq' },
  missevan: { label: 'MissEvan 猫耳FM', icon: '🎧', cls: 'missevan' },
  test: { label: '测试', icon: '🧪', cls: 'qq' },
};
const KINDS = [
  { id: 'all', label: '全部' },
  { id: 'live', label: '开播/下播' },
  { id: 'post', label: '图文动态' },
  { id: 'video', label: '视频' },
];
const store = {
  items: [], statuses: [], live: [], settings: null, app: {}, bridge: {},
  paused: false, tab: 'feed', source: 'all', kind: 'all', query: '', keywords: [],
  talent: 'all', identities: {}, history: {}, loading: {},
  resync: { running: false, scope: 'all', days: 0, started: 0, ms: 0, live: {}, results: null },
};

/* -------------------------------- helpers -------------------------------- */
const $ = (id) => document.getElementById(id);
const el = (t, c, h) => { const n = document.createElement(t); if (c) n.className = c; if (h !== undefined) n.innerHTML = h; return n; };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function sourceKeys(source) {
  return SOURCE_META[source]?.sources || [source];
}
function platformFor(source) {
  return Object.keys(SOURCE_META).find((key) => SOURCE_META[key].sources?.includes(source)) || source;
}
function platformKeys() {
  return Object.keys(SOURCE_META).filter((key) => key !== 'test' && platformFor(key) === key);
}
function sourceEnabled(source) {
  return sourceKeys(source).some((key) => !!store.settings?.[key]?.enabled);
}
const fmtNum = (n) => { n = Number(n) || 0; return n >= 1e4 ? (n / 1e4).toFixed(1) + 'w' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n); };
const clock = (ts) => fmtCN(ts, true);

function timeAgo(ts) {
  if (!ts) return '';
  const m = Math.round((Date.now() - Number(ts)) / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return `${m} 分钟前`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.round(h / 24);
  return d < 8 ? `${d} 天前` : fmtCN(ts, false);
}
function talentName(item) {
  const k = talentOf(item);
  const t = (store.settings?.talents || []).find((x) => x.key === k);
  return t ? t.name : '';
}
/**
 * Who does this row belong to? Anything the user monitors can have several people in one
 * list, so a card must always name one: talent name (from the monitored-persons table) →
 * account label → post author → account id, and never a dangling separator or a blank.
 */
function displayName(item) {
  const tn = talentName(item);
  if (tn) return tn;
  const label = String(item.accountLabel || '').trim();
  // derived labels look like「やーちゃん · B站动态」- the person is the first part
  if (label && label !== 'Bilibili') return label.split(' · ')[0].trim() || label;
  const author = String(item.author || '').trim();
  if (author) return author;
  const acc = String(item.accountId || item.accountKey || '').trim();
  if (acc && /^\d+$/.test(acc)) return `UID ${acc}`;
  if (acc) return `@${acc.replace(/^@/, '')}`;
  return '未命名账号';
}

function sourceTail(item) {
  const m = SOURCE_META[item.source];
  if (!m) return '';
  if (item.source === 'bilibiliLive') return `直播 ${(item.accountId || '').toString().replace(/^\/+/, '')}`;
  return m.label;
}

/**
 * The stored accountLabel already reads「小小桃纸哟 · 直播 22725947」. Using it as both the
 * name and the tail produced 「小小桃纸哟 · 小小桃纸哟 · 直播 22725947」 in the card header,
 * which looked like the same person listed twice.
 */
function tailFor(item, name) {
  let tail = String(sourceTail(item) || '');
  if (name && tail.startsWith(name)) tail = tail.slice(name.length).replace(/^[\s·、-]+/, '');
  return tail;
}

function whoHtml(item) {
  const rawName = displayName(item);
  const name = esc(rawName);
  const tail = esc(tailFor(item, rawName));
  const multi = ((store.settings?.talents || []).filter((t) => t.enabled !== false).length || 0) > 1;
  const dot = talentColor(item);
  return `<span class="tn"${dot ? ` style="color:${dot}"` : ''}>${name}</span>` + (tail ? `<span class="wsep">·</span><span class="wsrc">${tail}</span>` : '') + (multi && dot ? '' : '');
}

/** stable per-person colour so a mixed feed is scannable at a glance */
function talentColor(item) {
  const name = displayName(item) || '?';
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  const hue = h % 360;
  const light = (store.settings?.general?.theme || document.documentElement.dataset.theme) === 'light' ? '34%' : '70%';
  return `hsl(${hue} 62% ${light})`;
}

const oldestDays = (w) => (w.oldest ? Math.round((Date.now() - w.oldest) / 864e5) : 0);

/**
 * Live timing line. The point is to remove the ambiguity of "is she still streaming?" -
 * so a running stream shows when it began and for how long, and a finished one always
 * shows both ends. `observed` starts are labelled as such instead of pretending we know
 * the platform's own start stamp.
 */
function liveTimesHtml(it, now = Date.now()) {
  const ex = it.extra || {};
  if (it.kind === 'live_upcoming') {
    return `<div class="livetimes">📅 ${ex.scheduledStartTs ? `预定开播 ${esc(fmtCN(ex.scheduledStartTs, true))}` : '开播时间待定'}</div>`;
  }
  const start = Number(ex.startTs) || 0;
  if (!start && !ex.durationMin) return '';
  const hm = (t) => {
    const d = new Date(t);
    return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  const dur = (ms) => {
    const m = Math.max(0, Math.round(ms / 60000));
    return m >= 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${m} 分`;
  };
  const fmtMin = (m) => (m >= 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${m} 分`);
  const bits = [];
  if (start && it.kind !== 'live_end') bits.push(`🕒 开播 ${hm(start)}${ex.startSource === 'observed' ? '（首次检测到）' : ''}`);
  if (it.kind === 'live_end') {
    // reuse the core formatter so the card, the desktop popup and Telegram cannot drift
    const line = liveEndLine(it);
    if (line) bits.push(line);
  } else if (it.live) {
    // prefer the platform's own running time; `pollDelayMin` only says how long our own
    // polling gap was, so the user can tell app downtime apart from late detection
    const running = Number(ex.runningMin) || (start ? Math.max(0, Math.round((now - start) / 60000)) : 0);
    bits.push(start ? `正在进行 · 已播 ${fmtMin(running)}` : '正在直播');
    if (Number.isFinite(ex.pollDelayMin) && ex.pollDelayMin > 1) bits.push(`距上次检查 ${fmtMin(ex.pollDelayMin)}`);
  }
  return `<div class="livetimes">${bits.map((b) => esc(b)).join('<span class="ltsep"> · </span>')}</div>`;
}

function kindLabel(k, it) {
  const map = { post: '动态', video: '视频', live_start: '开播', live_end: '下播', live_update: '直播中更新', live_upcoming: '直播预告' };
  if (k === 'post' && it && it.source === 'youtube') return '帖子';
  if (k === 'post' && it && it.source === 'missevan') return '声音';
  return map[k] || k || '';
}
function highlight(text) {
  let out = esc(text);
  for (const w of store.keywords.filter(Boolean)) {
    try {
      out = out.replace(new RegExp(esc(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), (m) => `<mark>${m}</mark>`);
    } catch {}
  }
  return out;
}
function postTextHtml(item) {
  const text = item.source === 'twitter'
    ? String(item.text || '').replace(/\r\n?/g, '\n').replace(/\n(?:[ \t]*\n){2,}/g, '\n\n')
    : item.text;
  const emojis = new Map((Array.isArray(item.extra?.emojis) ? item.extra.emojis : [])
    .filter((emoji) => emoji && typeof emoji.text === 'string' && emoji.text &&
      typeof emoji.url === 'string' && /^https:\/\//.test(emoji.url))
    .map((emoji) => [emoji.text, emoji.url]));
  if (!emojis.size) return highlight(text);
  const codes = [...emojis.keys()].sort((a, b) => b.length - a.length)
    .map((code) => code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return String(text || '').split(new RegExp('(' + codes.join('|') + ')', 'g'))
    .map((part) => emojis.has(part)
      ? `<img class="inline-emoji" referrerpolicy="no-referrer" src="${esc(emojis.get(part))}" alt="${esc(part)}" title="${esc(part)}">`
      : highlight(part))
    .join('');
}
function titleOf(item) {
  const s = SOURCE_META[item.source] || { label: item.source, icon: '•' };
  if (item.kind === 'live_start') return `🔴 开播 · ${item.accountLabel || s.label}`;
  if (item.kind === 'live_end') return `⏹ 下播 · ${item.accountLabel || s.label}`;
  if (item.kind === 'video') return `▶️ 新视频 · ${item.accountLabel || s.label}`;
  if (item.source === 'bilibiliDynamic') return `📝 ${displayName(item)} · 新动态`;
  return `${s.icon} ${item.accountLabel || s.label}`;
}
function toast(item, urgent) {
  const t = el('div', 'toast' + (urgent ? ' live' : ''));
  t.innerHTML = `<b>${esc(titleOf(item))}</b><span>${esc(String(item.text || item.title || '').slice(0, 120))}</span>`;
  t.onclick = () => { if (item.url) api.openExternal(item.url); t.remove(); };
  $('toasts').appendChild(t);
  setTimeout(() => t.remove(), urgent ? 14000 : 6500);
}
let actx = null;
function beep(kind) {
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    const seq = kind === 'live' ? [[880, 0], [1174, 0.13], [1568, 0.26]] : [[660, 0]];
    for (const [f, off] of seq) {
      const o = actx.createOscillator(), g = actx.createGain();
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, actx.currentTime + off);
      g.gain.exponentialRampToValueAtTime(0.16, actx.currentTime + off + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, actx.currentTime + off + 0.22);
      o.connect(g); g.connect(actx.destination);
      o.start(actx.currentTime + off); o.stop(actx.currentTime + off + 0.24);
    }
  } catch {}
}
const setStatus = (m) => { $('statusLeft').textContent = m; };

/* ----------------------------- appearance ------------------------------- */
/**
 * Theme + text size. fontScale is applied as CSS zoom on the root so every
 * metric (card padding, thumbnails, sidebar) scales together instead of only
 * the glyphs — the previous theme was readable-ish but physically too small.
 */
function resolveTheme(mode, prefersDark) {
  const m = mode || 'light';
  if (m === 'sys') return prefersDark ? 'dark' : 'light';
  return m === 'dark' ? 'dark' : 'light';
}
function applyAppearance() {
  const g = (store.settings && store.settings.general) || {};
  const prefersDark =
    typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = resolveTheme(g.theme, prefersDark);
  const r = document.documentElement;
  r.dataset.theme = theme;
  r.dataset.density = g.density === 'compact' ? 'compact' : 'comfortable';
  const scale = Math.max(85, Math.min(180, Number(g.fontScale) || 110));
  // zoom lives on #app whose box is divided by the same factor (see styles.css);
  // zooming body/html instead would push the layout past the window and clip the
  // bottom of the settings groups so they cannot be scrolled to.
  // --fz only ever scales non-scrolling boxes (see styles.css note)
  const root = document.getElementById('app');
  if (root) root.style.setProperty('--fz', String(scale / 100));
  else document.body.style.zoom = String(scale / 100);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#071018' : '#f3f7f8');
  const tbtn = $('btnTheme');
  if (tbtn) {
    tbtn.textContent = theme === 'dark' ? '☀' : '☾';
    tbtn.title = theme === 'dark' ? '切换到浅色主题' : '切换到深色主题';
  }
  return { theme, scale };
}
async function setAppearance(patch) {
  Object.assign(store.settings.general, patch);
  applyAppearance();
  if (api.setSettings) await api.setSettings({ general: patch });
  renderSettings();
}

/* ------------------------------- rendering ------------------------------- */
/** with several accounts behind a source, compress its status for the sidebar */
function compactDetail(source, st) {
  if (!st.detail) return source === 'all' ? `${store.items.length} 条` : '未启用';
  if (!st.accounts || st.accounts.length < 2) return String(st.detail);
  const live = st.accounts.filter((a) => a.live);
  if (live.length) {
    const names = live.map((account) => shortName(account.label));
    return '🔴 ' + (sourceKeys(source).length > 1 ? [...new Set(names)] : names).join(' / ');
  }
  const failed = st.accounts.filter((a) => a.ok === false);
  if (failed.length === st.accounts.length) return '全部失败';
  if (failed.length) return `待播 · ${st.accounts.length - failed.length}/${st.accounts.length} 正常`;
  return '待播 · ' + st.accounts.map((a) => shortName(a.label)).join(' / ');
}
function shortName(label) {
  const t = String(label || '').split(/ · /)[0].replace(/[()（）]/g, '');
  return t.length > 7 ? t.slice(0, 7) : t;
}

function statusOf(src) {
  const keys = sourceKeys(src);
  if (keys.length === 1) return store.statuses.find((status) => status.source === src) || {};
  const statuses = keys.filter((key) => store.settings?.[key]?.enabled)
    .map((key) => ({ ...(store.statuses.find((status) => status.source === key) || {}), source: key }));
  const failed = statuses.some((status) => status.ok === false);
  const next = statuses.map((status) => status.next).filter(Boolean);
  return {
    source: src, running: statuses.some((status) => status.running),
    live: statuses.some((status) => status.live),
    ok: failed ? false : statuses.length && statuses.every((status) => status.ok === true) ? true : null,
    partial: failed && statuses.some((status) => status.ok === true || status.partial),
    ts: Math.max(0, ...statuses.map((status) => status.ts || 0)),
    next: next.length ? Math.min(...next) : 0,
    detail: statuses.map((status) => `${SOURCE_META[status.source].label}：${status.detail || '未检查'}`).join(' · '),
    hint: statuses.map((status) => status.hint).filter(Boolean).join(' · '),
    accounts: statuses.flatMap((status) => (status.accounts || []).map((account) => ({
      ...account, source: status.source, label: `${account.label || account.key} · ${SOURCE_META[status.source].label}`,
    }))),
  };
}
function historyOf(source) {
  const keys = sourceKeys(source);
  if (keys.length === 1) return store.history[source] || {};
  const history = keys.find((key) => store.settings?.[key]?.enabled &&
    (store.history[key]?.supported !== undefined ? store.history[key].supported : key === 'bilibiliDynamic'));
  return history ? { supported: true, ...(store.history[history] || {}) } : {};
}
function dotClass(st) {
  if (!st.ts) return '';
  if (st.ok === false) return 'err';
  if (st.live || st.ok === true) return 'ok';
  return 'warn';
}
function counts() {
  const c = { all: 0 };
  for (const i of store.items) {
    if (i.read) continue;
    c.all++;
    c[i.source] = (c[i.source] || 0) + 1;
  }
  return c;
}
/** 「已覆盖到 X」小字，只在支持回溯且有记录时出现 */
function coverageBadge(source) {
  const h = historyOf(source);
  if (!h || !h.supported) return '';
  const loading = store.loading[source];
  if (loading) return ' <i class="cov">回溯中…</i>';
  const w = h.window || {};
  // A source with rows but no usable dates inside the window must not show ✓
  if (w.total !== undefined && !w.inside && !w.covered) return ` <i class="cov">近${w.days || h.windowDays || 7}天 0 条</i>`;
  const oldest = w.oldest || h.oldest || h.storedOldest;
  if (!oldest) return '';
  const d = fmtCN(oldest, false);
  const covered = w.covered !== undefined ? w.covered : h.accounts.some((a) => !a.hasMore);
  return ` <i class="cov">至 ${d}${covered ? ' ✓' : ' ↓'}</i>`;
}

/** 主动拉取更早内容（每次再前进同样的天数），结果静默入库不弹通知 */
async function pullOlder(source) {
  if (!api.loadOlder) {
    setStatus('预览模式不能拉取历史');
    return;
  }
  store.loading[source] = true;
  renderSources();
  setStatus(`正在载入 ${(SOURCE_META[source] || {}).label || source} 的更早内容…`);
  let res;
  try {
    res = await api.loadOlder(source);
  } catch (e) {
    res = { ok: false, results: [{ ok: false, error: e.message }] };
  }
  store.loading[source] = false;
  const st = await api.state();
  store.history = st.history || store.history;
  store.items = st.items;
  store.statuses = st.statuses;
  const okR = (res.results || []).filter((r) => r.ok);
  const bad = (res.results || []).find((r) => !r.ok);
  const added = okR.reduce((n, r) => n + (r.addedNow || 0), 0);
  const oldest = okR.length ? Math.min(...okR.map((r) => r.oldestTs || Date.now())) : 0;
  if (res.ok && added) {
    setStatus(`已载入更早内容：+${added} 条${oldest ? '，现覆盖到 ' + fmtCN(oldest, false) : ''}`);
    toast({ source, kind: 'history', accountLabel: (SOURCE_META[source] || {}).label || source, text: `新增 ${added} 条更早内容${okR.some((r) => r.hasMore) ? '，还有更早的可继续载入' : '，已到底'}`, url: '' }, false);
  } else if (res.ok) {
    setStatus(`该窗口内没有更多内容${okR[0] && okR[0].hasMore ? '（可再试一次）' : '（已到底）'}`);
  } else if (bad && bad.unsupported) {
    setStatus(bad.error || '该来源不支持回溯');
  } else {
    setStatus('回溯失败：' + ((bad && bad.error) || '未知错误'));
  }
  renderSources();
  renderFeed();
  renderDiag();
}

/* ============================== 强制同步 (resync) ==============================
 * Ordinary polling is dedupe-blocked: a row that vanished from items.json stays
 * missing because `seen` still remembers it. api.resync() clears the incremental
 * cursors and re-pulls a whole window instead, which is the repair path when the
 * local archive looks short or damaged. Progress arrives on the `engine:resync`
 * channel, the promise resolves the full per-source report. */
const RS_DAYS = () => {
  const g = (store.settings && store.settings.general) || {};
  return Math.max(1, Math.min(365, Math.round(Number(g.backfillDays) || 7)));
};
/** the small number box overrides the day count for THIS run only (never saved) */
function rsRunDays() {
  const i = $('resyncDays');
  const v = Number(i && i.value);
  return v >= 1 && v <= 365 ? Math.round(v) : RS_DAYS();
}
const fmtBytes = (n) => {
  n = Number(n) || 0;
  return n >= 1048576 ? (n / 1048576).toFixed(2) + ' MB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B';
};
const fmtDur = (ms) => {
  ms = Math.max(0, Number(ms) || 0);
  if (ms < 1000) return `${Math.round(ms)} 毫秒`;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
};
const rsLabel = (s) => (s === 'all' ? '全部平台' : ((SOURCE_META[s] || {}).label || s));
function rsConfirmText(label, days) {
  return (
    `强制同步 · ${label} · 近 ${days} 天\n\n` +
    `这一步会把最近 ${days} 天的内容从平台重新完整拉一遍，用来补回本地档案里可能丢失或损坏的条目。\n` +
    `· 全程静默：不会弹通知、不会响铃，拉回来的内容直接算已读。\n` +
    `· 不会删除比 ${days} 天更早的历史内容，已有的条目只做刷新，不会重复。\n` +
    `· 你的「已读 / 收藏」标记保持不变。\n` +
    `· 期间这个平台的常规轮询会暂停，内容多的时候可能要几十秒到几分钟。\n\n` +
    `现在开始？`
  );
}
/** toolbar block: main button + per-run day override + one entry per source */
function buildResyncControls() {
  if ($('resyncBar')) return;
  const bar = el('div', 'resyncbar');
  bar.id = 'resyncBar';
  const all = el('button', 'btn primary');
  all.id = 'btnResyncAll';
  all.title = '把每个平台最近 N 天的内容重新完整拉一遍（静默、不删除更早的历史）';
  all.onclick = () => startResync('all');
  const dyn = input('number', RS_DAYS(), { min: 1, max: 365, step: 1, id: 'resyncDays', class: 'pick', title: '只改这一次的天数，不会写进设置' });
  dyn.oninput = () => {
    dyn.dataset.touched = '1';
    syncResyncControls();
  };
  dyn.onchange = () => {
    dyn.dataset.touched = '1';
    const v = Math.max(1, Math.min(365, Math.round(Number(dyn.value) || 0)));
    dyn.value = String(v || RS_DAYS());
    syncResyncControls();
  };
  bar.append(all, dyn, el('span', 'rslab', '天（只对本次生效，不写入设置）'));
  const srcs = el('div', 'rssrcs');
  srcs.id = 'resyncSrcs';
  for (const key of platformKeys()) {
    const b = el('button', 'btn tiny');
    b.dataset.rsrc = key;
    b.onclick = () => startResync(key);
    srcs.appendChild(b);
  }
  bar.appendChild(srcs);
  const prog = el('div', 'rsprog');
  prog.id = 'resyncProg';
  prog.hidden = true;
  prog.setAttribute('role', 'status');
  prog.setAttribute('aria-live', 'polite');
  bar.appendChild(prog);
  const tb = document.querySelector('.toolbar');
  if (tb) tb.appendChild(bar);
  ensureResyncPanel();
  syncResyncControls();
}
function ensureResyncPanel() {
  let p = $('resyncPanel');
  if (p) return p;
  p = el('div', 'rspanel');
  p.id = 'resyncPanel';
  p.hidden = true;
  const feed = $('feed');
  if (feed && feed.parentNode) feed.parentNode.insertBefore(p, feed);
  return p;
}
function rsLiveTotals(L) {
  const accs = Object.values(L.accounts || {});
  L.fetched = accs.reduce((n, a) => n + (a.fetched || 0), 0);
  L.added = accs.reduce((n, a) => n + (a.added || 0), 0);
  L.pages = accs.reduce((n, a) => n + (a.pages || 0), 0);
  const olds = accs.map((a) => a.oldest).filter(Boolean);
  L.oldest = olds.length ? Math.min(...olds) : 0;
  return L;
}
/** live progress line (also mirrored into the bottom status bar) */
function rsProgressText() {
  const R = store.resync;
  if (!R.running) return '';
  const keys = [...new Set(Object.keys(R.live || {}).map(platformFor))];
  if (!keys.length) return `强制同步进行中 · ${rsLabel(R.scope)} · 近 ${R.days} 天：正在拉最新一页…`;
  return (
    `强制同步进行中 · 近 ${R.days} 天 · ` +
    keys.map((source) => {
      const progress = resyncProgress(source);
      return `${rsLabel(source)} 已抓取 ${progress.fetched} 条 / 已翻页 ${progress.pages}${progress.added ? ` / 新增 ${progress.added}` : ''}`;
    }).join('　丨　')
  );
}
function resyncProgress(source) {
  const rows = sourceKeys(source).map((key) => store.resync.live[key]).filter(Boolean);
  if (!rows.length) return null;
  return rows.reduce((sum, row) => ({
    fetched: sum.fetched + (row.fetched || 0), added: sum.added + (row.added || 0), pages: sum.pages + (row.pages || 0),
  }), { fetched: 0, added: 0, pages: 0 });
}
function syncResyncControls() {
  const R = store.resync;
  const cfg = RS_DAYS();
  const dyn = $('resyncDays');
  if (dyn) {
    dyn.disabled = R.running;
    if (!dyn.dataset.touched) dyn.value = String(cfg);
  }
  // the number on the button must be the number the run uses: it used to print the saved
  // setting while the click sent the value in the adjacent box, so a 「近 60 天」 run
  // reported a window that never matched what was fetched
  const run = rsRunDays();
  const avail = !!api.resync;
  const all = $('btnResyncAll');
  if (all) {
    all.disabled = R.running || !avail;
    all.textContent = R.running ? '强制同步进行中…' : `强制同步近 ${run} 天（全部平台）`;
    all.title = avail
      ? '把每个平台最近 N 天的内容重新完整拉一遍（静默、不删除更早的历史）'
      : '预览模式没有本地档案，桌面版才能强制同步';
  }
  for (const b of document.querySelectorAll('[data-rsrc]')) {
    const key = b.dataset.rsrc;
    const meta = SOURCE_META[key] || { label: key, icon: '•' };
    const L = resyncProgress(key);
    b.disabled = R.running || !avail || (key === 'bilibili' && !sourceEnabled(key));
    b.innerHTML = L
      ? `${meta.icon} ${esc(meta.label)} 抓取 ${L.fetched} / 翻页 ${L.pages}`
      : `${meta.icon} ${esc(meta.label)}`;
    b.title = avail ? `只重新同步「${meta.label}」近 ${rsRunDays()} 天：静默、不删除更早内容` : '预览模式不能强制同步';
  }
  for (const b of document.querySelectorAll('[data-resync]')) {
    b.disabled = R.running || !avail || (b.dataset.resync === 'bilibili' && !sourceEnabled('bilibili'));
  }
  const prog = $('resyncProg');
  if (prog) {
    const t = rsProgressText();
    prog.textContent = t;
    prog.hidden = !t;
  }
}
function resyncDoneText() {
  const R = store.resync;
  const rows = R.results || [];
  const sum = (k) => rows.reduce((n, r) => n + (Number(r[k]) || 0), 0);
  const platforms = new Set(rows.map((row) => platformFor(row.source)));
  const bad = new Set(rows.filter((row) => !row.ok).map((row) => platformFor(row.source)));
  const ms = R.ms || (R.started ? Date.now() - R.started : 0);
  return (
    `强制同步完成 · 近 ${R.days || RS_DAYS()} 天 · ${platforms.size} 个平台：` +
    `新增 ${sum('added')} 条 · 刷新 ${sum('refreshed')} 条 · 抓取 ${sum('fetched')} 条（翻页 ${sum('pages')} 次）· 用时 ${fmtDur(ms)}` +
    (bad.size ? ` · ${bad.size} 个平台存在失败分项（说明见面板）` : '')
  );
}
/** one sweep; guarded so a double-click cannot start two (they would race the cursors) */
async function startResync(source) {
  if (!api.resync) {
    setStatus('预览模式没有本地档案，桌面版才能强制同步');
    return;
  }
  const R = store.resync;
  if (R.running) {
    setStatus('已经有一轮强制同步在跑，请等它结束（同一来源重复启动会互相踩游标）');
    return;
  }
  const label = rsLabel(source);
  const days = rsRunDays();
  if (typeof confirm === 'function' && !confirm(rsConfirmText(label, days))) {
    setStatus('已取消，没有做任何改动');
    return;
  }
  R.running = true;
  R.scope = source;
  R.days = days;
  R.results = null;
  R.live = {};
  R.started = Date.now();
  R.ms = 0;
  syncResyncControls();
  renderResyncPanel();
  setStatus(`强制同步进行中：${label} · 近 ${days} 天（静默，不会弹通知）`);
  let rep;
  try {
    rep = await api.resync(source, days);
  } catch (e) {
    rep = { ok: false, error: String((e && e.message) || e) };
  }
  if (rep && rep.pending) {
    R.running = false;
    R.live = {};
    setStatus('该平台已有一轮强制同步在跑，这次没有重复启动');
    syncResyncControls();
    renderResyncPanel();
    return;
  }
  R.running = false;
  R.live = {};
  R.ms = Number(rep && rep.ms) || Date.now() - R.started;
  if (rep && Array.isArray(rep.results) && rep.results.length) {
    R.results = rep.results;
    R.days = Number(rep.days) || days;
  } else if (!R.results) {
    R.results = [{
      source, ok: false, days, fetched: 0, added: 0, refreshed: 0, outside: 0, pages: 0,
      accounts: [], errors: [String((rep && rep.error) || '强制同步失败')], note: String((rep && rep.error) || '强制同步失败'),
    }];
  }
  // feed + coverage straight from the engine: insertSorted() keeps it newest-first
  await refreshAll(true);
  syncResyncControls();
  renderResyncPanel();
  renderDiag();
  setStatus(resyncDoneText());
}
function onResyncEvent(ev) {
  if (!ev) return;
  const R = store.resync;
  if (ev.phase === 'start') {
    R.running = true;
    R.days = Number(ev.days) || RS_DAYS();
    R.started = Date.now();
    R.live = {};
    R.results = null;
    // one row per source right away, so the panel is not blank while page 1 loads
    for (const k of ev.sources || []) R.live[k] = { fetched: 0, added: 0, pages: 0, oldest: 0, accounts: {} };
  } else if (ev.phase === 'page') {
    const key = ev.source || 'all';
    const L = R.live[key] || (R.live[key] = { fetched: 0, added: 0, pages: 0, oldest: 0, accounts: {} });
    L.accounts[ev.account || key] = {
      fetched: Number(ev.fetched) || 0, added: Number(ev.added) || 0,
      pages: Number(ev.pages) || 0, oldest: Number(ev.oldest) || 0,
    };
    rsLiveTotals(L);
    if (!R.running) R.running = true;
    setStatus(rsProgressText());
  } else if (ev.phase === 'done') {
    R.running = false;
    R.days = Number(ev.days) || R.days;
    R.ms = Number(ev.ms) || R.ms;
    if (Array.isArray(ev.results) && ev.results.length) R.results = ev.results;
  }
  syncResyncControls();
  renderResyncPanel();
}
const RS_HEAD =
  '<tr><th>来源</th><th class="num">抓取</th><th class="num">新增</th><th class="num">刷新</th>' +
  '<th class="num">窗口外</th><th class="num">翻页</th><th>覆盖到窗口起点</th><th>说明</th></tr>';
function rsNum(v, hot) { return `<td class="num${hot && Number(v) ? ' hot' : ''}">${Number(v) || 0}</td>`; }
function rsRow(r, isSub, name, parentNote) {
  const accs = Array.isArray(r.accounts) ? r.accounts : [];
  const cov = accs.length ? accs.every((x) => x.covered) : !!r.covered;
  const errs = (r.errors || []).length;
  let note = String(r.note || '').slice(0, 180);
  if (!note && r.hintRaw) note = String(r.hintRaw).slice(0, 180);
  // append the newest stored row: distinguishes "login/data problem" from "nothing posted"
  const newest = r.newestSeen
    ? `｜抓到最新 ${fmtCN(r.newestSeen, true)}`
    : r.newestTs
    ? `｜库内最新 ${fmtCN(r.newestTs, true)}`
    : '';
  if (!note && errs) note = '错误 ' + errs + ' 次：' + String(r.errors[0]).slice(0, 120);
  else if (note && errs) note += `（错误 ${errs} 次）`;
  // every account of a source usually fails for the same reason: say it once
  if (isSub && parentNote && note && note === String(parentNote).slice(0, 180)) note = '同上';
  const m = SOURCE_META[r.source] || { label: r.source, icon: '•' };
  const who = isSub ? `└ ${esc(name || r.account || '')}` : `${m.icon} <b>${esc(name || m.label)}</b>`;
  return (
    `<tr class="${isSub ? 'racc' : ''}"><td>${who}</td>` +
    rsNum(r.fetched) + rsNum(r.added, true) + rsNum(r.refreshed) + rsNum(r.outside) + rsNum(r.pages) +
    `<td>${cov ? '<span class="cov">✓ 已覆盖</span>' : '<span class="cov covno">✗ 未到窗口起点</span>'}</td>` +
    `<td>${r.ok === false && !isSub ? '<span class="covno">失败</span> ' : ''}${esc(note)}${newest}${
      !note && r.ok
        ? Number(r.fetched) > 0 || Number(r.refreshed) > 0
          ? '<span class="hint">正常</span>'
          : // 0 rows with no error used to print 正常, which hid both a stale Bilibili
            // fingerprint and unparseable responses as "everything is fine"
            `<span class="covno">抓到 0 条</span><span class="hint"> 窗口内没有内容（登录状态见「来源与状态」）</span>`
        : ''
    }</td></tr>`
  );
}
function renderResyncPanel() {
  const host = ensureResyncPanel();
  if (!host) return;
  const R = store.resync;
  const rows = [];
  if (R.results && R.results.length) rows.push(...R.results);
  else for (const key of Object.keys(R.live || {})) {
    const L = R.live[key];
    rows.push({
      source: key, ok: true, fetched: L.fetched, added: L.added, refreshed: 0, outside: 0,
      pages: L.pages, covered: false, note: '进行中…', accounts: Object.keys(L.accounts || {}).map((a) => ({
        account: a, ok: true, ...L.accounts[a], refreshed: 0, outside: 0, covered: false, note: '进行中…',
      })),
    });
  }
  if (!rows.length && !R.results) { host.hidden = true; host.innerHTML = ''; return; }
  host.hidden = false;
  const body = rows.map((r) => {
    const accs = Array.isArray(r.accounts) ? r.accounts : [];
    let h = rsRow(r, false, null);
    // several accounts behind one source: show each, one page-count per account differs
    if (accs.length > 1) for (const a of accs) h += rsRow(a, true, a.account || a.key, r.note);
    return h;
  });
  const failed = rows.filter((r) => !r.ok).length;
  const t = el('table', 'tbl');
  t.innerHTML = RS_HEAD + body.join('');
  const days = R.days || (rows[0] && rows[0].days) || RS_DAYS();
  host.innerHTML = '';
  host.appendChild(
    acc(
      `强制同步结果 · 近 ${days} 天${R.running ? ' · 进行中…' : ''}${failed ? ` · ${failed} 个来源失败` : ''}`,
      true,
      [
        t,
        el(
          'div',
          'hint',
          '「抓取」＝适配器这次返回的全部条数；「窗口外」＝其中比这 ' + days + ' 天更早、因此没有写进档案的部分（更早的历史不会被删除，也不会因为窗口小就报错）。「覆盖到窗口起点」＝这个平台是否一路翻页翻到了窗口边界；' +
            '没覆盖时看「说明」列：那里写的是真实原因（例如没有可用的翻页接口、缺少 X 登录凭据、被 412/429 风控拦截）。'
        ),
      ]
    )
  );
}

/* --------------------------- 数据完整性 (integrity) --------------------------- */
const RS_FILE_LABEL = {
  items: '信息流存档 items.json',
  state: '游标与已读 state.json',
  settings: '设置 settings.json',
};
const RS_SRC_LABEL = {
  file: '直接读取',
  backup: '从备份恢复',
  'fallback-empty': '损坏后以空档案兜底',
  missing: '文件还不存在',
};
function renderIntegrityGroup() {
  const box = el('div');
  box.appendChild(el('div', 'hint', '展开时检查一次本机档案（只读，不写盘）：三个 JSON 文件是否完好、有没有从备份恢复过。'));
  const d = acc('⑫ 数据完整性（本地档案）', false, [box]);
  let asked = false;
  d.addEventListener('toggle', () => {
    if (!d.open || asked) return;
    asked = true;
    fillIntegrity(box);
  });
  return d;
}
async function fillIntegrity(box) {
  if (!api.integrity) {
    box.innerHTML = '';
    box.appendChild(el('div', 'hint', '当前运行环境未提供完整性检查。'));
    return;
  }
  box.innerHTML = '';
  box.appendChild(el('div', 'hint', '正在检查本地档案…'));
  let rep;
  try {
    rep = await api.integrity();
  } catch (e) {
    rep = { ok: false, error: String((e && e.message) || e) };
  }
  rep = rep || {};
  box.innerHTML = '';
  if (rep.unsupported) {
    box.appendChild(el('div', 'hint', '当前运行环境未提供完整性检查。'));
    return;
  }
  const files = Array.isArray(rep.files) ? rep.files : [];
  const corrupt = Array.isArray(rep.corruptFiles) ? rep.corruptFiles : [];
  const backups = Array.isArray(rep.backups) ? rep.backups : [];
  const lastWrite = files.map((f) => Number(f.mtime) || 0).reduce((a, b) => Math.max(a, b), 0);
  const healthy = rep.ok !== false && !rep.recovered && !corrupt.length;
  box.appendChild(
    el(
      'div',
      'intline' + (healthy ? '' : ' bad'),
      healthy
        ? `✔ 最近一次读写健康${lastWrite ? ` · 档案最后写入 ${esc(fmtCN(lastWrite, true))}` : ''}`
        : `⚠ 最近一次读写不健康${lastWrite ? ` · 档案最后写入 ${esc(fmtCN(lastWrite, true))}` : ''}` + (rep.error ? ` · ${esc(String(rep.error).slice(0, 120))}` : '')
    )
  );
  if (rep.recovered || corrupt.length) {
    const w = el('div', 'intwarn');
    w.innerHTML =
      `<div><b>档案损坏过，已经自动修好了。</b><br>` +
      `程序发现某个档案读不出来，用滚动备份（.bak1 / .bak2）替换了它${corrupt.length ? `，并把坏掉的那份隔离为 ${corrupt.length} 个 *.corrupt 文件` : ''}。` +
      `这类情况通常意味着信息流里有条目丢了——建议点下面的「强制同步」把最近 ${RS_DAYS()} 天的资讯重新完整拉一遍，缺的条目会被补回来（更早的历史不受影响）。</div>`;
    const b = el('button', 'btn tiny primary', '强制同步近 ' + RS_DAYS() + ' 天（全部平台）');
    b.onclick = () => { showTab('feed'); startResync('all'); };
    w.appendChild(b);
    box.appendChild(w);
  }
  if (rep.lastShrink) {
    const s = rep.lastShrink;
    box.appendChild(
      el(
        'div',
        'intline bad',
        `档案收缩保护触发过：${esc(RS_FILE_LABEL[s.kind] || s.kind || '?')} ${Number(s.before) || 0} → ${Number(s.after) || 0}（${esc(s.at ? fmtCN(s.at, true) : '时间未知')}）。` +
          ` 这是「一次写入比现存内容少太多」时的保险，避免半坏的存档覆盖掉整个档案；被挡掉的那次写入没有落盘，强制同步可以补齐差异。`
      )
    );
  }
  // one compact line per file: this block sits at the bottom of the settings pane
  const t = el('table', 'tbl inttbl');
  t.innerHTML =
    '<tr><th>文件</th><th>本次读取来源</th><th class="num">大小</th><th>最后修改</th></tr>' +
    files
      .map((f) => {
        const badf = f.source && f.source !== 'file' && f.source !== 'missing';
        const base = String(f.path || '').split(/[\\/]/).pop() || f.kind || '?';
        return (
          `<tr><td title="${esc(f.path || '')}"><b>${esc(RS_FILE_LABEL[f.kind] || base)}</b></td>` +
          `<td>${badf || f.error ? '<span class="covno">' : '<span class="cov">'}${esc(RS_SRC_LABEL[f.source] || f.source || '未知')}</span>` +
          `${f.error ? `<br><span class="hint">${esc(String(f.error).slice(0, 110))}</span>` : ''}</td>` +
          `<td class="num">${f.source === 'missing' ? '—' : esc(fmtBytes(f.size))}</td>` +
          `<td class="s">${f.mtime ? esc(fmtCN(f.mtime, true)) : '—'}</td></tr>`
        );
      })
      .join('');
  box.appendChild(t);
  box.appendChild(
    el(
      'div',
      'hint',
      backups.length
        ? `滚动备份 ${backups.length} 份（${esc(backups.slice(0, 4).join('、'))}${backups.length > 4 ? ' …' : ''}）：档案损坏时就靠它们回滚。`
        : '暂无滚动备份（每个档案写满两次后才会留下 .bak1）。'
    )
  );
  // the content lands asynchronously (after the pane was scrolled here), so nudge
  // it back into view — 'nearest' only moves the pane when part of it is off-screen
  try {
    box.scrollIntoView({ block: 'nearest' });
  } catch (e) { /* no scroller: settings will simply be scrolled by hand */ }
}

/* ---------------------------- Telegram 机器人 (tg) ----------------------------
 * Panel for the getUpdates command bot in core/telegram.js. Its two credentials
 * are deliberately NOT duplicated here — they bind to forward.telegramToken /
 * forward.telegramChat (the「手机 / 远程推送」group). Every tg:* call writes only
 * into this group's result line + the shared status bar (never into setting
 * values), and degrades cleanly when the desktop handler is missing: renderer
 * errors must not bubble. No status text may echo the token itself. */
const TGUI = { strip: null, out: null, open: false, busy: false, last: null, err: '', username: '', fetchedAt: 0 };
const tgErrText = (e) => String((e && e.message) || e || '未知错误').slice(0, 160);

async function saveTelegram(patch) {
  try {
    if (api.setSettings) await api.setSettings({ telegram: patch });
    store.settings.telegram = { ...(store.settings.telegram || {}), ...patch };
    setStatus('Telegram 机器人设置已保存');
  } catch (e) {
    setStatus('Telegram 设置保存失败：' + tgErrText(e));
  }
}
async function saveTgCreds(patch) {
  try {
    if (api.setSettings) await api.setSettings({ forward: patch });
    store.settings.forward = { ...(store.settings.forward || {}), ...patch };
    setStatus('Telegram 凭据已保存（与转发推送共用）');
  } catch (e) {
    setStatus('Telegram 凭据保存失败：' + tgErrText(e));
  }
}
/** the group-local result line (values are escaped, tokens are never in `text`) */
function tgSay(ok, text) {
  const o = TGUI.out;
  if (!o) return;
  o.innerHTML = `<span style="color:${ok ? 'var(--glass)' : 'var(--coral)'}">${ok ? '✔' : '✗'}</span> ${esc(text)}`;
}
/** one button press -> tg:* call -> result line + status bar; never throws */
async function tgRun(btn, fn, describe) {
  const keep = btn.textContent;
  btn.disabled = true;
  btn.textContent = '处理中…';
  let r;
  try {
    r = await fn();
  } catch (e) {
    r = { ok: false, error: tgErrText(e) };
  }
  r = r || { ok: false, error: '无响应' };
  btn.disabled = false;
  btn.textContent = keep;
  const msg = r.ok ? describe(r) : String(r.error || r.skipped || '失败').slice(0, 160);
  tgSay(!!r.ok, msg);
  setStatus('Telegram：' + msg);
  return r;
}
async function fetchTgStatus() {
  if (TGUI.busy) return;
  TGUI.busy = true;
  if (!api.tgStatus) {
    TGUI.last = null;
    TGUI.err = '当前运行环境未提供 Telegram 状态接口（请在桌面版使用）';
  } else {
    try {
      const s = await api.tgStatus();
      TGUI.last = s || {};
      TGUI.err = '';
    } catch (e) {
      TGUI.err = tgErrText(e);
    }
  }
  TGUI.busy = false;
  TGUI.fetchedAt = Date.now();
  renderTgStrip();
}
function renderTgStrip() {
  const host = TGUI.strip;
  if (!host || !host.isConnected) return;
  if (TGUI.err) {
    host.innerHTML = `<span class="tgerr">状态获取失败：${esc(TGUI.err)}</span>`;
    return;
  }
  const st = TGUI.last;
  if (!st) {
    host.innerHTML = '<span class="no">等待状态…</span>';
    return;
  }
  const stats = st.stats || {};
  const bits = [
    st.running ? '<span class="cov">● 运行中</span>' : '<span class="no">■ 已停止</span>',
    st.configured ? '<span class="cov">configured ✓</span>' : '<span class="no">configured ✗</span>',
    `bot <b>${esc(TGUI.username || (st.hasToken ? '（未验证，点「检查 Token」）' : '（无 token）'))}</b>`,
    `chat_id <b>${esc(st.chatId || '未设置')}</b>`,
    `offset <b>${esc(String(Number(st.offset) || 0))}</b>`,
    `累计 sent ${Number(stats.sent) || 0} · failed ${Number(stats.failed) || 0} · commands ${Number(stats.commands) || 0}`,
    `下次轮询 ${st.nextPollAt ? esc(fmtCN(st.nextPollAt, true)) : '—'}`,
  ];
  let h = '<span>' + bits.join('<i class="tgsep">丨</i>') + '</span>';
  if (st.unsupported) h += '<br><span class="hint">当前运行环境不跑机器人，以上为空壳数据 — 请在桌面版使用。</span>';
  const errs = [st.fatal, st.lastPollError, stats.lastError].filter(Boolean).map((x) => String(x).slice(0, 140));
  if (errs.length) h += `<br><span class="tgerr">⚠ ${esc(errs.join('　丨　'))}</span>`;
  if (!st.chatId) {
    h +=
      '<br><span class="hint">尚未设置 chat_id：先在 Telegram 里给机器人发一条消息或 /start，' +
      '再点下面的「用最近会话」自动填入。' +
      (st.chats && st.chats.length ? `（已见到会话：${esc(st.chats.slice(0, 3).join('、'))}）` : st.lastChatId ? `（最近会话 ${esc(st.lastChatId)}）` : '') +
      '</span>';
  }
  host.innerHTML = h;
}
/** ⑬ 网络与代理: X / Bilibili 在国内直连常常失败，这里配置代理并自检连通性 */
function renderNetworkGroup() {
  const n = (store.settings && store.settings.network) || {};
  const box = el('div', 'tgline');
  const inp = input('text', n.proxy || '', { placeholder: 'http://127.0.0.1:7890（留空=直连）' });
  inp.onchange = async () => {
    await api.setSettings({ network: { ...((store.settings && store.settings.network) || {}), proxy: inp.value.trim() } });
    store.settings.network = { ...(store.settings.network || {}), proxy: inp.value.trim() };
    setStatus(inp.value.trim() ? '代理已保存，正在重新检查各来源…' : '已改为直连');
    await api.check('all');
    refreshAll(true);
  };
  const btn = el('button', 'btn', '测试连通性');
  btn.onclick = async () => {
    if (!api.netTest) { box.innerHTML = '<span class="tgerr">当前版本不支持连通性测试</span>'; return; }
    box.innerHTML = '<span class="hint">测试中…</span>';
    try {
      const r = await api.netTest();
      const rows = (r.rows || [])
        .map(
          (x) =>
            `<tr><td>${esc(x.url)}</td><td>${x.ok ? '<span class="cov">✓ 可达</span>' : '<span class="covno">✗ 连不上</span>'}</td><td class="num">${x.status || '—'}</td><td class="num">${x.ms}ms</td><td>${esc(String(x.note || x.error || '').slice(0, 70))}</td></tr>`
        )
        .join('');
      box.innerHTML =
        `<div class="intline">代理：<b>${esc(r.proxy || '直连')}</b></div>` +
        `<table class="tbl inttbl"><tr><th>地址</th><th>结果</th><th>状态</th><th>耗时</th><th>错误</th></tr>${rows}</table>` +
        `<div class="hint">「✓ 可达」只看能否建立连接：404 / 401 属于正常（未带路径或未登录），说明网络通、问题在凭据；只有「✗ 连不上」且原因是 DNS／超时／中断才是需要代理。X 收不到内容时：先确认 x.com 一行为「✓ 可达」，再去 ④ X 看是否显示「✓ 已抓到 X 会话 Cookie」。</div>`;
    } catch (e) {
      box.innerHTML = `<span class="tgerr">测试失败：${esc(String(e.message || e).slice(0, 100))}</span>`;
    }
  };
  const wrap = el('div', 'field');
  wrap.appendChild(el('label', null, 'HTTP 代理（可选）'));
  wrap.append(inp);
  wrap.appendChild(el('span', 'hint', '同时作用于接口请求与内置浏览器会话。Node 的 fetch 默认不读系统代理，所以浏览器能打开 x.com 并不代表本程序能连上。'));
  return acc('⑬ 网络与代理', !!n.proxy, [wrap, btn, box]);
}

function renderTelegramGroup() {
  const tg = (store.settings && store.settings.telegram) || {};
  const fw = store.settings.forward || {};
  const body = el('div');
  const intro = el(
    'div',
    'hint',
    '创建机器人：在 Telegram 找 @BotFather → 发送 /newbot → 按提示起名，把返回的 HTTP API Token 填进来。' +
      'Token 与 Chat ID 与「手机 / 远程推送」共用同一字段（forward.telegramToken / forward.telegramChat），只需填一次。'
  );
  const jump = el('button', 'btn tiny ghost', '跳到「手机 / 远程推送」');
  jump.onclick = () => {
    const sum = [...document.querySelectorAll('#settings .acc summary')].find((x) => x.textContent.includes('手机 / 远程推送'));
    if (!sum) {
      setStatus('未找到「手机 / 远程推送」分组');
      return;
    }
    const a = sum.parentElement;
    a.open = true;
    const sc = document.querySelector('.content');
    if (sc) sc.scrollTo({ top: a.offsetTop - 8, behavior: 'smooth' });
    a.scrollIntoView({ block: 'start' });
  };
  const introRow = el('div', 'tgacts');
  introRow.append(intro, jump);

  /* ---- credentials (shared with the forwarder; value is never echoed) ---- */
  const tokI = input('password', '', {
    placeholder: fw.telegramToken === '__SET__' ? '已保存 ✓（留空保持不变）' : '123456:ABC-DEF…',
    autocomplete: 'new-password',
  });
  tokI.onchange = async () => {
    const v = tokI.value.trim();
    if (!v) {
      tgSay(true, '未填写新值，沿用已保存的 token');
      return;
    }
    await saveTgCreds({ telegramToken: v });
    tokI.value = '';
    TGUI.username = '';
    tgSay(true, 'Bot Token 已保存（出于安全不回显）');
    fetchTgStatus();
  };
  const chatI = input('text', String(fw.telegramChat || ''), { placeholder: '@channel 或 -100…' });
  chatI.onchange = () => saveTgCreds({ telegramChat: chatI.value.trim() });
  const recent = el('button', 'btn tiny', '用最近会话');
  recent.onclick = async () => {
    if (!api.tgStatus || !api.tgSetChat) {
      tgSay(false, '当前运行环境不支持自动获取 chat_id，请在桌面版使用');
      return;
    }
    recent.disabled = true;
    let s;
    try {
      s = await api.tgStatus();
    } catch (e) {
      s = null;
      tgSay(false, '状态获取失败：' + tgErrText(e));
    }
    if (!s) {
      recent.disabled = false;
      return;
    }
    const id = String(s.lastChatId || s.lastGroupId || (s.chats && s.chats[0]) || '').trim();
    if (!id) {
      tgSay(false, '机器人还没收到过任何会话：先在 Telegram 里给它发一条消息或 /start，再点这里');
      recent.disabled = false;
      return;
    }
    let r;
    try {
      r = await api.tgSetChat(id);
    } catch (e) {
      r = { ok: false, error: tgErrText(e) };
    }
    r = r || { ok: false, error: '无响应' };
    if (r.ok) {
      chatI.value = r.chatId || id;
      store.settings.forward = { ...(store.settings.forward || {}), telegramChat: chatI.value };
      tgSay(true, `已把 chat_id 设为 ${chatI.value}`);
      setStatus('Telegram chat_id 已设置：' + chatI.value);
    } else tgSay(false, '设置 chat_id 失败：' + String(r.error || '未知错误').slice(0, 160));
    recent.disabled = false;
    fetchTgStatus();
  };
  const chatRow = el('div', 'row2');
  const chatBox = field('Chat ID（与「转发推送」共用 forward.telegramChat）', chatI, '私聊填自己的数字 id；频道 / 群填 -100… 开头的 id');
  chatBox.appendChild(recent);
  chatRow.append(
    field('Bot Token（与「转发推送」共用 forward.telegramToken）', tokI, '填新值才会覆盖；已保存的 token 不会显示在这里'),
    chatBox
  );

  /* ---- behaviour switches ---- */
  const swAlerts = sw('通过机器人推送提醒', !!tg.alerts, '提供方已是 Telegram 时不会重复发');
  const fmtNote = el('div', 'hint');
  fmtNote.textContent =
    '通知格式（v1.6.0 起）：人名 + 标题 + 封面/开播截图 + 链接，一条一张图，不再附带正文摘要；若图床拒绝 Telegram 直接抓取，程序会自己下载后按图片上传发送。';
  swAlerts.i.onchange = () => saveTelegram({ alerts: swAlerts.i.checked });
  const swCmd = sw('允许远程指令', tg.commands !== false, '跑 getUpdates；发送 /manage 用按钮添加或移除监控');
  swCmd.i.onchange = () => {
    saveTelegram({ commands: swCmd.i.checked });
    if (!swCmd.i.checked) api.tgStop && api.tgStop().catch(() => {});
  };
  const swUrgent = sw('只推高优先级', tg.urgentOnly !== false, '开播 / 关键词命中才通过机器人推送');
  swUrgent.i.onchange = () => saveTelegram({ urgentOnly: swUrgent.i.checked });
  const swSilent = sw('静音送达', !!tg.silent, 'disable_notification：进列表但不响');
  swSilent.i.onchange = () => saveTelegram({ silent: swSilent.i.checked });
  const swPreview = sw('链接预览', !!tg.preview, 'Telegram 是否展开链接卡片');
  swPreview.i.onchange = () => saveTelegram({ preview: swPreview.i.checked });

  /* ---- transport ---- */
  const pollF = field('长轮询超时（0..50 秒）', (() => {
    const i = input('number', Number.isFinite(Number(tg.pollTimeout)) ? Number(tg.pollTimeout) : 25, { min: 0, max: 50, step: 1 });
    i.onchange = () => {
      const n = Number(i.value);
      const v = Number.isFinite(n) ? Math.max(0, Math.min(50, Math.round(n))) : 25;
      i.value = String(v);
      saveTelegram({ pollTimeout: v });
    };
    return i;
  })(), 'getUpdates 挂起时长；0=短轮询');
  const apiF = field('API 基址（apiBase）', (() => {
    const i = input('text', tg.apiBase || 'https://api.telegram.org', { placeholder: 'https://api.telegram.org' });
    i.onchange = () => saveTelegram({ apiBase: i.value.trim() || 'https://api.telegram.org' });
    return i;
  })(), 'api.telegram.org 连不上时（如国内网络）改成自建镜像 / 反代地址，必须 https:// 开头');
  const allowF = field('额外允许的 chat id（逗号或换行分隔）', (() => {
    const i = input('textarea', (tg.allowChats || []).join(', '));
    i.style.minHeight = '44px';
    i.onchange = () => saveTelegram({ allowChats: i.value.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean) });
    return i;
  })(), '留空 = 只有上面的 Chat ID 能下指令（未配置时 bootstrap 允许首次 /start 认领）');

  /* ---- actions ---- */
  const bTest = el('button', 'btn', '检查 Token');
  bTest.onclick = async () => {
    if (!api.tgTest) {
      tgSay(false, '当前运行环境未提供 tg:test，请在桌面版使用');
      return;
    }
    const r = await tgRun(bTest, () => api.tgTest(), (x) => `Token 有效：${x.username ? '@' + x.username : '（无用户名）'}${x.firstName ? ' · ' + x.firstName : ''}`);
    if (r.ok && r.username) TGUI.username = '@' + r.username;
    fetchTgStatus();
  };
  const bSend = el('button', 'btn', '发送测试消息');
  bSend.onclick = async () => {
    if (!api.tgSend) {
      tgSay(false, '当前运行环境未提供 tg:send，请在桌面版使用');
      return;
    }
    await tgRun(bSend, () => api.tgSend(''), (r) => `测试消息已发出${r.chunks > 1 ? `（分 ${r.chunks} 段）` : ''}，去 Telegram 查收`);
  };
  const bStart = el('button', 'btn tiny', '启动指令轮询');
  bStart.onclick = async () => {
    if (!api.tgStart) {
      tgSay(false, '当前运行环境未提供 tg:start，请在桌面版使用');
      return;
    }
    await tgRun(bStart, () => api.tgStart(), (r) => (r.already ? '轮询本来就在跑' : '指令轮询已启动'));
    fetchTgStatus();
  };
  const bStop = el('button', 'btn tiny ghost', '停止轮询');
  bStop.onclick = async () => {
    if (!api.tgStop) {
      tgSay(false, '当前运行环境未提供 tg:stop，请在桌面版使用');
      return;
    }
    await tgRun(bStop, () => api.tgStop(), () => '指令轮询已停止');
    fetchTgStatus();
  };
  const acts = el('div', 'tgacts');
  acts.append(bTest, bSend, bStart, bStop);
  const out = el('div', 'hint tglint');
  TGUI.out = out;

  /* ---- live status strip ---- */
  const strip = el('div', 'tgline');
  TGUI.strip = strip;
  renderTgStrip();
  // one throttled prefetch so nav chips / the 「用最近会话」button have data early;
  // opening the group (toggle handler below) is what keeps the strip fresh
  if (Date.now() - TGUI.fetchedAt > 5000) fetchTgStatus();

  body.append(introRow, chatRow, swAlerts.row, fmtNote, swCmd.row, swUrgent.row, swSilent.row, swPreview.row, pollF, apiF, allowF, acts, out, strip);
  const d = acc('⑭ Telegram 机器人', false, [body]);
  TGUI.open = !!d.open;
  d.addEventListener('toggle', () => {
    TGUI.open = d.open;
    if (d.open) fetchTgStatus();
  });
  return d;
}

/** 今天/昨天 stay as a hint, but the printed date is always 2026年11月27日 */
function daySub(ts) {
  const d = new Date(Number(ts) || Date.now());
  const w = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
  const today = new Date();
  const sod = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((sod(today) - sod(d)) / 86400000);
  const tag = diff === 0 ? '今天' : diff === 1 ? '昨天' : diff === 2 ? '前天' : '';
  return `${fmtCN(ts, false)} 星期${w}${tag ? ' · ' + tag : ''}`;
}

function renderSources() {
  const ul = $('sources');
  ul.innerHTML = '';
  const c = counts();
  const rows = [
    { source: 'all', label: '全部来源', icon: '🎯', st: { ts: Date.now(), ok: true } },
    ...platformKeys().map((source) => ({ source, label: SOURCE_META[source].label, icon: SOURCE_META[source].icon, st: statusOf(source) })),
  ];
  for (const r of rows) {
    const li = el('li', 'src' + (store.source === r.source ? ' active' : ''));
    const n = r.source === 'all' ? c.all : sourceKeys(r.source).reduce((sum, key) => sum + (c[key] || 0), 0);
    const enabled = r.source === 'all' || sourceEnabled(r.source);
    li.innerHTML =
      `<span class="ic">${r.icon}</span><span class="nm"><b>${esc(r.label)}${enabled ? '' : ' <i style="color:var(--ink3)">·off</i>'}</b>` +
      `<span title="${esc(String(r.st.detail || ''))}">${esc(r.st.running ? '检查中…' : compactDetail(r.source, r.st))}${coverageBadge(r.source)}</span>` +
      (r.source === 'all' ? '' : `<span class="dot ${dotClass(r.st)}"></span>`) +
      `<span class="badge${n ? '' : ' zero'}">${n}</span>`;
    li.onclick = () => { store.source = r.source; showTab('feed'); renderSources(); renderFeed(); };
    if (r.source !== 'all' && (r.source !== 'bilibili' || historyOf(r.source).supported)) {
      li.oncontextmenu = (e) => { e.preventDefault(); pullOlder(r.source); };
      li.title = '右键/长按：载入更早的内容';
    }
    ul.appendChild(li);
  }
}
function talentOf(item) {
  return item.talent || (item.extra && item.extra.talent) || '';
}
function renderTalentPick() {
  const sel = $('talentPick');
  if (!sel) return;
  const ts = (store.settings?.talents || []).filter((t) => t.enabled !== false);
  const present = new Set(store.items.map(talentOf).filter(Boolean));
  sel.innerHTML =
    `<option value="all"${store.talent === 'all' ? ' selected' : ''}>全部人员 (${store.items.length})</option>` +
    ts.map(
      (t) => `<option value="${esc(t.key)}"${store.talent === t.key ? ' selected' : ''}>${esc(t.name)} (${present.has(t.key) ? store.items.filter((i) => talentOf(i) === t.key).length : 0})</option>`
    ).join('');
  if (ts.length < 2) sel.style.display = 'none';
}
function renderChips() {
  renderTalentPick();
  const box = $('chips');
  box.innerHTML = '';
  for (const k of KINDS) {
    const b = el('button', 'chip' + (store.kind === k.id ? ' active' : ''), esc(k.label));
    b.onclick = () => { store.kind = k.id; renderChips(); renderFeed(); };
    box.appendChild(b);
  }
}
function visibleItems() {
  const q = store.query.trim().toLowerCase();
  return store.items.filter((i) => {
    if (store.source !== 'all' && !sourceKeys(store.source).includes(i.source)) return false;
    if (store.talent !== 'all' && (i.talent || i.extra?.talent) !== store.talent) return false;
    if (store.kind === 'live' && !String(i.kind).startsWith('live') && !i.live) return false;
    if (store.kind === 'post' && i.kind !== 'post') return false;
    if (store.kind === 'video' && i.kind !== 'video') return false;
    if (q && !`${i.title} ${i.text} ${i.author} ${i.extra && i.extra.topics}`.toLowerCase().includes(q)) return false;
    return true;
  });
}
function renderFeed() {
  const box = $('feed');
  // M3 layout mode: dense list (default) or media-card grid. store.settings can be
  // undefined on the very first paint, so every hop is guarded - reading it unguarded
  // here threw and blanked the whole feed.
  const G = (store.settings && store.settings.general) || {};
  const cls = 'feed' + (G.layout === 'grid' ? ' feed--grid' : '') + (G.density === 'compact' ? ' feed--compact' : '');
  if (box && box.className !== cls) box.className = cls;
  const list = visibleItems();
  $('feedEmpty').hidden = list.length > 0;
  box.innerHTML = '';
  let lastDay = '';
  for (const it of list.slice(0, 200)) {
    const dl = dayLabel(it.ts);
    if (dl !== lastDay) {
      lastDay = dl;
      box.appendChild(el('div', 'daydiv', `<span>${esc(dl)}</span><i>${esc(daySub(it.ts))}</i>`));
    }
    try {
      box.appendChild(itemNode(it));
    } catch (e) {
      window.__ywFeedError = `${e.message} :: ${JSON.stringify(it.id || it.text || it.title || '').slice(0, 90)}`;
      try {
        box.appendChild(fallbackNode(it));
      } catch {}
    }
  }
  box.appendChild(historyFooter());
}

/** bottom-of-feed control: one 「载入更早」 per backfill-capable source */
function historyFooter() {
  const wrap = el('div', 'histbar');
  const days = (store.settings && store.settings.general.backfillDays) || 7;
  let any = false;
  for (const key of platformKeys()) {
    const meta = SOURCE_META[key];
    const h = historyOf(key);
    const supported = h.supported !== undefined ? h.supported : ['youtube', 'twitter', 'qq'].includes(key);
    if (!supported && !h.how) continue;
    any = true;
    const b = el('button', 'btn tiny');
    const oldest = h.oldest ? fmtCN(h.oldest, false) : '';
    // h.window is computed from the rows we actually hold, so a leftover horizon
    // timestamp from an older build can no longer claim 现至 2021年 while the
    // recent days are in fact missing
    const w = h.window || {};
    let badge;
    if (w.total === undefined) badge = oldest ? `（现至 ${oldest}）` : '';
    else if (w.covered) {
      const deeper = oldestDays(w) > w.days ? ` · 库里更早至 ${oldest}` : '';
      badge = `（近 ${w.days} 天 ✓ · ${w.inside} 条${deeper}）`;
    } else {
      badge = `（近 ${w.days} 天还差 · 现有 ${w.inside} 条${oldest ? ` · 最旧 ${oldest}` : ''}）`;
    }
    b.innerHTML = store.loading[key] ? `${meta.icon} 回溯中…` : `${meta.icon} ${meta.label} 更早 ${days} 天${badge}`;
    b.disabled = !!store.loading[key];
    b.title = h.how || '';
    b.dataset.older = key;
    b.onclick = () => pullOlder(key);
    wrap.append(b);
    if (!supported && h.how) wrap.append(el('span', 'hint', h.how));
  }
  if (!any) return el('div', 'histbar');
  wrap.append(el('span', 'hint', `每次再往前取 ${days} 天；历史只入库、不弹通知。天数改在 设置 → ② 通知与常规`));
  return wrap;
}
/** never let one bad item blank the whole timeline */
function fallbackNode(it) {
  const n = el('article', 'item post unread');
  n.innerHTML =
    `<div class="irail" aria-hidden="true">${esc((SOURCE_META[it.source] || {}).icon || '•')}</div><header class="ihead"><span class="tag">${esc((SOURCE_META[it.source] || {}).label || it.source)}</span>` +
    `<span class="who"><b>${esc(it.accountLabel || '')}</b></span>` +
    `<span class="when">${esc(timeAgo(it.ts))}</span></header>` +
    `<div class="itext">${esc(String(it.title || it.text || '（该条目渲染失败）'))}</div>` +
    (it.url ? `<footer class="ifoot"><a href="${esc(it.url)}" data-link="${esc(it.url)}">打开 ↗</a></footer>` : '');
  n.addEventListener('click', (e) => {
    const link = e.target.getAttribute && e.target.getAttribute('data-link');
    if (link) { e.preventDefault(); api.openExternal(link); }
  });
  return n;
}
function itemNode(it) {
  const meta = SOURCE_META[it.source] || { label: it.source, icon: '•', cls: '' };
  const isVideoDescription = it.kind === 'live_upcoming' || (it.kind === 'video' && !(it.source === 'youtube' && it.extra?.via === 'history'));
  const showText = it.text && !isVideoDescription;
  const mm = it.metrics || {};
  const chips = [];
  if (mm.likes) chips.push(`♥ ${fmtNum(mm.likes)}`);
  if (mm.reposts) chips.push(`🔁 ${fmtNum(mm.reposts)}`);
  if (mm.comments) chips.push(`💬 ${fmtNum(mm.comments)}`);
  if (mm.views) chips.push(`👁 ${fmtNum(mm.views)}`);
  if (mm.online) chips.push(`🔥 ${fmtNum(mm.online)}`);
  const imgs = (it.images || []).filter(Boolean);
  // M3 list item: one leading media tile keeps every row aligned; extra images stay a
  // compact strip so an image-heavy 动态 does not push the text down half a screen
  const rail = imgs.length
    ? `<div class="irail"><img loading="lazy" referrerpolicy="no-referrer" src="${esc(imgs[0])}" alt="" data-zoom="${esc(imgs[0])}"></div>`
    : `<div class="irail placeholder" aria-hidden="true">${esc(meta.icon || '•')}</div>`;
  const thumbs = imgs.slice(1, 4)
    .map((u) => `<img loading="lazy" referrerpolicy="no-referrer" src="${esc(u)}" alt="" data-zoom="${esc(u)}">`)
    .join('');
  const n = el('article', `item ${esc(it.kind || 'post')} ${it.live ? 'live' : ''} ${it.read ? '' : 'unread'}`);
  n.tabIndex = 0;
  n.innerHTML =
    rail + `<header class="ihead">
       <span class="tag ${meta.cls}">${esc(meta.icon + ' ' + meta.label)}</span>
       <span class="tag kind-${esc(it.kind)}">${esc(kindLabel(it.kind, it))}</span>
       <span class="who">${whoHtml(it)}</span>
       <span class="when" title="${esc(fmtDateTime(it.ts))}">${
         it.extra && it.extra.timeUnknown
           ? '⏱ 时间未知'
           : (it.extra && it.extra.tsApprox ? '≈' : '') + esc(fmtShort(it.ts))
       }</span>
     </header>
     ${it.title ? `<h3 class="ititle">${highlight(it.title)}</h3>` : ''}
     ${showText ? `<div class="itext clip">${postTextHtml(it)}</div>` : ''}
     ${String(it.kind || '').startsWith('live') ? liveTimesHtml(it) : ''}
     ${thumbs ? `<div class="ithumbs">${thumbs}</div>` : ''}
     <footer class="ifoot">
       ${chips.map((m) => `<span class="m">${esc(m)}</span>`).join('')}
       ${it.url ? `<a href="${esc(it.url)}" data-link="${esc(it.url)}">打开 ↗</a>` : ''}
     </footer>`;
  // CSP-safe: no inline handlers, so drop broken thumbnails from JS
  // hotlinks die often (CDN expiry, VPN, deleted post): swap to the source glyph rather
  // than leaving the M3 broken-image square
  const railImg = n.querySelector('.irail img');
  if (railImg) {
    railImg.addEventListener(
      'error',
      () => {
        const box = railImg.parentElement;
        if (box) { box.innerHTML = ''; box.textContent = meta.icon || '•'; }
      },
      { once: true }
    );
  }
  n.querySelectorAll('.ithumbs img').forEach((img) => {
    img.addEventListener('error', () => img.remove(), { once: true });
  });
  n.querySelectorAll('.inline-emoji').forEach((img) => {
    img.addEventListener('error', () => {
      console.warn('Inline emoji image failed to load:', img.src);
      img.replaceWith(document.createTextNode(img.alt));
    }, { once: true });
  });
  n.addEventListener('click', (e) => {
    const t = e.target;
    const link = t.getAttribute && t.getAttribute('data-link');
    const zoom = t.getAttribute && t.getAttribute('data-zoom');
    if (link) { e.preventDefault(); api.openExternal(link); return; }
    // tapping the clamped paragraph expands it in place (M3 expandable list item)
    if (t.classList && (t.classList.contains('itext') || t.closest && t.closest('.itext'))) {
      n.classList.toggle('open');
      return;
    }
    if (zoom) { api.openExternal(zoom); return; }
    if (!it.read) { it.read = true; n.classList.remove('unread'); api.markRead([it.id]); renderSources(); renderBar(); }
  });
  return n;
}
function renderLive() {
  const box = $('liveGrid');
  box.innerHTML = '';
  for (const r of store.live) {
    const mins = r.startedAt ? Math.max(1, Math.round((Date.now() - r.startedAt) / 60000)) : 0;
    const c = el('div', 'lcard' + (r.live ? ' live' : ''));
    c.innerHTML =
      `<div class="live-head"><span class="st">${r.live ? 'LIVE' : '待播'}</span>
        <b class="live-name">${esc(r.label)}</b></div>
       <div class="live-status">${r.live ? `直播中${r.startedAt ? ` · 已播 ${mins} 分钟` : ''}` : r.lastEnd ? '已结束' : '未开播'}</div>
       <h4>${esc(r.title || '（无标题）')}</h4>
       <div class="meta">${esc(r.detail || '')}${r.online ? ' · 人气 ' + fmtNum(r.online) : ''}</div>
      <div class="livetimes">${
        r.live
          ? `<div>开播：${r.startedAt ? fmtCN(r.startedAt, true) : '时间未知'}</div>${r.lastSeenLiveAt ? `<div>最后确认：${fmtCN(r.lastSeenLiveAt, true)}</div>` : ''}`
          : r.lastStart || r.lastEnd
          ? `<div>上次开播：${r.lastStart ? fmtCN(r.lastStart, true) : '时间未知'}</div><div>${r.source === 'twitch' ? '发现结束' : '上次结束'}：${r.lastEnd ? fmtCN(r.lastEnd, true) : '时间未知（当时程序未运行）'}</div>`
          : '尚未开播'
      }</div>
       <div style="margin-top:8px"><a href="${esc(r.url)}">进入 ↗</a></div>`;
    c.querySelector('a').onclick = (e) => { e.preventDefault(); api.openExternal(r.url); };
    box.appendChild(c);
  }
  if (!store.live.length) box.innerHTML = '<p class="hint">直播看板为空：请在设置中启用 Bilibili 直播 / YouTube。</p>';
}
function renderDiag() {
  const t = $('diagTable');
  t.innerHTML =
    '<tr><th>来源</th><th>状态</th><th>策略 / 说明</th><th>上次</th><th>下次</th><th></th></tr>' +
    [...new Set(store.statuses.map((status) => platformFor(status.source)))].map(statusOf)
      .map((s) => {
        const m = SOURCE_META[s.source] || { label: s.label || s.source, icon: '•' };
        const subs =
          s.accounts && s.accounts.length > 1
            ? s.accounts
                .map(
                  (p) =>
                    `<div class="sub"><span class="dot ${p.ok ? (p.live ? 'ok' : '') : 'err'}"></span> ${esc(p.label)} — ${esc(
                      String(p.detail || '').slice(0, 90)
                    )}${p.hint ? ` <span class="hint">(${esc(String(p.hint).slice(0, 60))})</span>` : ''}</div>`
                )
                .join('')
            : '';
        return `<tr>
        <td data-label="来源">${m.icon} <b>${esc(m.label)}</b><br><span class="s">${esc(s.source)}</span></td>
        <td data-label="状态"><span class="dot ${dotClass(s)}" style="display:inline-block"></span> ${s.ok === null ? '未运行' : s.ok ? '正常' : s.partial ? '部分异常' : '异常'}${s.live ? ' <span class="pill">LIVE</span>' : ''}</td>
        <td data-label="策略 / 说明">${s.running ? '<span class="pill">检查中…</span> ' : ''}${esc(String(s.detail || '').slice(0, 160))}${subs}${s.hint ? `<br><span class="hint">${esc(s.hint)}</span>` : ''}</td>
        <td class="s" data-label="上次">${s.ts ? fmtCN(s.ts, true) : '—'}</td>
        <td class="s" data-label="下次">${s.next ? Math.max(0, Math.round((s.next - Date.now()) / 1000)) + 's' : '—'}</td>
        <td><button class="btn tiny" data-check="${esc(s.source)}">检查</button>${
          historyOf(s.source).supported ? ` <button class="btn tiny" data-older="${esc(s.source)}">${store.loading[s.source] ? '回溯中…' : '更早'}</button>` : ''
        } <button class="btn tiny" data-resync="${esc(s.source)}">同步</button></td></tr>`;
      })
      .join('');
  t.querySelectorAll('[data-older]').forEach((b) => {
    b.onclick = () => pullOlder(b.dataset.older);
  });
  t.querySelectorAll('[data-resync]').forEach((b) => {
    b.onclick = () => startResync(b.dataset.resync);
    b.disabled = store.resync.running || !api.resync || (b.dataset.resync === 'bilibili' && !sourceEnabled('bilibili'));
    b.title = '强制同步该平台近 ' + RS_DAYS() + ' 天（重新完整拉取，不弹通知、不删更早内容）';
  });
  t.querySelectorAll('[data-check]').forEach((b) => {
    b.disabled = b.dataset.check === 'bilibili' && !sourceEnabled('bilibili');
    b.onclick = async () => {
      b.disabled = true;
      setStatus('检查 ' + b.dataset.check + ' …');
      try {
        await api.check(b.dataset.check);
        await refreshAll(true);
        setStatus('就绪');
      } catch (error) {
        console.error('Platform check failed:', error);
        setStatus('检查失败：' + error.message);
      } finally {
        b.disabled = false;
      }
    };
  });
  api.logTail().then((lines) => {
    $('log').textContent = (lines || []).map((l) => `${new Date(l.ts).toLocaleTimeString()} ${l.msg}`).join('\n') || '（暂无日志）';
    $('log').scrollTop = $('log').scrollHeight;
  });
}
function renderBar() {
  const live = store.live.filter((r) => r.live);
  $('liveStrip').classList.toggle('on', live.length > 0);
  const next = store.statuses.filter((s) => s.next && s.next > Date.now()).map((s) => s.next).sort((a, b) => a - b)[0];
  $('liveText').textContent = live.length
    ? `正在直播：${live.map((l) => l.label + (l.title ? ' · ' + l.title : '')).join('   ·   ')}`
    : `暂无直播 · 未读 ${counts().all} 条`;
  $('nextPoll').textContent = next ? `${Math.round((next - Date.now()) / 1000)}s 后` : '—';
  $('btnPause').textContent = store.paused ? '恢复通知' : '暂停通知';
  $('btnPause').classList.toggle('active', store.paused);
  const u = counts().all;
  document.title = `${u ? `(${u}) ` : ''}やーちゃん Watch`;
}



/* --------------------------- appearance controls ------------------------- */
function renderAppearanceGroup() {
  const g = store.settings.general;
  const cur = g.theme || 'light';
  const themeSel = select(cur, [
    ['light', '浅色（默认，护眼亮底）'],
    ['dark', '深色（原主题）'],
    ['sys', '跟随系统'],
  ]);
  themeSel.onchange = () => setAppearance({ theme: themeSel.value });
  const densSel = select(g.density || 'comfortable', [
    ['comfortable', '宽松（默认，字号与行距更大）'],
    ['compact', '紧凑（一屏更多条目）'],
  ]);
  densSel.onchange = () => setAppearance({ density: densSel.value });
  const fsRange = el('input');
  fsRange.type = 'range';
  fsRange.min = 90;
  fsRange.max = 170;
  fsRange.step = 5;
  fsRange.value = String(g.fontScale || 115);
  const fsOut = el('b', null, `${g.fontScale || 115}%`);
  fsRange.oninput = () => {
    fsOut.textContent = `${fsRange.value}%`;
    store.settings.general.fontScale = Number(fsRange.value);
    applyAppearance();
  };
  fsRange.onchange = () => setAppearance({ fontScale: Number(fsRange.value) });
  const row = el('div', 'field');
  row.appendChild(el('label', null, '整体字号'));
  const flex = el('div');
  flex.style.cssText = 'display:flex;gap:10px;align-items:center';
  flex.append(fsRange, fsOut);
  row.appendChild(flex);
  row.appendChild(el('span', 'hint', '整个界面一起放大（含按钮、缩略图），不是只放大字'));
  const laySel = select((store.settings.general || {}).layout || 'list', [
    ['list', '列表（左图右文，一屏最多）'],
    ['grid', '卡片网格（宽窗口下 2-3 列）'],
  ]);
  const layRow = el('div', 'field');
  layRow.appendChild(el('label', null, '信息流布局'));
  layRow.append(laySel);
  layRow.appendChild(el('span', 'hint', '两种都是 Material 3 规范：列表用「带前置媒体的列表项」，网格用「媒体卡片」。日期只显示一次，正文超 4 行自动折叠，点正文即可展开'));
  laySel.onchange = async () => {
    await setAppearance({ layout: laySel.value });
    renderFeed();
    setStatus(laySel.value === 'grid' ? '已切换到卡片网格' : '已切换到紧凑列表');
  };
  const preview = el('div', 'card');
  preview.style.marginTop = '4px';
  preview.innerHTML =
    `<div class="meta" style="display:flex;gap:8px;align-items:center"><span class="tag bilibiliLive">🔴 直播</span><b>卡诺娅Kanoa · 直播 22529843</b><span class="when" style="margin-left:auto">${esc(fmtCN(Date.now()))}<i>刚刚</i></span></div>
     <div class="ititle" style="margin:6px 0 4px">🔴 开播 · 卡诺娅Kanoa</div>
     <div class="itext">天命人酸败修仙大乱斗！这是一段示例正文，用来确认当前字号看着舒不舒服。</div>`;
  return acc('② 外观（主题 / 字号）', !!(cur === 'light' && (g.fontScale || 115) === 115), [
    field('主题', themeSel),
    field('密度', densSel),
    layRow,
    row,
    el('div','hint','当前解析结果：' + resolveTheme(cur, matchMedia && matchMedia('(prefers-color-scheme: dark)').matches) + '；深色主题仍然保留，随时可切回。'),
    preview,
  ]);
}

/* ---------------------------- watch-list editor ---------------------------- */
const talentEditor = { openKey: null, query: '' };
function refreshTalentRow(row, t) {
  row.querySelector('.talent-name').textContent = t.name || t.key;
  row.querySelector('.talent-platforms').textContent = [
    t.enabled === false ? '已停用' : '',
    t.biliUid || t.biliRoom ? 'Bilibili' : '',
    (t.xHandles || []).length ? 'X' : '',
    t.youtubeHandle || t.youtubeChannelId ? 'YouTube' : '',
    t.twitchHandle ? 'Twitch' : '',
    t.qqChannel || (t.qqGroups || []).length ? 'QQ' : '',
    t.missEvanId || t.missEvanRoom ? '猫耳FM' : '',
  ].filter(Boolean).join(' · ') || '尚未配置平台';
  row.classList.toggle('off', t.enabled === false);
  row.dataset.searchText = [
    t.key, t.name, t.biliUid, t.biliRoom, t.missEvanId, t.missEvanRoom,
    t.youtubeHandle, t.youtubeChannelId, t.twitchHandle, t.qqChannel,
    ...(t.xHandles || []), ...(t.qqGroups || []),
  ].filter(Boolean).join(' ').toLowerCase();
}
function tInput(t, key, type, ph, labelText) {
  const i = input(type, t[key] == null ? '' : t[key], { placeholder: ph || '' });
  i.onchange = () => {
    const v = type === 'number' ? Number(i.value) || '' : i.value.trim();
    patchTalent(t.key, { [key]: v });
  };
  return field(labelText, i);
}
function patchTalent(key, patch) {
  const list = (store.settings.talents || []).map((x) => (x.key === key ? { ...x, ...patch } : x));
  store.settings.talents = list.map((x) => (x.key === key ? { ...x, ...patch } : x));
  for (const row of document.querySelectorAll('.trow[data-talent-key]')) {
    if (row.dataset.talentKey === key) refreshTalentRow(row, list.find((t) => t.key === key));
  }
  const edited = { talents: list };
  if (patch.missEvanRoom) {
    edited.missevan = { accounts: (store.settings.missevan?.accounts || []).filter((a) => a.talent === key).map((a) => ({ ...a, roomId: String(patch.missEvanRoom), live: true })) };
  }
  api.setSettings(edited);
  setStatus(`已更新 ${patch.name || key}`);
  renderSources();
}
function renderTalentsGroup() {
  const ts = store.settings.talents || [];
  const body = [];
  const rows = [];
  for (const t of ts) {
    const id = store.identities[t.key];
    const row = el('details', 'trow' + (t.enabled === false ? ' off' : ''));
    row.dataset.talentKey = t.key;
    row.open = talentEditor.openKey === t.key;
    rows.push(row);
    row.ontoggle = () => {
      if (!row.isConnected) return;
      if (row.open) {
        talentEditor.openKey = t.key;
        rows.forEach((other) => { if (other !== row) other.open = false; });
      } else if (talentEditor.openKey === t.key) talentEditor.openKey = null;
    };
    const on = el('input');
    on.type = 'checkbox';
    on.checked = t.enabled !== false;
    on.setAttribute('aria-label', `监控 ${t.name || t.key}`);
    on.onclick = (event) => event.stopPropagation();
    on.onchange = () => patchTalent(t.key, { enabled: on.checked });
    row.innerHTML = `<summary class="thead"></summary>`;
    const head = row.querySelector('.thead');
    head.append(on);
    if (id && id.face) {
      const img = el('img');
      img.src = id.face;
      img.addEventListener('error', () => img.remove());
      head.append(img);
    }
    const overview = el('span', 'talent-overview');
    overview.append(el('b', 'talent-name'), el('span', 'talent-platforms'));
    head.append(overview, el('span', 'talent-caret', '设置 ▾'));
    refreshTalentRow(row, t);
    const identity =
      el(
        'span',
        'who',
        id
          ? id.ok
            ? `✔ ${esc(id.uname || '')}${id.roomUid && id.roomMatchesUid ? ' · 房间归属一致' : id.roomUid && !id.roomMatchesUid ? ' · ⚠ 房间 uid ' + id.roomUid : ''}`
            : '⚠ ' + esc(id.error || id.roomError || id.nameError || '无法验证')
          : ''
      );
    const grid = el('div', 'tgrid');
    grid.append(
      tInput(t, 'name', 'text', '艺名', '名称'),
      tInput(t, 'biliUid', 'number', '空间 UID', 'B站 UID (空间动态)'),
      tInput(t, 'missEvanId', 'number', '37680929', '猫耳FM 主页 id'),
      tInput(t, 'missEvanRoom', 'number', '869215180', '猫耳直播间 ID'),
      tInput(t, 'biliRoom', 'number', '直播间号', 'B站直播间'),
      field(
        'X 用户名（逗号分隔）',
        (() => {
          const i = input('text', (t.xHandles || []).join(', '));
          i.onchange = () =>
            patchTalent(t.key, { xHandles: i.value.split(/[,，\s]+/).map((x) => x.replace(/^@/, '').trim()).filter(Boolean) });
          return i;
        })()
      ),
      tInput(t, 'youtubeHandle', 'text', '@Ya-chan', 'YouTube handle'),
      tInput(t, 'twitchHandle', 'text', 'yaaaaaachan', 'Twitch 用户名'),
      tInput(t, 'qqChannel', 'text', '频道 id（可选）', 'QQ 频道 id'),
      (() => {
        const i = input('textarea', (t.qqGroups || []).join('\n'));
        i.style.minHeight = '48px';
        i.onchange = () => patchTalent(t.key, { qqGroups: i.value.split('\n').map((x) => x.trim()).filter(Boolean) });
        const f = field('QQ 群名（每行一个，用于把群消息归到此人）', i, '复制消息时按群名判断归属；例：Ya酱笑声护理协会');
        f.classList.add('talent-groups');
        return f;
      })()
    );
    const btn = el('button', 'btn tiny', '验证身份');
    btn.onclick = async () => {
      btn.disabled = true;
      btn.textContent = '验证中…';
      const person = store.settings.talents.find((x) => x.key === t.key);
      const r = api.inspectTalent ? await api.inspectTalent(person) : { ok: false, error: 'preview mode' };
      store.identities[t.key] = r;
      btn.disabled = false;
      btn.textContent = '验证身份';
      renderSettings();
      setStatus(r.ok ? `${r.uname || t.name}：已验证` : '验证失败：' + (r.error || r.roomError || r.nameError || ''));
    };
    const hy = el('button', 'btn tiny', '自动补全（UID→房间/名称）');
    hy.onclick = async () => {
      hy.disabled = true;
      hy.textContent = '查询中…';
      const person = store.settings.talents.find((x) => x.key === t.key);
      const r = api.hydrateTalent ? await api.hydrateTalent(person) : { ok: false, error: '预览模式' };
      hy.disabled = false;
      hy.textContent = '自动补全（UID→房间/名称）';
      if (r.ok) {
        store.settings.talents = r.talents || store.settings.talents;
        setStatus(
          (r.notes || []).length
            ? r.notes.join('；')
            : r.biliRoom
            ? `已补全：房间 ${r.biliRoom}`
            : '没有可补全的信息（该 UID 可能没有公开直播间）'
        );
        renderSettings();
        renderSources();
      } else setStatus('补全失败：' + r.error);
    };
    const del = el('button', 'btn tiny ghost', '移除');
    del.onclick = async () => {
      del.disabled = true;
      try {
        const result = await api.removeTalent(t.key);
        if (!result.ok) throw new Error(result.error || '移除失败');
        store.settings = result.settings;
        if (talentEditor.openKey === t.key) talentEditor.openKey = null;
        renderSettings();
        renderSources();
        setStatus('已从名单移除');
      } catch (error) {
        del.disabled = false;
        setStatus('移除失败：' + error.message);
      }
    };
    const acts = el('div', 'row2');
    acts.style.marginTop = '8px';
    acts.append(btn, hy, del);
    const editor = el('div', 'talent-editor');
    if (id) editor.append(identity);
    editor.append(grid, acts);
    row.append(editor);
    body.push(row);
  }
  const search = input('search', talentEditor.query, { placeholder: '搜索名称、UID、房间号或账号', 'aria-label': '搜索监控人员' });
  const count = el('span', 'hint');
  count.setAttribute('aria-live', 'polite');
  const filter = () => {
    talentEditor.query = search.value;
    const query = search.value.trim().toLowerCase();
    let visible = 0;
    rows.forEach((row) => {
      row.hidden = !row.dataset.searchText.includes(query);
      if (!row.hidden) visible++;
    });
    count.textContent = `显示 ${visible} / ${ts.length} 人；点击人员展开设置`;
  };
  search.oninput = filter;
  filter();
  const tools = el('div', 'talent-tools');
  tools.append(search, count);
  body.unshift(tools);
  /* ---- paste-to-add ---- */
  const box = input('textarea', '', { placeholder: '粘贴任意链接：\nhttps://space.bilibili.com/688053738/dynamic\nhttps://live.bilibili.com/22529843\nhttps://x.com/some_vtuber\nhttps://www.youtube.com/@SomeChannel\nhttps://www.twitch.tv/yaaaaaachan\n或者只写数字 UID / 房间号（会自动判断是空间还是直播间）' });
  box.style.minHeight = '74px';
  const out = el('div', 'hint');
  const btn = el('button', 'btn primary', '识别并添加');
  btn.onclick = async () => {
    const text = box.value.trim();
    if (!text) { out.textContent = '先粘贴链接或 ID。'; return; }
    btn.disabled = true;
    btn.textContent = '识别中…';
    out.textContent = '';
    const res = api.addTalent ? await api.addTalent(text) : { error: '预览模式不可用' };
    btn.disabled = false;
    btn.textContent = '识别并添加';
    if (res.error) {
      out.innerHTML = `<span style="color:var(--coral)">✗ ${esc(res.error)}</span>`;
      setStatus('添加失败');
      return;
    }
    store.settings.talents = res.talents;
    talentEditor.openKey = res.row.key;
    talentEditor.query = '';
    box.value = '';
    out.innerHTML =
      `<span style="color:var(--glass)">✔ ${res.updated ? '已更新' : '已添加'} ${esc(res.row.name)}</span> ` +
      `<span class="s">${esc([res.row.biliUid ? 'UID ' + res.row.biliUid : '', res.row.biliRoom ? '房间 ' + res.row.biliRoom : '', res.row.xHandles.length ? 'X ' + res.row.xHandles.join(',') : '', res.row.youtubeHandle, res.row.twitchHandle ? 'Twitch ' + res.row.twitchHandle : ''].filter(Boolean).join(' · '))}</span>` +
      (res.notes && res.notes.length ? `<br>${res.notes.map(esc).join('<br>')}` : '');
    renderSettings();
    renderSources();
    renderTalentPick();
    setStatus(res.updated ? '已合并到现有条目' : '已加入监控名单');
  };
  const paste = el('button', 'btn tiny ghost', '粘贴');
  paste.onclick = async () => {
    try {
      box.value = await navigator.clipboard.readText();
    } catch {
      out.textContent = '无法读取剪贴板，请直接粘贴到输入框。';
    }
  };
  const actions = el('div', 'row2');
  actions.style.marginTop = '8px';
  actions.append(btn, paste);
  const adder = el('div');
  adder.append(field('① 粘贴链接 / ID 添加人员', box), actions, out);

  const ioRow = el('div', 'row2');
  const copyList = el('button', 'btn tiny', '复制名单 JSON');
  copyList.onclick = async () => {
    const json = JSON.stringify(store.settings.talents, null, 2);
    try { await navigator.clipboard.writeText(json); api.selfCopied && api.selfCopied(json); setStatus('名单 JSON 已复制（可粘贴到另一台机器）'); } catch { prompt('手动复制：', json); }
  };
  const loadFile = el('button', 'btn tiny ghost', '从导出的 settings 导入');
  loadFile.onclick = async () => {
    const json = prompt('粘贴之前导出的 JSON（可为整个导出文件或仅为名单数组）：');
    if (!json) return;
    try {
      const parsed = JSON.parse(json);
      const list = Array.isArray(parsed) ? parsed : parsed.talents || (parsed.settings && parsed.settings.talents);
      if (!Array.isArray(list) || !list.length) throw new Error('没找到名单数组');
      await api.setSettings({ talents: list });
      store.settings.talents = list;
      talentEditor.openKey = null;
      talentEditor.query = '';
      renderSettings();
      renderSources();
      setStatus(`已导入 ${list.length} 位人员`);
    } catch (e) {
      setStatus('导入失败：' + e.message);
    }
  };
  ioRow.append(copyList, loadFile);

  const add = el('button', 'btn', '＋ 手动新增一行');
  add.onclick = async () => {
    const key = 'talent' + (Date.now() % 1000);
    const list = [...(store.settings.talents || []), { key, name: '新艺名', enabled: false, biliUid: '', biliRoom: '', xHandles: [], youtubeHandle: '', qqChannel: '' }];
    store.settings.talents = list;
    talentEditor.openKey = key;
    talentEditor.query = '';
    await api.setSettings({ talents: list });
    renderSettings();
  };
  const addPanel = acc('添加 / 导入人员', !ts.length, [adder, add, ioRow]);
  body.push(addPanel);
  body.push(
    el(
      'div',
      'hint',
      '每一行会自动派生出该人员的 B站动态 / 直播间 / X 账号 / YouTube / QQ 频道 监视项。「验证身份」直接查询 B站公开接口，确认直播间确实属于填写的 UID。'
    )
  );
  return acc('① 监控名单', true, body);
}
/* -------------------------------- settings ------------------------------- */
function field(label, node, hint) {
  const f = el('div', 'field');
  f.appendChild(el('label', null, esc(label)));
  const n = typeof node === 'function' ? node() : node;
  if (n instanceof Node) f.appendChild(n);
  else f.appendChild(el('span', 'hint', '（配置项渲染失败）'));
  if (hint) f.appendChild(el('span', 'hint', esc(hint)));
  return f;
}
function input(type, value, attrs = {}) {
  const i = el(type === 'textarea' ? 'textarea' : 'input');
  if (type === 'textarea') i.value = value || '';
  else { i.type = type; i.value = value == null ? '' : value; }
  Object.entries(attrs).forEach(([k, v]) => i.setAttribute(k, v));
  return i;
}
function select(value, opts) {
  const s = el('select');
  s.innerHTML = opts.map((o) => `<option value="${esc(o[0])}" ${String(o[0]) === String(value) ? 'selected' : ''}>${esc(o[1])}</option>`).join('');
  return s;
}
function sw(label, checked, hint) {
  const row = el('label', 'switch');
  const i = el('input');
  i.type = 'checkbox';
  i.checked = !!checked;
  row.appendChild(el('span', null, esc(label) + (hint ? `<br><span class="hint">${esc(hint)}</span>` : '')));
  row.appendChild(i);
  row.dataset.flag = '1';
  return { row, i };
}
function acc(title, open, bodyNodes) {
  const d = el('details', 'acc');
  d.open = !!open;
  d.innerHTML = `<summary>${esc(title)}<span class="caret">▾</span></summary>`;
  const b = el('div', 'body');
  bodyNodes.forEach((n) => b.appendChild(n));
  d.appendChild(b);
  return d;
}

function renderLocalSyncGroup() {
  const box = el('div');
  const detail = el('div', 'hint', '正在读取局域网同步状态…');
  const controls = el('div', 'row2');
  const code = input('text', '', { placeholder: '输入电脑显示的配对码', autocomplete: 'off' });
  const action = el('button', 'btn', '启用');
  const stop = el('button', 'btn ghost', '停止同步');
  const independent = sw('电脑在线时手机也监控并转发', false,
    '手机使用本机配置的转发或 Telegram；两台设备可能发送重复推送，耗电和网络请求也会增加。手机的 Telegram 指令轮询仍会暂停。');
  independent.row.hidden = true;
  controls.append(code, action, stop);
  box.append(detail, controls, independent.row, el('div', 'hint', '同一局域网：首次配对以电脑名单为准；断开后手机恢复监控，网络中断时可能出现重复提醒。凭据不会同步。'));
  const panel = acc('⑮ 局域网同步', false, [box]);
  if (!api.localSyncStatus) {
    detail.textContent = '此运行环境不支持局域网同步。';
    controls.hidden = true;
    return panel;
  }
  async function update(schedule = true) {
    try {
      const state = await api.localSyncStatus();
      if (!panel.isConnected) return;
      const desktop = state.role === 'desktop';
      independent.row.hidden = desktop || !state.available || !api.localSyncSetIndependentForwarding;
      independent.i.checked = !!state.independentForwarding;
      code.hidden = desktop || state.enabled;
      action.hidden = desktop && !!state.enabled && state.running;
      stop.hidden = !state.enabled;
      action.disabled = !desktop && !state.available;
      action.textContent = desktop ? (state.enabled ? '重试启动' : '在电脑启用同步') : (state.enabled ? '立即同步' : '配对电脑');
      const message = desktop
        ? (state.enabled ? (state.running ? `电脑同步已启用。配对码：${state.code}` : '电脑同步未启动') : '尚未启用。')
        : (!state.available ? '仅 Android 应用支持配对。' : !state.enabled ? '尚未配对。' : state.connected ? (state.independentForwarding ? '已连接电脑；手机也在监控并转发。' : '已连接电脑；手机监控已暂停。') : '电脑未连接；手机监控运行中。');
      detail.textContent = message + (state.error ? ` ${state.error}` : '') + (state.warning ? ` ${state.warning}` : '');
    } catch (error) {
      if (panel.isConnected) detail.textContent = `读取同步状态失败：${error.message}`;
    }
    if (schedule && panel.isConnected) setTimeout(update, 5000);
  }
  independent.i.onchange = async () => {
    const enabled = independent.i.checked;
    independent.i.disabled = true;
    try {
      await api.localSyncSetIndependentForwarding(enabled);
      setStatus('手机转发设置已保存');
      await update(false);
    } catch (error) {
      independent.i.checked = !enabled;
      detail.textContent = `保存手机转发设置失败：${error.message}`;
    } finally {
      independent.i.disabled = false;
    }
  };
  action.onclick = async () => {
    action.disabled = true;
    try {
      const state = await api.localSyncStatus();
      let result;
      if (state.role === 'desktop') result = await api.localSyncStart();
      else if (state.enabled) result = await api.localSyncNow();
      else result = await api.localSyncPair(code.value);
      await refreshAll(false);
      setStatus(result.error ? `局域网同步：${result.error}` : '局域网同步设置已保存');
    } catch (error) {
      detail.textContent = `局域网同步失败：${error.message}`;
      action.disabled = false;
    }
  };
  stop.onclick = async () => {
    if (!window.confirm('停止同步并解除配对？监控名单和历史会保留。')) return;
    stop.disabled = true;
    try {
      await api.localSyncStop();
      await refreshAll(false);
      setStatus('局域网同步已停止');
    } catch (error) {
      detail.textContent = `停止同步失败：${error.message}`;
      stop.disabled = false;
    }
  };
  setTimeout(update, 0);
  return panel;
}

const BACKGROUND_MONITORING_KEY = 'yachan:backgroundMonitoringEnabled';
let backgroundMonitoringError = '';
let backgroundMonitoringRestore = null;

function androidBackgroundPlugin() {
  const capacitor = window.Capacitor;
  if (!capacitor || !capacitor.isNativePlatform() || capacitor.getPlatform() !== 'android') return null;
  return capacitor.Plugins.BackgroundMonitoring;
}

function restoreBackgroundMonitoring() {
  const plugin = androidBackgroundPlugin();
  if (!plugin) return Promise.resolve();
  if (backgroundMonitoringRestore) return backgroundMonitoringRestore;
  backgroundMonitoringRestore = (async () => {
    try {
      if (window.localStorage.getItem(BACKGROUND_MONITORING_KEY) !== 'true') return;
      const state = await plugin.status();
      if (!state.running) await plugin.start();
      backgroundMonitoringError = '';
    } catch (error) {
      backgroundMonitoringError = `恢复后台监控失败：${error.message}`;
      console.error(backgroundMonitoringError);
      setStatus(backgroundMonitoringError);
    }
  })().finally(() => { backgroundMonitoringRestore = null; });
  return backgroundMonitoringRestore;
}

function renderBackgroundMonitoringGroup() {
  const plugin = androidBackgroundPlugin();
  if (!plugin) return null;
  const toggle = sw('屏幕关闭时继续监控', false,
    '开启后显示常驻通知并保持 CPU 唤醒，耗电增加。重新打开应用时自动恢复；系统仍可能暂停或销毁 WebView，提醒可能延迟或中断。');
  const detail = el('div', 'hint', '正在读取后台监控状态…');
  const panel = acc('⑯ Android 后台监控', false, [toggle.row, detail]);
  toggle.i.disabled = true;
  async function update() {
    try {
      if (backgroundMonitoringRestore) await backgroundMonitoringRestore;
      const state = await plugin.status();
      const enabled = window.localStorage.getItem(BACKGROUND_MONITORING_KEY) === 'true';
      toggle.i.checked = enabled;
      detail.textContent = backgroundMonitoringError || (state.running ? '后台监控已启用；请勿强行停止应用。'
        : enabled ? '后台监控已设置，但当前未运行；重新打开应用可尝试恢复。' : '后台监控未启用。');
      toggle.i.disabled = false;
    } catch (error) {
      detail.textContent = `读取后台监控状态失败：${error.message}`;
    }
  }
  toggle.i.onchange = async () => {
    const enabled = toggle.i.checked;
    toggle.i.disabled = true;
    try {
      if (enabled) {
        const permission = await api.notifPermission();
        if (permission !== 'granted') throw new Error('请先允许应用通知（' + permission + '）');
        await plugin.start();
        try {
          window.localStorage.setItem(BACKGROUND_MONITORING_KEY, 'true');
        } catch (error) {
          try { await plugin.stop(); }
          catch (stopError) { throw new Error(`${error.message}；停止后台服务失败：${stopError.message}`); }
          throw error;
        }
      } else {
        await plugin.stop();
        window.localStorage.setItem(BACKGROUND_MONITORING_KEY, 'false');
      }
      backgroundMonitoringError = '';
      await update();
    } catch (error) {
      toggle.i.checked = !enabled;
      toggle.i.disabled = false;
      detail.textContent = `后台监控操作失败：${error.message}`;
    }
  };
  update();
  return panel;
}

/**
 * lines -> account overrides. "name" = add/keep, "!name" = retire the row that
 * the watch-list derives, "name|显示名" = custom label.
 */
function parseOverrides(text, mk) {
  return text
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((line) => {
      const off = line.startsWith('!');
      const raw = off ? line.slice(1).trim() : line;
      const [id, label] = raw.split('|').map((y) => y.trim());
      return { ...mk(id, label), enabled: !off };
    });
}
function renderQqHousekeeping() {
  const box = el('div', 'card');
  box.style.padding = '10px';
  const days = input('number', 30, { min: 1, step: 1, id: 'qqHousekeepDays' });
  const older = el('button', 'btn', '按天数清理 QQ 消息');
  older.id = 'qqHousekeepOlder';
  const all = el('button', 'btn', '清空 QQ 消息');
  all.id = 'qqHousekeepAll';
  const feedback = el('div', 'hint');
  const supported = typeof api.housekeepQQ === 'function';
  older.disabled = all.disabled = !supported;
  if (!supported) feedback.textContent = '当前运行环境不支持 QQ 清理，请重启更新后的桌面应用。';
  const run = async (mode) => {
    const value = Number(days.value);
    if (mode === 'older' && (!Number.isSafeInteger(value) || value < 1)) {
      setStatus('QQ 清理天数必须为正整数');
      return;
    }
    const scope = mode === 'all' ? '全部未收藏的 QQ 消息' : `${value} 天前的未收藏 QQ 消息`;
    if (!confirm(`确定删除${scope}？\n保留收藏记录，不影响其他来源。\nQQ 桥接和剪贴板消息无法通过重新同步恢复。`)) return;
    older.disabled = all.disabled = true;
    try {
      const result = await api.housekeepQQ(mode === 'all' ? { mode } : { mode, days: value });
      await refreshAll(true);
      feedback.textContent = `已删除 ${result.removed} 条 QQ 消息，剩余 ${result.remaining} 条；保留 ${result.keptStarred} 条收藏记录` +
        (result.keptUnknown ? `、${result.keptUnknown} 条时间未知记录` : '');
      setStatus(feedback.textContent);
    } catch (e) {
      console.error('QQ housekeeping failed:', e);
      feedback.textContent = 'QQ 清理失败：' + e.message;
      setStatus(feedback.textContent);
    } finally {
      older.disabled = all.disabled = !supported;
    }
  };
  older.onclick = () => run('older');
  all.onclick = () => run('all');
  box.append(
    el('label', null, 'QQ 消息手动清理'),
    field('删除多少天前的消息', days),
    older, all,
    el('div', 'hint', '仅清理所有 QQ 账号的本地记录，保留已有收藏标记。按天数清理会保留时间未知的消息；清空会删除这些消息。重新同步本身不会清空历史。'),
    feedback
  );
  return box;
}

function renderSettings() {
  const s = store.settings;
  const host = $('settings');
  if (!s) { host.innerHTML = '<p class="hint">读取设置中…</p>'; return; }
  host.innerHTML = '';
  const g = s.general;

  /* ---- general ---- */
  const notifRow = sw('桌面通知', g.notifications, '系统级 popup / toast');
  const soundRow = sw('提示音', g.sound, '开播为三音上行，普通为新单音');
  const postRow = sw('新图文动态提醒', g.notifyOnPosts);
  const videoRow = sw('新视频提醒', g.notifyOnUpload);
  const liveRow = sw('开播 / 下播提醒', g.notifyOnLive);
  const liveStartRow = sw('└ 开播时提醒', g.notifyOnLiveStart !== false);
  const liveEndRow = sw('└ 下播时提醒', g.notifyOnLiveEnd !== false);
  const endSilentRow = sw('下播提醒不响铃', g.liveEndSilent !== false, '只弹通知/进列表不播音：凌晨下播也不会吵到你');
  const endQuietRow = sw('下播提醒也遵守免打扰', g.liveEndQuietHours !== false, '关掉后免打扰时段内仍会推下播；开播提醒总是突破免打扰');
  const quietRow = sw('夜间免打扰', g.quietHours.enabled, '仅关键词命中的高优先级消息会突破免打扰');
  const trayRow = sw('关闭窗口后在托盘继续运行', g.minimizeToTray);
  const autoRow = sw('开机自动启动', g.autostart);
  const cleanupRow = sw('跨日自动清理所有平台', g.autoCleanup !== false, '按本地自然日保留设置的同步天数（包含今天），收藏及时间未知的记录不删；错过午夜会在启动时补做');
  const testBtn = el('button', 'btn', '发送一条测试通知');
  testBtn.onclick = () => api.testNotify();
  const general = [
    notifRow.row, soundRow.row, postRow.row, videoRow.row, liveRow.row, liveStartRow.row, liveEndRow.row, endSilentRow.row, endQuietRow.row,
    field('免打扰时段', (() => {
      const box = el('div', 'row2');
      const a = input('time', g.quietHours.from); a.onchange = () => saveGeneral({ quietHours: { ...g.quietHours, from: a.value } });
      const b = input('time', g.quietHours.to); b.onchange = () => saveGeneral({ quietHours: { ...g.quietHours, to: b.value } });
      box.append(field('开始', a), field('结束', b));
      return box;
    })()),
    field('高优先级关键词（逗号分隔）', (() => {
      const i = input('text', (g.keywordAlerts || []).join(', '));
      i.onchange = () => saveGeneral({ keywordAlerts: i.value.split(/[,，]/).map((x) => x.trim()).filter(Boolean) });
      return i;
    })(), '命中时即使在免打扰也会通知并在信息流中高亮'),
    field('同步最近 / 自动保留 / 每次「载入更早」的天数', (() => {
      const i = input('number', g.backfillDays || 7, { min: 1, max: 365 });
      i.onchange = async () => {
        await saveGeneral({ backfillDays: Number(i.value) || 7 });
        store.settings.general.backfillDays = Number(i.value) || 7;
        renderSettings();
      };
      return i;
    })(), '默认 7 天。历史内容不会弹通知；点侧栏/信息流底部的「载入更早」再取同样天数'),
    cleanupRow.row,
    field('旧式信息流保留条数', (() => {
      const i = input('number', g.maxItems, { min: 50, max: 5000, step: 50 });
      i.disabled = g.autoCleanup !== false;
      i.onchange = () => saveGeneral({ maxItems: Number(i.value) });
      return i;
    })(), '仅关闭自动按日清理时使用，避免条数上限在当天提前删除记录'),
    trayRow.row, autoRow.row, testBtn,
  ];
  quietRow.i.onchange = () => saveGeneral({ quietHours: { ...g.quietHours, enabled: quietRow.i.checked } });
  notifRow.i.onchange = () => saveGeneral({ notifications: notifRow.i.checked });
  soundRow.i.onchange = () => saveGeneral({ sound: soundRow.i.checked });
  postRow.i.onchange = () => saveGeneral({ notifyOnPosts: postRow.i.checked });
  videoRow.i.onchange = () => saveGeneral({ notifyOnUpload: videoRow.i.checked });
  liveRow.i.onchange = () => saveGeneral({ notifyOnLive: liveRow.i.checked });
  liveStartRow.i.onchange = () => saveGeneral({ notifyOnLiveStart: liveStartRow.i.checked });
  liveEndRow.i.onchange = () => saveGeneral({ notifyOnLiveEnd: liveEndRow.i.checked });
  endSilentRow.i.onchange = () => saveGeneral({ liveEndSilent: endSilentRow.i.checked });
  endQuietRow.i.onchange = () => saveGeneral({ liveEndQuietHours: endQuietRow.i.checked });
  trayRow.i.onchange = () => saveGeneral({ minimizeToTray: trayRow.i.checked });
  cleanupRow.i.onchange = async () => {
    if (cleanupRow.i.checked && !confirm(`开启后按本地自然日自动删除所有平台超过 ${g.backfillDays || 7} 天的记录（包含今天），保留收藏和时间未知的记录。QQ 本地记录删除后不能靠同步恢复。确认开启？`)) {
      cleanupRow.i.checked = false;
      return;
    }
    await saveGeneral({ autoCleanup: cleanupRow.i.checked });
  };
  autoRow.i.onchange = async () => { await saveGeneral({ autostart: autoRow.i.checked }); api.autostart(autoRow.i.checked); };

  /* ---- X ---- */
  const t = s.twitter;
  const tOn = sw('启用 X 监视', t.enabled);
  tOn.i.onchange = () => saveSource('twitter', { enabled: tOn.i.checked });
  const tAcc = field(
    'X 账号覆盖（默认由监控名单派生；!前缀=停用该行，可加 |显示名）',
    (() => {
      const known = new Set((store.settings.talents || []).flatMap((x) => x.xHandles || []));
      const i = input(
        'textarea',
        (t.accounts || [])
          .map((a) => (a.enabled === false ? '!' : '') + a.username + (known.has(a.username) ? '' : ' |' + (a.label || '')))
          .join('\n')
      );
      i.onchange = () => {
        const accounts = parseOverrides(i.value, (id, label) => {
          const clean = String(id).replace(/^@/, '').replace(/https?:\/\/(x|twitter)\.com\//, '');
          return { key: clean, username: clean, label: label || '@' + clean };
        });
        saveSource('twitter', { accounts });
      };
      return i;
    })()
  );
  const tStrat = field('抓取策略', (() => {
    const sel = select(t.strategy, [
      ['auto', 'auto（内置浏览器优先，接口兜底）'], ['browser', 'browser（只用内置浏览器·推荐）'],
      ['api', 'api（官方 API v2 + Bearer）'], ['graphql', 'graphql（账号 Cookie）'],
      ['syndication', 'syndication（匿名 embed）'], ['rss', 'rss（RSSHub / Nitter）'],
    ]);
    sel.onchange = () => saveSource('twitter', { strategy: sel.value });
    return sel;
  })(), 'auto 现在先读内置浏览器里已登录的时间线，接口只在浏览器没结果时用；只想要浏览器就选 browser。抓到的推文若全部超出窗口会明确标注，不再静默算成功。');
  const tIv = field('轮询间隔（秒）', (() => {
    const i = input('number', Math.round(t.intervalMs / 1000), { min: 20, max: 3600 });
    i.onchange = () => saveSource('twitter', { intervalMs: Math.max(20000, Number(i.value) * 1000) });
    return i;
  })());
  const secret = (key, label, ph) =>
    field(label, (() => {
      const cur = t[key] || s.qq?.[key] || s.browser?.[key] || '';
      const i = input('text', typeof cur === 'string' && cur.startsWith('__SET__:') ? cur : '', { placeholder: ph });
      i.onchange = () => {
        const target = key === 'bilibiliCookies' ? 'browser' : key === 'botSecret' || key === 'bridgeToken' ? 'qq' : 'twitter';
        saveSource(target, { [key]: i.value });
      };
      return i;
    })(), '留空则保持不变');

  /* ---- bilibili ---- */
  const bd = s.bilibiliDynamic;
  const bdOn = sw('启用 Bilibili 动态监视', bd.enabled);
  bdOn.i.onchange = () => saveSource('bilibiliDynamic', { enabled: bdOn.i.checked });
  const bl = s.bilibiliLive;
  const blOn = sw('启用 Bilibili 直播监视', bl.enabled);
  blOn.i.onchange = () => saveSource('bilibiliLive', { enabled: blOn.i.checked });

  /* ---- youtube ---- */
  const y = s.youtube;
  const yOn = sw('启用 YouTube 监视', y.enabled);
  yOn.i.onchange = () => saveSource('youtube', { enabled: yOn.i.checked });

  const twitch = s.twitch;
  const twitchOn = sw('启用 Twitch 直播监视', twitch.enabled);
  twitchOn.i.onchange = () => saveSource('twitch', { enabled: twitchOn.i.checked });

  /* ---- qq ---- */
  const q = s.qq;
  const qOn = sw('启用 QQ 频道', q.enabled);
  qOn.i.onchange = () => { saveSource('qq', { enabled: qOn.i.checked }); setTimeout(refresh, 400); };
  const qPort = field('本地桥接端口', (() => {
    const i = input('number', q.bridgePort, { min: 1024, max: 65535 });
    i.onchange = () => saveSource('qq', { bridgePort: Number(i.value) });
    return i;
  })(), `POST http://127.0.0.1:${q.bridgePort}/qq`);

  const cmd = `curl -X POST http://127.0.0.1:${q.bridgePort || 8789}/qq -H 'content-type: application/json'${q.bridgeToken && q.bridgeToken.startsWith('__SET__') ? '' : ''} -d '{"text":"やーちゃん 開播啦","user":"やーちゃん","kind":"live","channel":"channelA"}'`;
  const copier = el('button', 'btn tiny', '复制推送示例');
  copier.onclick = () => { navigator.clipboard?.writeText(cmd); api.selfCopied && api.selfCopied(cmd); setStatus('已复制 QQ 推送示例'); };
  const code = el('pre', 'log');
  code.textContent = cmd;

  host.append(
    renderTalentsGroup(),
    renderAppearanceGroup(),
    acc('③ 通知与常规', true, general),
    acc('④ X / Twitter', true, [
      tOn.row, tAcc, tStrat, tIv,
      (() => {
        const wrap = el('div', 'tgline');
        const b = el('button', 'btn', '打开内置浏览器登录 X（持久化会话）');
        const lab = el('span', 'hint', '正在读取登录状态…');
        async function refresh() {
          try {
            const st = await api.browserStatus();
            const x = (st && st.x) || {};
            lab.innerHTML = x.hasCookies
              ? `<span class="cov">✓ 已抓到 X 会话 Cookie（auth_token + ct0）</span>`
              : `<span class="covno">✗ 引擎没有 X 凭据</span> <span class="hint">GraphQL 会返回空、匿名 syndication 会被 429；请在内置浏览器里登录 x.com 后回来，或手动填 auth_token / ct0 / Bearer</span>`;
          } catch (e) {
            lab.innerHTML = `<span class="tgerr">状态获取失败：${esc(String(e.message || e).slice(0, 80))}</span>`;
          }
        }
        b.onclick = async () => {
          await api.loginBrowser('x');
          setTimeout(refresh, 1500);
        };
        refresh();
        wrap.append(b, lab);
        return wrap;
      })(),
      secret('authCookie', 'auth_token（可选，Cookie 方案）', ''),
      secret('ct0', 'ct0（可选）', ''),
      secret('bearer', 'X API v2 Bearer Token（可选）', ''),
      field('RSS 基础地址（可选，自建 RSSHub / Nitter，{user} 可代替用户名）', (() => {
        const i = input('text', t.rssUrl, { placeholder: 'https://your-rss.example.com/twitter/user' });
        i.onchange = () => saveSource('twitter', { rssUrl: i.value });
        return i;
      })()),
    ]),
    acc('⑤ Bilibili 动态', false, [
      bdOn.row,
      field('抓取策略', (() => {
        const sel = select(bd.strategy || 'auto', [
          ['browser', '仅网页（不主动调用 API，推荐尝试）'],
          ['auto', '自动（API 优先，网页备用）'],
          ['api', '仅 API'],
        ]);
        sel.onchange = () => saveSource('bilibiliDynamic', { strategy: sel.value });
        return sel;
      })(), '仅网页需要桌面版内置浏览器；失败会明确报错，不回退到 API，也不调用历史 API。网页本身仍可能请求 B站接口。'),
      field('轮询间隔（秒）', (() => {
        const i = input('number', Math.round(bd.intervalMs / 1000), { min: 30 });
        i.onchange = () => saveSource('bilibiliDynamic', { intervalMs: Math.max(30000, Number(i.value) * 1000) });
        return i;
      })()),
      field('B站 UID 覆盖（默认由监控名单派生；!前缀=停用）', (() => {
        const known = new Set((store.settings.talents || []).map((x) => String(x.biliUid)));
        const i = input(
          'textarea',
          (bd.accounts || [])
            .map((a) => (a.enabled === false ? '!' : '') + (a.mid || a.key) + (known.has(String(a.mid || a.key)) ? '' : ' |' + (a.label || '')))
            .join('\n')
        );
        i.onchange = () => saveSource('bilibiliDynamic', { accounts: parseOverrides(i.value, (id, label) => ({ key: id, mid: Number(id), label: label || 'B站动态 ' + id })) });
        return i;
      })()),
      (() => {
        const wrap = el('div', 'tgline');
        const b = el('button', 'btn', '打开内置浏览器登录 Bilibili');
        b.onclick = async () => {
          await api.loginBrowser('bilibili');
          setTimeout(refresh, 1500);
        };
        const lab = el('span', 'hint', '正在读取登录状态…');
        async function refresh() {
          try {
            const st = await api.browserStatus();
            const bi = (st && st.bilibili) || {};
            lab.innerHTML = bi.hasSessdata
              ? `<span class="cov">✓ 引擎已拿到 B 站登录 Cookie（SESSDATA，来源：${esc(bi.from === 'browser' ? '内置浏览器' : '手动粘贴')}）</span>`
              : `<span class="covno">✗ 引擎未检测到 SESSDATA</span> <span class="hint">登录窗口里请确认已登录 https://www.bilibili.com ，或把浏览器 Cookie 粘贴到下面的「Bilibili Cookie」</span>`;
          } catch (e) {
            lab.innerHTML = `<span class="tgerr">状态获取失败：${esc(String(e.message || e).slice(0, 80))}</span>`;
          }
        }
        refresh();
        wrap.append(b, lab);
        return wrap;
      })(),
      secret('bilibiliCookies', '或粘贴 bilibili Cookies（含 SESSDATA 可看全部动态）', 'buvid3=...; SESSDATA=...'),
    ]),
    acc('⑥ Bilibili 直播', false, [
      blOn.row,
      field('抓取策略', (() => {
        const sel = select(bl.strategy || 'api', [
          ['browser', '仅网页（不主动调用 API，推荐尝试）'],
          ['auto', '自动（API 优先，网页备用）'],
          ['api', '仅 API'],
        ]);
        sel.onchange = () => saveSource('bilibiliLive', { strategy: sel.value });
        return sel;
      })(), '与动态共用 B站登录会话；网页读取失败不会被当成下播。网页加载更重，可适当调长轮询间隔。'),
      field('直播间号覆盖（默认由监控名单派生；!前缀=停用）', (() => {
        const knownR = new Set((store.settings.talents || []).map((x) => String(x.biliRoom)));
        const i = input(
          'textarea',
          (bl.accounts || [])
            .map((a) => (a.enabled === false ? '!' : '') + (a.roomId || a.key) + (knownR.has(String(a.roomId || a.key)) ? '' : ' |' + (a.label || '')))
            .join('\n')
        );
        i.onchange = () => saveSource('bilibiliLive', { accounts: parseOverrides(i.value, (id, label) => ({ key: id, roomId: Number(id), label: label || 'B站直播 ' + id })) });
        return i;
      })()),
      field('轮询间隔（秒）', (() => {
        const i = input('number', Math.round(bl.intervalMs / 1000), { min: 15 });
        i.onchange = () => saveSource('bilibiliLive', { intervalMs: Math.max(15000, Number(i.value) * 1000) });
        return i;
      })(), '开播延迟主要取决于这个间隔'),
    ]),
    acc('⑦ YouTube', false, [
      yOn.row,
      field('默认频道 handle（名单未填时兜底）', (() => {
        const i = input('text', y.handle);
        i.onchange = () => saveSource('youtube', { handle: i.value });
        return i;
      })()),
      field('Channel ID（留空自动解析）', (() => {
        const i = input('text', y.channelId);
        i.onchange = () => saveSource('youtube', { channelId: i.value.trim() });
        return i;
      })(), `当前：${y.channelId || '未设置'}`),
      field('轮询间隔（秒）', (() => {
        const i = input('number', Math.round(y.intervalMs / 1000), { min: 30 });
        i.onchange = () => saveSource('youtube', { intervalMs: Math.max(30000, Number(i.value) * 1000) });
        return i;
      })()),
      (() => {
        const ts = (store.settings.talents || []).filter((t) => t.enabled !== false);
        const rows = ts.map((t) => {
          const id = t.youtubeChannelId || '';
          const hd = t.youtubeHandle || '';
          if (!id && !hd) return '';
          return `<li>${esc(t.name)}：<b>${esc(hd || id)}</b>${id && hd ? ` <span class="hint">(${esc(id)})</span>` : ''}</li>`;
        }).filter(Boolean);
        const box = el('div', 'tgline');
        box.innerHTML = rows.length
          ? `<div class="intline">已按人员监视 ${rows.length} 个 YouTube 频道（每人各自解析自己的订阅源与帖子页）</div><ul class="hint" style="margin:4px 0 0 18px;padding:0">${rows.join('')}</ul>`
          : `<div class="covno">没有人的 YouTube 频道被监视</div> <span class="hint">去「监控名单」里给某个人填 YouTube handle（如 @Ya-chan）或频道 ID（UC…）；上面的「频道 handle」只在名单里没填时作为兜底。</span>`;
        return box;
      })(),
      sw('同时提醒新视频（非直播）', y.notifyUploads).row,
      (() => {
        const t = sw('抓取社区帖子（Posts 标签页）', y.includePosts !== false);
        t.i.onchange = () => saveSource('youtube', { includePosts: t.i.checked });
        return t.row;
      })(),
      field(
        '帖子翻页深度（天）',
        (() => {
          const i = input('number', y.postsWindowDays || 7, { min: 1, max: 90 });
          i.onchange = () => saveSource('youtube', { postsWindowDays: Math.max(1, Math.min(90, Number(i.value) || 7)) });
          return i;
        })(),
        '帖子只有「3 天前」这种相对时间：某页出现早于此天数的帖子就停止翻页'
      ),
    ]),
    acc('Twitch 直播', false, [
      twitchOn.row,
      field('轮询间隔（秒）', (() => {
        const i = input('number', Math.round(twitch.intervalMs / 1000), { min: 30 });
        i.onchange = () => saveSource('twitch', { intervalMs: Math.max(30000, Number(i.value) * 1000) });
        return i;
      })()),
      el('div', 'hint', '在监控名单填写 Twitch 用户名。仅桌面内置浏览器可用；网页结构变化或访问受阻时显示错误，不会误判为下播。隐藏窗口静音并尽量阻止播放。'),
      (() => {
        const b = el('button', 'btn', '打开内置浏览器登录 Twitch');
        b.onclick = async () => { await api.loginBrowser('twitch'); await refreshAll(true); };
        return b;
      })(),
    ]),
    acc('⑧ QQ 消息 / 频道接入', false, [
      qOn.row,
      (() => {
        const note = el('div', 'hint');
        const mode = ((store.settings && store.settings.qq) || {}).mode || 'clipboard';
        note.innerHTML = mode === 'session' || mode === 'bot' || mode === 'gateway'
          ? '当前接入方式需要填写 QQ 频道 / 机器人凭据；留空就不会产生 QQ 条目。'
          : `「${mode === 'bridge' ? '本地推送桥' : '剪贴板捕获'}」<b>不需要填 QQ 号或频道 ID</b>：它记录的是你复制过的 QQ 消息（或脚本推给本机端口的消息），所以频道 ID 留空时也可能出现 QQ 条目。不想收就关掉上面的开关，或改用「官方机器人网关」。`;
        return note;
      })(),
      (() => {
        const sel = select(q.mode, [
          ['clipboard', '剪贴板捕获（推荐）'],
          ['bridge', '本地推送桥'],
          ['session', 'QQ 网页会话'],
          ['gateway', '官方机器人网关'],
          ['bot', '官方 REST 轮询'],
        ]);
        sel.onchange = () => saveSource('qq', { mode: sel.value });
        const hints = {
          clipboard: '在 QQ 里选中消息按 Ctrl+C，这里 1 秒内就会入库并弹提醒。不调用任何 QQ 接口。',
          bridge: 'POST http://127.0.0.1:' + (q.bridgePort || 8789) + '/qq —— 供自己的脚本 / Tasker / UIA 辅助程序投递。',
          session: '扫码登录 pd.qq.com 后抓取「腾讯频道」页面内容（只对频道有效）。',
          gateway: '需要开放平台 AppID / AppSecret，且机器人已加入目标频道。',
          bot: '需要 AppID / AppSecret，并且应用已开通消息读取接口。',
        };
        const hintEl = el('div', 'hint modedesc', hints[q.mode] || hints.clipboard);
        sel.addEventListener('change', () => {
          hintEl.textContent = hints[sel.value] || '';
        });
        const wrap = el('div', 'field');
        wrap.appendChild(el('label', null, '接入方式（都不需要 QQ 官方 API 也能收到消息）'));
        wrap.append(sel, hintEl);
        return wrap;
      })(),
      qPort,
      /* ---- clipboard capture ---- */
      (() => {
        const box = el('div');
        const on = sw('剪贴板捕获：复制即收取', q.mode === 'clipboard', '只读取复制到的文本；不联网、不调用 QQ 接口');
        on.i.checked = q.mode === 'clipboard';
        on.i.onchange = () => saveSource('qq', { mode: on.i.checked ? 'clipboard' : 'bridge' });
        box.append(on.row);
        const grid = el('div', 'row2');
        const kw = field('必须包含这些词（留空=名单里的名字与群名）', (() => {
          const i = input('textarea', (q.clipKeywords || []).join(', '));
          i.onchange = () => saveSource('qq', { clipKeywords: i.value.split(/[,，\n]+/).map((x) => x.trim()).filter(Boolean) });
          return i;
        })());
        const ig = field('永远忽略包含这些词的内容', (() => {
          const i = input('textarea', (q.clipIgnore || []).join(', '));
          i.onchange = () => saveSource('qq', { clipIgnore: i.value.split(/[,，\n]+/).map((x) => x.trim()).filter(Boolean) });
          return i;
        })());
        grid.append(kw, ig);
        box.append(grid);
        const row = el('div', 'row2');
        const poll = field('轮询间隔（毫秒）', (() => {
          const i = input('number', q.clipPollMs || 1200, { min: 400, max: 10000 });
          i.onchange = () => saveSource('qq', { clipPollMs: Number(i.value) || 1200 });
          return i;
        })());
        const len = field('最短字数', (() => {
          const i = input('number', q.clipMinLen || 4, { min: 2, max: 50 });
          i.onchange = () => saveSource('qq', { clipMinLen: Number(i.value) || 4 });
          return i;
        })());
        row.append(poll, len);
        box.append(row);
        const sample = input('textarea', '卡诺娅Kanoa 已经开播啦，速来', { placeholder: '粘一条 QQ 里复制到的消息，试试会不会被收录' });
        sample.style.minHeight = '54px';
        const tbtn = el('button', 'btn tiny', '测试这条会不会入库');
        const tout = el('div', 'hint');
        tbtn.onclick = async () => {
          const r = api.qqClipTest ? await api.qqClipTest(sample.value) : { accept: false, reason: 'preview' };
          const stt = await api.state();
          tout.innerHTML = r.accept
            ? `<span style="color:var(--glass)">✔ 会入库 → ${esc(r.account)}（${esc(r.item.kind)}）</span>`
            : `<span style="color:var(--amber)">✗ 不入库：${esc(r.reason || '')}</span>`;
          store.items = stt.items;
          renderFeed();
          renderSources();
        };
        box.append(el('div', 'field', '手动测试（不会真的读取你的剪贴板）：'), sample, tbtn, tout);
        const stat = el('div', 'hint');
        if (api.qqClipStatus) api.qqClipStatus().then((x) => { stat.textContent = x.running ? `捕获运行中 · 每 ${x.pollMs}ms · 当前剪贴板：${x.sample.slice(0, 40) || '(空)'}` : '未运行（把上面接入方式选成“剪贴板捕获”）'; });
        box.append(stat);
        /* unmatched-but-chat-looking clipboard lines land here so nothing is silently lost */
        const candBox = el('div', 'cands');
        const renderCands = async () => {
          const list = api.clipCandidates ? await api.clipCandidates() : [];
          candBox.innerHTML = '';
          if (!list.length) {
            candBox.append(el('div', 'hint', '待归属列表为空（复制到的消息若能匹配上面的关键词就直接入库；匹配不到但看起来像群消息的会先进这里）'));
            return;
          }
          candBox.append(el('label', null, `待归属（${list.length}）— 选一个人员即可把该群名加入名单`));
          const names = store.settings.talents.filter((x) => x.enabled !== false);
          const slice = list.slice(0, 6);
          slice.forEach((c, i) => {
            const idx = i;
            const row = el('div', 'candrow');
            const sel = select(names[0] ? names[0].key : '', names.map((x) => [x.key, x.name]));
            const txt = el('span', 'ctxt', `${esc(c.guess || '(无群名)')} — ${esc(String(c.text).replace(/\n/g, ' ⏎ ').slice(0, 58))}`);
            const b = el('button', 'btn tiny', '归属');
            b.onclick = async () => {
              const r = api.adoptCandidate ? await api.adoptCandidate(idx, sel.value) : { ok: false };
              if (r.ok) {
                setStatus(r.group ? `已把群「${r.group}」加入 ${r.talent}` : '已归属');
                store.settings.talents = (await api.state()).settings.talents;
                renderCands();
                renderSettings();
                renderFeed();
              } else setStatus('归属失败：' + (r.error || ''));
            };
            row.append(txt, sel, b);
            candBox.append(row);
          });
        };
        renderCands();
        const helpers = el('div', 'hint');
        if (api.helperPaths)
          api.helperPaths().then((hp) => {
            if (hp && (hp.uia || hp.toast))
              helpers.innerHTML =
                '想要全自动（不用手动复制）：随程序附带两个 Windows 辅助脚本（已解压到本机，可直接运行），都把消息送到同一个入口：' +
                (hp.platform === 'win32' ? '' : `<br><span style="color:var(--amber)">当前系统不是 Windows，这两个脚本需要在 Windows 上运行（可从 ${esc(hp.dir)} 拷走）</span>`) +
                `<br><code>powershell -ExecutionPolicy Bypass -File "${esc(hp.toast)}" -DryRun</code>` +
                `<br><code>powershell -ExecutionPolicy Bypass -File "${esc(hp.uia)}" -DryRun</code>` +
                '<br>toast 版＝读 Windows 自己的通知库（wpndatabase.db，QQ 弹过的通知都在里面）；UIA 版＝读 QQ 窗口里可见的消息文本。两者都不调用 QQ 接口、不注入进程。先用 -DryRun 看看能不能读到你自己的数据。';
          });
        box.append(helpers, candBox);
        box.append(el('div', 'hint', '提醒：QQ 里选中一条消息按 Ctrl+C，1 秒内这里就会出现卡片并弹通知；给某个人员绑定群名请用 ① 监控名单 里的「QQ 群名」字段。'));
        return box;
      })(),
      (() => {
        const b = el('div', 'card');
        b.style.padding = '10px';
        b.append(code, copier);
        return b;
      })(),
      secret('bridgeToken', '桥接校验 Token（可选）', ''),
      secret('botSecret', '机器人 AppSecret（bot 模式）', ''),
      field('Bot AppID', (() => {
        const i = input('text', q.botAppId);
        i.onchange = () => saveSource('qq', { botAppId: i.value.trim() });
        return i;
      })()),
      field(
        'Intents 位掩码',
        (() => {
          const i = input('text', q.intents || '', { placeholder: '默认 4608（公域频道消息 + 频道消息）' });
          i.onchange = () => saveSource('qq', { intents: Number(i.value) || 0 });
          return i;
        })(),
        '需要哪些事件由开放平台应用权限决定；留空用默认。'
      ),
      (() => {
        const row = sw('使用沙箱环境 (sandbox.api.sgroup.qq.com)', q.sandbox);
        row.i.onchange = () => saveSource('qq', { sandbox: row.i.checked });
        return row.row;
      })(),
      (() => {
        const b = el('button', 'btn', '连接 / 重试官方网关');
        b.onclick = async () => {
          b.disabled = true;
          b.textContent = '连接中…';
          const r = api.qqGateway ? await api.qqGateway() : { state: 'preview' };
          b.disabled = false;
          b.textContent = '连接 / 重试官方网关';
          setStatus(
            r.state === 'ready' || r.state === 'opening'
              ? `QQ 网关：${r.state}`
              : `QQ 网关 ${r.state || '?'}${(r.status && r.status.error) || r.error ? '：' + ((r.status && r.status.error) || r.error) : ''}`
          );
          await refreshAll(true);
        };
        return b;
      })(),
      (() => {
        const b = el('button', 'btn', '登录 QQ 网页版（扫码一次，之后自动）');
        b.onclick = async () => {
          b.disabled = true;
          b.textContent = '等待扫码…';
          await api.loginBrowser('qq');
          b.disabled = false;
          b.textContent = '登录 QQ 网页版（扫码一次，之后自动）';
          await api.check('qq');
          await refreshAll(true);
        };
        return b;
      })(),
      field('网页会话地址（默认 https://pd.qq.com/）', (() => {
        const i = input('text', q.sessionUrl || '');
        i.onchange = () => saveSource('qq', { sessionUrl: i.value.trim() });
        return i;
      })(), '扫码登录后，把左侧目标频道的地址粘进来（形如 https://pd.qq.com/s/xxxx）最稳'),
      el(
        'div',
        'hint',
        '官方网关（gateway）＝机器人被拉进你的频道后，由 QQ 直接把新消息推给我们的应用：无需第三方桥。' +
          '要求：在 QQ 开放平台创建机器人、拿到 AppID/AppSecret、开通「获取公共消息」等消息意图，并把机器人加入目标频道；' +
          '别人（主播）的频道通常无法加入你自己的机器人，那种情况请用 ① 本地推送桥 或让主播端转发。'
      ),
      field('频道 channel id（逗号分隔，bot 模式）', (() => {
        const i = input('text', (q.channelIds || []).join(', '));
        i.onchange = () => saveSource('qq', { channelIds: i.value.split(/[,，\s]+/).filter(Boolean) });
        return i;
      })()),
      (() => {
        const box = el('div', 'hint', '本地推送桥不需要机器人注册或 AppID/AppSecret。Windows UIA 辅助脚本只读取 QQ 窗口可见文本；先 DryRun 验证，再开始转发。');
        if (api.helperPaths) api.helperPaths().then((hp) => {
          if (hp && hp.bridge) box.innerHTML +=
            `<br><code>powershell -NoProfile -ExecutionPolicy Bypass -File "${esc(hp.bridge)}" -DryRun</code>` +
            `<br><code>powershell -NoProfile -ExecutionPolicy Bypass -File "${esc(hp.bridge)}"</code>` +
            `<br><code>powershell -NoProfile -ExecutionPolicy Bypass -File "${esc(hp.bridge)}" -MultiWindow -DryRun</code>` +
            `<br><code>powershell -NoProfile -ExecutionPolicy Bypass -File "${esc(hp.bridge)}" -MultiWindow</code>` +
            '<br>启用 QQ → 接入方式选 bridge → 保存设置。多频道请各自打开独立 QQ 窗口，逐个选择归属人员（0 跳过）；保持窗口可见，Ctrl+C 停止。未打开的后台频道无法用 UIA 读取。';
        });
        return box;
      })(),
      el('div', 'hint', '状态：' + (store.bridge.running ? `监听 127.0.0.1:${store.bridge.port}${store.bridge.stats ? ' · 已收到 ' + store.bridge.stats.received + ' 条' : ''}` : q.enabled ? '未监听（端口占用？）' : '未启用')),
      renderQqHousekeeping(),
    ]),
    acc('⑨ MissEvan / 猫耳FM', false, [
      (() => {
        const m = store.settings.missevan || {};
        const on = sw('启用猫耳FM监视', m.enabled);
        on.i.onchange = () => saveSource('missevan', { enabled: on.i.checked });
        const strat = field('来源', (() => {
          const sel = select(m.strategy || 'auto', [
            ['auto', 'auto（先试公开接口，失败再用浏览器会话）'],
            ['api', 'api（公开接口，无需登录）'],
            ['browser', 'browser（内置浏览器登录页抓取）'],
          ]);
          sel.onchange = () => saveSource('missevan', { strategy: sel.value });
          return sel;
        })());
        const iv = field('轮询间隔（秒）', (() => {
          const i = input('number', Math.round((m.intervalMs || 300000) / 1000), { min: 30 });
          i.onchange = () => saveSource('missevan', { intervalMs: Math.max(30000, Number(i.value) * 1000) });
          return i;
        })());
        const ps = field('每页条数', (() => {
          const i = input('number', m.pageSize || 30, { min: 5, max: 50 });
          i.onchange = () => saveSource('missevan', { pageSize: Math.min(50, Number(i.value) || 30) });
          return i;
        })());
        const login = el('button', 'btn', '登录猫耳FM（内置浏览器，可解锁隐藏列表）');
        login.onclick = async () => {
          login.disabled = true; login.textContent = '等待扫码/登录…';
          await api.loginBrowser('missvan');
          login.disabled = false; login.textContent = '登录猫耳FM（内置浏览器，可解锁隐藏列表）';
          await api.check('missevan'); await refreshAll(true);
        };
        const box = el('div');
        box.append(on.row, strat, iv, ps, login);
        (() => {
          const t = (store.settings.talents || []).filter((x) => x.missEvanRoom || x.missEvanId);
          const st = store.statuses && store.statuses.missevan;
          const line = el('div', 'hint');
          const rooms = t.map((x) => `${x.name || x.key}：${x.missEvanRoom ? '直播间 ' + x.missEvanRoom : '未填直播间 id'}`).join('　·　') || '监控名单里还没有猫耳条目';
          line.innerHTML =
            `猫耳直播间：${esc(rooms)}<br>` +
            (st && st.live
              ? `<span class="pill">🔴 直播中</span> ${esc(String(st.detail || '').slice(0, 40))}`
              : st && st.ts
              ? `最近一次检查 ${esc(fmtCN(st.ts, true))} · ${esc(String(st.detail || '').slice(0, 46))}`
              : '尚未检查（点「检查更新」或等待轮询）');
          box.append(line);
        })();
        box.append(el('div','hint','猫耳FM 的公开接口 (/person/getusersound、/dramaapi/getuserdramas、/person/getuseralbum) 对匿名请求常返回空列表——这不是配置错误，登录后即可抓到。人物页地址形如 https://www.missevan.com/37680929/，把数字填进监控名单的「猫耳FM 主页 id」即可。'));
        return box;
      })(),
    ]),
    renderForwardGroup(),
    acc('⑪ 数据', false, [
      (() => { const b = el('button', 'btn', '导出全部数据为 JSON'); b.onclick = async () => setStatus('已导出：' + (await api.exportJson())); return b; })(),
      (() => { const b = el('button', 'btn', '清空信息流'); b.onclick = async () => { await api.clearFeed('all'); refresh(); }; return b; })(),
      el('div', 'hint', '数据目录：' + (store.app.dataDir || '—')),
    ]),
    renderIntegrityGroup(),
    renderTelegramGroup(),
    renderNetworkGroup(),
    renderLocalSyncGroup(),
    ...[renderBackgroundMonitoringGroup()].filter(Boolean)
  );
}
async function saveGeneral(patch) {
  await api.setSettings({ general: patch });
  store.settings.general = { ...store.settings.general, ...patch, quietHours: { ...store.settings.general.quietHours, ...(patch.quietHours || {}) } };
  setStatus('通知设置已保存');
  renderBar();
}
async function saveSource(key, patch) {
  await api.setSettings({ [key]: patch });
  store.settings[key] = { ...store.settings[key], ...patch };
  setStatus(`${SOURCE_META[key]?.label || key} 设置已保存`);
  renderSources();
}


/* --------------------------- phone forwarding ---------------------------- */
function renderForwardGroup() {
  const fw = store.settings.forward || {};
  const on = sw('把新提醒同步推送到手机', fw.enabled, '桌面端继续负责轮询，手机只收通知（ntfy / Telegram / Pushover / 自定义 webhook）');
  on.i.onchange = () => saveForward({ enabled: on.i.checked });
  const prov = field(
    '提供方',
    (() => {
      const sel = select(fw.provider || 'ntfy', [
        ['ntfy', 'ntfy（推荐：Android app 订阅 topic，免注册）'],
        ['telegram', 'Telegram Bot'],
        ['pushover', 'Pushover'],
        ['webhook', '自定义 Webhook / Home Assistant'],
      ]);
      sel.onchange = () => saveForward({ provider: sel.value });
      return sel;
    })()
  );
  const serverF = field(
    'ntfy 服务器',
    (() => {
      const i = input('text', fw.server || 'https://ntfy.sh');
      i.onchange = () => saveForward({ server: i.value.trim() });
      return i;
    })(),
    '自建 ntfy 可改成自己的地址'
  );
  const topicF = field(
    'ntfy topic（私密一些）',
    (() => {
      const i = input('text', fw.topic);
      i.onchange = () => saveForward({ topic: i.value.trim() });
      return i;
    })(),
    '手机上订阅同名 topic 即可收到，例如 ntfy 应用内添加 ' + (fw.topic || 'your-secret-topic')
  );
  const fField = (key, label, ph, hint) =>
    field(
      label,
      (() => {
        const i = input('text', fw[key] || '', { placeholder: ph || '' });
        i.onchange = () => saveForward({ [key]: i.value.trim() });
        return i;
      })(),
      hint || ''
    );
  const fCheck = (key, label, dflt, hint) =>
    field(
      label,
      (() => {
        const i = el('input');
        i.type = 'checkbox';
        i.checked = fw[key] === undefined ? !!dflt : fw[key] !== false;
        i.onchange = () => saveForward({ [key]: i.checked });
        return i;
      })(),
      hint
    );
  const tg = [
    fField('telegramToken', 'Bot Token', '123456:ABC-DEF…'),
    fField('telegramChat', 'Chat ID', '@channel 或 -100…'),
    fCheck('telegramPhoto', 'Telegram 图片卡片 + 链接', true, '机器人提醒和 Telegram 转发均适用。'),
    fCheck('telegramLink', 'Telegram 链接文字消息', false, '可与图片卡片同时开启；同时开启时发送两条消息，第二条静音。'),
    fCheck('telegramPreview', '链接文字消息显示预览', true, '预览由 Telegram 生成，并非所有链接都有预览。请至少开启图片或链接消息。'),
  ];
  const po = [fField('pushoverApp', 'App Token'), fField('pushoverUser', 'User Key')];
  const wh = [
    fField('webhookUrl', 'Webhook URL', 'https://…/hook'),
    fField('webhookToken', 'Webhook Token（写入 x-hook-token）'),
  ];
  const rate = field(
    '普通动态限速（条 / 分钟）',
    (() => {
      const i = input('number', fw.maxPerMinute || 8, { min: 1, max: 60 });
      i.onchange = () => saveForward({ maxPerMinute: Number(i.value) || 8 });
      return i;
    })(),
    '开播与关键词命中不受此限制，始终推送'
  );
  const kinds = el('div');
  [['sendLive', '开播 / 下播'], ['sendVideos', '新视频'], ['sendPosts', '图文动态']].forEach(([k, label]) => {
    const row = sw(label, fw[k] !== false);
    row.i.onchange = () => saveForward({ [k]: row.i.checked });
    kinds.append(row.row);
  });
  const test = el('button', 'btn', '发送一条测试推送到手机');
  test.onclick = async () => {
    test.disabled = true;
    test.textContent = '发送中…';
    const r = api.testForward ? await api.testForward() : { ok: false, error: 'preview mode' };
    test.disabled = false;
    test.textContent = '发送一条测试推送到手机';
    setStatus(r.ok ? '✔ 手机已收到测试推送 (' + (r.status || 200) + ')' : '✗ ' + (r.error || r.skipped || '失败'));
    if (r.ok) toast({ source: 'test', kind: 'post', accountLabel: '手机推送', text: '测试推送已发送', url: '' }, false);
  };
  /* ---- LAN phone view ---- */
  const mo = store.settings.mobile || {};
  const moOn = sw('同一 Wi-Fi 下用手机浏览器查看时间线', mo.enabled, '只读页面 + 可接收推送，不需要公网服务器；建议同时填写 token');
  moOn.i.onchange = async () => {
    await api.setSettings({ mobile: { enabled: moOn.i.checked } });
    store.settings.mobile = { ...mo, enabled: moOn.i.checked };
    renderSettings();
  };
  const moPort = field('端口', (() => {
    const i = input('number', mo.port || 8790, { min: 1024, max: 65535 });
    i.onchange = async () => { await api.setSettings({ mobile: { port: Number(i.value) } }); store.settings.mobile = { ...store.settings.mobile, port: Number(i.value) }; renderSettings(); };
    return i;
  })());
  const moToken = field('访问 token（留空 = 仅本机可访问）', (() => {
    const i = input('text', mo.token || '', { placeholder: '随便一串难以猜到的字符' });
    i.onchange = async () => { await api.setSettings({ mobile: { token: i.value.trim() } }); store.settings.mobile = { ...store.settings.mobile, token: i.value }; renderSettings(); };
    return i;
  })());
  const moState = el('div', 'hint');
  const st = el('div', 'hint');
  const showStat = async () => {
    const s = api.forwardStats ? await api.forwardStats() : null;
    st.textContent = s
      ? s.enabled
        ? `已启用 ${s.provider || fw.provider} · 成功 ${s.sent || 0} 次 · 失败 ${s.failed || 0} 次` + (s.lastAt ? ` · 最近 ${new Date(s.lastAt).toLocaleTimeString()}` : '') + (s.lastError ? ` · ${s.lastError}` : '')
        : '未启用：勾选后生效'
      : '预览模式无法查询状态';
  };
  showStat();
  api.mobileStatus &&
    api.mobileStatus().then((m) => {
      moState.textContent = m && m.running
        ? `手机页面：${m.url}${m.needsToken ? '?token=…（用你在上面填的 token）' : '（仅本机）'} · 已访问 ${m.stats ? m.stats.requests : 0} 次` + (m.error ? ` · ${m.error}` : '')
        : mo.enabled
        ? '手机页面未能启动（端口占用？）'
        : '';
    });
  // open the panel exactly when something is already configured (else stay compact)
  return acc('⑨ 手机 / 远程推送', !!fw.enabled || !!mo.enabled, [
    on.row,
    prov,
    serverF,
    topicF,
    ...tg,
    ...po,
    ...wh,
    rate,
    kinds,
    test,
    st,
    el('div', 'hint', '— 或直接把只读页面开在手机上（同一 Wi-Fi）—'),
    moOn.row,
    moPort,
    moToken,
    moState,
    el(
      'div',
      'hint',
      'Android 建议：安装 ntfy（Play Store / F-Droid）→ 订阅与上面相同的 topic → 保存设置并点“发送测试”。开播提醒会以最高优先级推送；凭据仅保存在本机。'
    ),
  ]);
}
async function saveForward(patch) {
  await api.setSettings({ forward: patch });
  store.settings.forward = { ...store.settings.forward, ...patch };
  setStatus('推送设置已保存');
  renderSettings();
}

/* --------------------------------- boot ---------------------------------- */
/** sticky jump bar so long panes are reachable without hunting for a scrollbar */
function renderViewNav() {
  const nav = $('viewNav');
  if (!nav) return;
  nav.innerHTML = '';
  if (store.tab !== 'settings') {
    nav.hidden = true;
    return;
  }
  nav.hidden = false;
  const groups = [...document.querySelectorAll('#settings .acc')];
  groups.forEach((a, i) => {
    const sum = a.querySelector('summary');
    const text = sum ? sum.textContent.replace('▾', '').trim() : String(i + 1);
    const b = el('button', 'navchip', esc(text.slice(0, 14)));
    b.title = text;
    b.onclick = () => {
      a.open = true;
      const scroller = document.querySelector('.content');
      if (scroller) {
        const inset = parseFloat(getComputedStyle(scroller).paddingTop) || 0;
        const top = scroller.scrollTop + a.getBoundingClientRect().top
          - scroller.getBoundingClientRect().top - scroller.clientTop - inset - nav.getBoundingClientRect().height - 8;
        scroller.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
      }
      groups.forEach((g) => g.classList.toggle('navactive', g === a));
    };
    nav.append(b);
  });
  const toggle = el('button', 'navchip wide', '全部折叠');
  toggle.onclick = () => {
    const anyOpen = groups.some((g) => g.open);
    groups.forEach((g) => (g.open = !anyOpen));
    toggle.textContent = anyOpen ? '全部展开' : '全部折叠';
  };
  nav.append(toggle);
  const top = el('button', 'navchip wide', '回到顶部');
  top.onclick = () => {
    const sc = document.querySelector('.content');
    if (sc) sc.scrollTop = 0;
  };
  nav.append(top);
}

function showTab(name) {
  store.tab = name;
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
  if (name === 'settings') {
    store.seenPhone = true;
    renderSettings();
    renderViewNav();
  } else {
    renderViewNav();
  }
  if (name === 'diag') renderDiag();
}
async function refreshAll(partial) {
  const st = await api.state();
  store.items = st.items || [];
  store.statuses = st.statuses || [];
  store.live = st.live || [];
  store.settings = st.settings;
  store.app = st.app || {};
  store.bridge = st.bridge || {};
  store.paused = !!st.paused;
  store.keywords = (st.settings?.general?.keywordAlerts || []).slice();
  if (st.history) store.history = st.history;
  applyAppearance();
  if (!partial) { renderChips(); renderSettings(); }
  $('dataDir').textContent = (store.app.dataDir || '—').split('/').slice(-2).join('/');
  $('statusRight').textContent = `v${store.app.version || '?'} · Electron ${store.app.electron || '-'}`;
  for (const [name, fn] of [['sources', renderSources], ['feed', renderFeed], ['live', renderLive], ['diag', renderDiag], ['bar', renderBar], ['resync', syncResyncControls]]) {
    try {
      fn();
    } catch (e) {
      window.__ywError = `${name}: ${e.message} @ ${((e.stack || '').split('\n')[1] || '').trim()}`;
    }
  }
}

function bind() {
  document.querySelectorAll('.tab').forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
  buildResyncControls();
  $('btnSettings').onclick = () => showTab('settings');
  $('btnCheck').onclick = async () => { setStatus('正在检查全部来源…'); await api.check('all'); await refreshAll(true); setStatus('检查完成'); };
  $('btnPause').onclick = async () => {
    store.paused = !store.paused;
    if (api.pause) await api.pause(store.paused);
    else await api.setSettings({ general: { notifications: !store.paused } });
    renderBar();
    setStatus(store.paused ? '已暂停桌面弹窗（信息流继续记录）' : '已恢复桌面通知');
  };
  $('btnTheme').onclick = () => setAppearance({ theme: resolveTheme(store.settings.general.theme, matchMedia && matchMedia('(prefers-color-scheme: dark)').matches) === 'dark' ? 'light' : 'dark' });
  $('btnFontUp').onclick = () => setAppearance({ fontScale: Math.min(170, (store.settings.general.fontScale || 115) + 5) });
  $('btnFontDown').onclick = () => setAppearance({ fontScale: Math.max(90, (store.settings.general.fontScale || 115) - 5) });
  // keyboard fallback: if a wheel/trackpad gesture is missed, the pane can still
  // be scrolled with arrows / PageUp / PageDown / Space once focused
  document.addEventListener('keydown', (e) => {
    const sc = document.querySelector('.content');
    if (!sc) return;
    const k = e.key;
    if (['PageDown', 'PageUp', 'ArrowDown', 'ArrowUp', ' ', 'Home', 'End'].includes(k) && (sc.scrollTop > 0 || document.activeElement === sc || !!document.querySelector('#settings:focus-visible, #feed:focus-visible'))) {
      const step = k === 'ArrowDown' || k === 'ArrowUp' ? 60 : Math.round(sc.clientHeight * 0.85);
      const dir = k === 'ArrowUp' || k === 'PageUp' ? -1 : k === 'Home' ? -99999 : k === 'End' ? 99999 : 1;
      sc.scrollTop += step * dir;
      if (k === ' ') e.preventDefault();
    }
  });
  $('btnReadAll').onclick = async () => { store.items.forEach((i) => (i.read = true)); await api.markRead([]); renderSources(); renderFeed(); renderBar(); };
  let deb;
  $('talentPick')?.addEventListener('change', (e) => {
    store.talent = e.target.value;
    renderFeed();
  });
  $('search').addEventListener('input', (e) => {
    clearTimeout(deb);
    deb = setTimeout(() => { store.query = e.target.value; renderFeed(); }, 180);
  });
  if (api.on) {
    api.on('settings:changed', () => refreshAll(false));
    api.on('feed', (data) => {
      if (!data || !data.item) return;
      store.items.unshift({ ...data.item, read: false });
      if (data.notify) { if (store.settings?.general?.sound) beep(data.urgent ? 'live' : 'ping'); toast(data.item, data.urgent); }
      renderFeed(); renderSources(); renderBar();
    });
    api.on('status', () => refreshAll(true));
    // keep the Telegram strip warm while its group is expanded (throttled inside fetch)
    api.on('status', () => {
      if (TGUI.open && Date.now() - TGUI.fetchedAt > 4000) fetchTgStatus();
    });
    // page-by-page resync progress: {phase:'start'|'page'|'done'}
    api.on('engine:resync', onResyncEvent);
    api.on('engine:cleanup', (result) => {
      if (result.ok === false) setStatus('自动清理失败：' + result.error);
      else if (result.removed) setStatus(`跨日自动清理：删除 ${result.removed} 条，保留最近 ${result.days} 个自然日及收藏、时间未知的记录`);
    });
    setInterval(() => { renderBar(); }, 5000);
    setInterval(() => { renderFeed(); }, 60000);
  }
}

window.addEventListener('error', (e) => {
  window.__ywError = `${e.message} @ ${(e.filename || '').split('/').pop()}:${e.lineno}`;
});
window.__ywProbe = () => ({
  hasApi: !!api,
  items: store.items.length,
  cards: document.querySelectorAll('#feed .item').length,
  tab: store.tab,
  source: store.source,
  kind: store.kind,
  talent: store.talent,
  visible: visibleItems().length,
  boxes: document.querySelectorAll('#feed').length,
  boxKids: document.querySelectorAll('#feed').length ? document.getElementById('feed').children.length : -1,
  boxClass: document.getElementById('feed') ? document.getElementById('feed').className : '-',
  emptyHidden: $('feedEmpty').hidden,
  err: window.__ywError || null,
  resyncBar: !!document.getElementById('resyncBar'),
  resyncSrcBtns: document.querySelectorAll('[data-rsrc]').length,
  resyncPanel: !!document.getElementById('resyncPanel'),
  integrityAcc: [...document.querySelectorAll('#settings .acc summary')].some((x) => x.textContent.includes('数据完整性')),
  integrityFiles: document.querySelectorAll('#settings .intline').length,
  feedErr: window.__ywFeedError || null,
  renderErr: (() => { try { renderFeed(); return null; } catch (e) { return e.message + ' | ' + (e.stack || '').split('\n')[1]; } })(),
  cardsAfterRender: document.querySelectorAll('#feed .item').length,
});

(async function boot() {
  if (!api) {
    document.body.innerHTML = '<p style="padding:40px">无法连接到主进程（preload 未加载）。</p>';
    return;
  }
  bind();
  await restoreBackgroundMonitoring();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') restoreBackgroundMonitoring();
  });
  try {
    await refreshAll();
  } catch (e) {
    window.__ywError = `boot: ${e.message} @ ${((e.stack || '').split('\n')[1] || '').trim()}`;
    setStatus('界面初始化失败：' + e.message);
  }
  setStatus(backgroundMonitoringError || '监视运行中');
})();
