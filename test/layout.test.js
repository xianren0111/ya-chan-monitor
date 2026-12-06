'use strict';
/**
 * Structural guards for the "cannot scroll to the YouTube options" bug:
 * zooming a vh-sized layout / a scroll container while html,body are
 * overflow:hidden pushed the pane past the window with no scrollable ancestor.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const R = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', f), 'utf8');
const css = R('styles.css');
const appjs = R('app.js');
const html = R('index.html');
const platformHelpers = appjs.slice(appjs.indexOf('function sourceKeys('), appjs.indexOf('const fmtNum ='));

test('LAN sync independent forwarding toggle saves changes and reports failures', async () => {
  const source = appjs.slice(appjs.indexOf('function renderLocalSyncGroup()'), appjs.indexOf('function renderBackgroundMonitoringGroup()'));
  const toggle = { row: {}, i: {} };
  const detail = {};
  const state = { role: 'phone', available: true, enabled: true, connected: true, independentForwarding: false };
  let fail = false;
  const context = {
    api: {
      localSyncStatus: async () => state,
      localSyncSetIndependentForwarding: async (enabled) => {
        if (fail) throw new Error('storage failed');
        state.independentForwarding = enabled;
      },
    },
    el: (_tag, cls) => cls === 'hint' ? detail : { append() {} },
    input: () => ({}), sw: () => toggle,
    acc: () => ({ isConnected: true }),
    setTimeout: () => {}, setStatus: () => {},
  };
  vm.runInNewContext(source + '\nrenderLocalSyncGroup();', context);
  toggle.i.checked = true;
  await toggle.i.onchange();
  assert.equal(state.independentForwarding, true);
  assert.equal(toggle.row.hidden, false);
  assert.match(detail.textContent, /手机也在监控/);
  fail = true;
  toggle.i.checked = false;
  await toggle.i.onchange();
  assert.equal(toggle.i.checked, true);
  assert.match(detail.textContent, /storage failed/);
});

test('Android background monitoring requires notification permission and reports start failures', async () => {
  const source = appjs.slice(appjs.indexOf('const BACKGROUND_MONITORING_KEY'), appjs.indexOf('\n/**\n * lines -> account overrides'));
  let running = false;
  let permission = 'denied';
  let startError = null;
  let starts = 0;
  const toggle = { i: {}, row: {} };
  const detail = {};
  const values = new Map();
  let storageError = false;
  const plugin = {
    status: async () => ({ running }),
    start: async () => {
      starts++;
      if (startError) throw new Error(startError);
      running = true;
    },
    stop: async () => { running = false; },
  };
  const context = {
    window: {
      localStorage: { getItem: (key) => values.get(key), setItem: (key, value) => {
        if (storageError) throw new Error('storage unavailable');
        values.set(key, value);
      } },
      Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: { BackgroundMonitoring: plugin } },
    },
    api: { notifPermission: async () => permission },
    sw: () => toggle,
    el: () => detail,
    acc: () => ({}),
  };
  vm.runInNewContext(source + '\nrenderBackgroundMonitoringGroup();', context);
  await new Promise((resolve) => setImmediate(resolve));
  toggle.i.checked = true;
  await toggle.i.onchange();
  assert.equal(starts, 0);
  assert.equal(toggle.i.checked, false);
  assert.match(detail.textContent, /denied/);

  permission = 'granted';
  startError = 'service unavailable';
  toggle.i.checked = true;
  await toggle.i.onchange();
  assert.equal(toggle.i.checked, false);
  assert.match(detail.textContent, /service unavailable/);

  startError = null;
  storageError = true;
  toggle.i.checked = true;
  await toggle.i.onchange();
  assert.equal(toggle.i.checked, false);
  assert.equal(running, false);
  assert.match(detail.textContent, /storage unavailable/);
  storageError = false;
  toggle.i.checked = true;
  await toggle.i.onchange();
  assert.equal(toggle.i.checked, true);
  assert.equal(running, true);
  assert.equal(values.get('yachan:backgroundMonitoringEnabled'), 'true');
  toggle.i.checked = false;
  await toggle.i.onchange();
  assert.equal(running, false);
  assert.equal(toggle.i.checked, false);
  assert.equal(values.get('yachan:backgroundMonitoringEnabled'), 'false');
});

test('Android monitoring is restored on launch and when the app returns to the foreground', async () => {
  const source = appjs.slice(appjs.indexOf('const BACKGROUND_MONITORING_KEY'), appjs.indexOf('\n/**\n * lines -> account overrides'));
  const boot = appjs.slice(appjs.indexOf('(async function boot()'));
  let running = false;
  let starts = 0;
  let visibilityHandler;
  const context = {
    window: {
      localStorage: { getItem: () => 'true' },
      Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: { BackgroundMonitoring: {
        status: async () => ({ running }),
        start: async () => { running = true; starts++; },
      } } },
    },
    document: { visibilityState: 'visible', addEventListener: (_event, handler) => { visibilityHandler = handler; } },
    api: {}, bind: () => {}, refreshAll: async () => {}, setStatus: () => {}, console,
  };
  vm.runInNewContext(source + '\n' + boot, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts, 1);
  running = false;
  context.document.visibilityState = 'hidden';
  visibilityHandler();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts, 1);
  context.document.visibilityState = 'visible';
  visibilityHandler();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts, 2);
});

test('Android background monitoring restores the saved preference and reports restart errors', async () => {
  const source = appjs.slice(appjs.indexOf('const BACKGROUND_MONITORING_KEY'), appjs.indexOf('\n/**\n * lines -> account overrides'));
  let running = false;
  let error = '';
  let starts = 0;
  const values = new Map([['yachan:backgroundMonitoringEnabled', 'true']]);
  const toggle = { i: {}, row: {} };
  const detail = {};
  const messages = [];
  const plugin = {
    status: async () => ({ running }),
    start: async () => { starts++; if (error) throw new Error(error); running = true; },
    stop: async () => { running = false; },
  };
  const context = {
    window: {
      localStorage: { getItem: (key) => values.get(key), setItem: (key, value) => values.set(key, value) },
      Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: { BackgroundMonitoring: plugin } },
    },
    api: { notifPermission: async () => 'granted' }, sw: () => toggle, el: () => detail, acc: () => ({}),
    setStatus: (message) => messages.push(message), console: { error: () => {} },
  };
  vm.runInNewContext(source + '\nthis.restore = restoreBackgroundMonitoring; this.render = renderBackgroundMonitoringGroup;', context);
  await Promise.all([context.restore(), context.restore()]);
  assert.equal(starts, 1);
  assert.equal(running, true);
  running = false;
  error = 'service unavailable';
  await context.restore();
  assert.match(messages.at(-1), /service unavailable/);
  assert.equal(values.get('yachan:backgroundMonitoringEnabled'), 'true');
  context.render();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(toggle.i.checked, true);
  assert.match(detail.textContent, /service unavailable/);
  toggle.i.checked = false;
  await toggle.i.onchange();
  assert.equal(values.get('yachan:backgroundMonitoringEnabled'), 'false');
  error = '';
  await context.restore();
  assert.equal(starts, 2);
});

test('Telegram link message checkbox reflects and saves both states', () => {
  const start = appjs.indexOf('  const fCheck = (key, label, dflt, hint) =>', appjs.indexOf('function renderForwardGroup()'));
  const end = appjs.indexOf('\n  const tg = [', start);
  const changes = [];
  const input = {};
  const context = {
    fw: { telegramLink: false }, el: () => input, field: (_label, node) => node,
    saveForward: (patch) => changes.push(patch.telegramLink),
  };
  vm.runInNewContext(`${appjs.slice(start, end)}\nfCheck('telegramLink', '链接', false, '');`, context);
  assert.equal(input.checked, false);
  input.checked = true;
  input.onchange();
  input.checked = false;
  input.onchange();
  assert.deepEqual(changes, [true, false]);
});

test('watch-list summaries refresh names, platform coverage, disabled state and searchable IDs after edits', () => {
  const name = {}, platforms = {}, classes = {};
  const row = {
    dataset: {}, querySelector: (selector) => selector === '.talent-name' ? name : platforms,
    classList: { toggle: (key, value) => { classes[key] = value; } },
  };
  const context = vm.createContext({ row, person: { key: 'kanoa', name: 'Kanoa', biliRoom: 22529843, enabled: true } });
  vm.runInContext(appjs.slice(appjs.indexOf('function refreshTalentRow('), appjs.indexOf('function tInput(')) + '\nrefreshTalentRow(row, person);', context);
  assert.equal(name.textContent, 'Kanoa');
  assert.equal(platforms.textContent, 'Bilibili');
  assert.ok(row.dataset.searchText.includes('22529843'));
  context.person = { key: 'kanoa', name: 'Edited', enabled: false, xHandles: ['SomeHandle'], qqGroups: ['GroupName'] };
  vm.runInContext('refreshTalentRow(row, person);', context);
  assert.equal(name.textContent, 'Edited');
  assert.ok(platforms.textContent.includes('已停用'));
  assert.equal(classes.off, true);
  assert.ok(row.dataset.searchText.includes('somehandle'));
  assert.ok(row.dataset.searchText.includes('groupname'));
});

test('removing a person displays failures and uses saved settings only on success', async () => {
  const start = appjs.indexOf('    const del = el(', appjs.indexOf('function renderTalentsGroup()'));
  const end = appjs.indexOf('    const acts = ', start);
  const button = {};
  const messages = [];
  let response = { ok: false, error: 'cannot save' };
  const oldSettings = { talents: [{ key: 'one' }, { key: 'two' }] };
  const newSettings = { talents: [{ key: 'two' }] };
  const context = {
    el: () => button, t: { key: 'one' }, store: { settings: oldSettings },
    talentEditor: { openKey: 'one' }, api: { removeTalent: async () => response },
    renderSettings: () => {}, renderSources: () => {}, setStatus: (message) => messages.push(message),
  };
  vm.runInNewContext(appjs.slice(start, end), context);
  await button.onclick();
  assert.equal(context.store.settings, oldSettings);
  assert.match(messages.pop(), /cannot save/);
  assert.equal(button.disabled, false);
  response = { ok: true, settings: newSettings };
  await button.onclick();
  assert.equal(context.store.settings, newSettings);
  assert.equal(context.talentEditor.openKey, null);
});

test('feed timestamps retain absolute and unknown times without relative age suffixes', () => {
  const start = appjs.indexOf('<header class="ihead">', appjs.indexOf('rail + `<header'));
  const header = appjs.slice(start, appjs.indexOf('</header>', start) + '</header>'.length);
  for (const unknown of [false, true]) {
    const html = vm.runInNewContext('`' + header + '`', {
      it: { ts: 1, kind: 'post', extra: { timeUnknown: unknown } },
      meta: { cls: 'bili', icon: '', label: 'Bilibili' }, esc: String,
      kindLabel: () => 'Post', whoHtml: () => 'Kanoa',
      fmtDateTime: () => '2026-11-29 16:59', fmtShort: () => '2026-11-29 16:59',
      rel: () => { throw new Error('relative age must not be rendered'); },
    });
    assert.ok(html.includes(unknown ? '时间未知' : '2026-11-29 16:59'));
    assert.doesNotMatch(html, /<i>/);
  }
});

test('live board separates identity, state and timestamps without hiding long text or duplicating names', () => {
  const cards = [];
  const links = [];
  const label = '卡诺娅Kanoa · 直播 22529843';
  const context = vm.createContext({
    store: {
      settings: { talents: [{ key: 'kanoa' }, { key: 'other' }] },
      live: [
        { label, talent: 'kanoa', live: true, title: 'LongUnbrokenStreamTitle'.repeat(8), detail: '游戏 · 测试', startedAt: 1, lastSeenLiveAt: 2, url: 'https://live.bilibili.com/22529843' },
        { label: 'Ended', live: false, lastStart: 3, lastEnd: 4 },
        { label: 'Unknown start', live: false, lastEnd: 5 },
      ],
    },
    $: () => ({ innerHTML: '', appendChild: (card) => cards.push(card) }),
    el: () => { const link = {}; return { innerHTML: '', querySelector: () => link }; },
    esc: (text) => String(text), fmtNum: String, fmtCN: (time) => `time-${time}`,
    talentName: () => '卡诺娅Kanoa', api: { openExternal: (url) => links.push(url) },
  });
  vm.runInContext(appjs.slice(appjs.indexOf('function renderLive()'), appjs.indexOf('function renderDiag()')) + '\nrenderLive();', context);
  assert.equal(cards[0].innerHTML.split(label).length - 1, 1);
  assert.match(cards[0].innerHTML, /class="live-name"/);
  assert.match(cards[0].innerHTML, /class="live-status"/);
  assert.doesNotMatch(cards[0].innerHTML, /class="when"/);
  assert.match(cards[0].innerHTML, /<div>开播：time-1<\/div><div>最后确认：time-2<\/div>/);
  assert.match(cards[1].innerHTML, /上次开播：time-3<\/div><div>上次结束：time-4/);
  assert.match(cards[2].innerHTML, /上次开播：时间未知/);
  assert.doesNotMatch(cards[2].innerHTML, /尚未开播/);
  cards[0].querySelector('a').onclick({ preventDefault() {} });
  assert.deepEqual(links, ['https://live.bilibili.com/22529843']);
});

test('diagnostics rows provide labels and wrap within a stacked narrow-screen layout', () => {
  const table = { innerHTML: '', querySelectorAll: () => [] };
  const log = { textContent: '', scrollTop: 0, scrollHeight: 0 };
  const context = {
    $: (id) => id === 'diagTable' ? table : log,
    store: { statuses: [{ source: 'twitter' }], loading: {}, resync: {} },
    platformFor: (source) => source,
    statusOf: () => ({ source: 'twitter', ok: false, detail: 'x'.repeat(160), accounts: [
      { label: 'one', detail: 'x'.repeat(90), hint: 'y'.repeat(60) },
      { label: 'two', detail: 'z'.repeat(90) },
    ] }),
    SOURCE_META: {}, esc: String, dotClass: () => 'err',
    historyOf: () => ({ supported: false }), api: { logTail: async () => [] },
  };
  vm.runInNewContext(appjs.slice(appjs.indexOf('function renderDiag()'), appjs.indexOf('function renderBar()')) + '\nrenderDiag();', context);
  for (const label of ['来源', '状态', '策略 / 说明', '上次', '下次']) {
    assert.ok(table.innerHTML.includes(`data-label="${label}"`));
  }
  assert.match(css, /#diagTable td\s*\{\s*overflow-wrap:\s*anywhere/);
  assert.match(css, /#diagTable \.sub\s*\{\s*display:\s*block/);
  assert.match(css, /#view-diag\s*\{\s*container-type:\s*inline-size/);
  assert.match(css, /@container\s*\(max-width:\s*720px\)\s*\{\s*#diagTable, #diagTable tbody, #diagTable tr, #diagTable td\s*\{\s*display:\s*block;\s*width:\s*100%/);
});

test('Bilibili dynamic and live strategy controls persist browser-only mode independently', async () => {
  const changes = [];
  for (const [variable, source, initial] of [
    ['bd', 'bilibiliDynamic', 'auto'], ['bl', 'bilibiliLive', 'api'],
  ]) {
    const start = appjs.indexOf(`const sel = select(${variable}.strategy`);
    const end = appjs.indexOf('return sel;', start) + 'return sel;'.length;
    const control = vm.runInNewContext(`(() => { ${appjs.slice(start, end)} })()`, {
      [variable]: { strategy: initial },
      select: (value, options) => ({ value, options }),
      saveSource: async (key, patch) => changes.push({ key, patch: JSON.parse(JSON.stringify(patch)) }),
    });
    assert.equal(control.value, initial, 'existing strategy is not silently changed');
    assert.ok(control.options.some(([value]) => value === 'browser'));
    control.value = 'browser';
    await control.onchange();
    assert.deepEqual(changes.at(-1), { key: source, patch: { strategy: 'browser' } });
  }
});

test('automatic cleanup can be disabled freely but enabling requires destructive-action confirmation', async () => {
  const control = { checked: true };
  const calls = [];
  let confirmed = false;
  let prompts = 0;
  const context = vm.createContext({
    cleanupRow: { i: control }, g: { backfillDays: 30 },
    confirm: (message) => { prompts++; assert.ok(message.includes('30')); return confirmed; },
    saveGeneral: async (patch) => calls.push(JSON.parse(JSON.stringify(patch))),
  });
  vm.runInContext(appjs.slice(appjs.indexOf('cleanupRow.i.onchange ='), appjs.indexOf('autoRow.i.onchange =')), context);
  await control.onchange();
  assert.equal(control.checked, false);
  assert.equal(calls.length, 0);
  confirmed = true;
  control.checked = true;
  await control.onchange();
  assert.deepEqual(calls[0], { autoCleanup: true });
  control.checked = false;
  await control.onchange();
  assert.deepEqual(calls[1], { autoCleanup: false });
  assert.equal(prompts, 2, 'disabling never requires confirmation');
});

test('Bilibili platform combines sidebar counts and filtering while preserving subtype status and progress', () => {
  const list = { innerHTML: '', children: [], appendChild(child) { this.children.push(child); } };
  const state = {
    source: 'bilibili', talent: 'all', kind: 'all', query: '',
    settings: { bilibiliDynamic: { enabled: true }, bilibiliLive: { enabled: true } },
    statuses: [
      { source: 'bilibiliDynamic', ok: false, ts: 1, detail: 'Dynamic failed', accounts: [{ key: '1', label: 'Owner', ok: false }] },
      { source: 'bilibiliLive', ok: true, ts: 2, live: true, detail: 'Live now', accounts: [{ key: '10', label: 'Owner', ok: true, live: true }] },
    ],
    items: [
      { id: 'dynamic', source: 'bilibiliDynamic', kind: 'post' },
      { id: 'live', source: 'bilibiliLive', kind: 'live_start', live: true },
      { id: 'read', source: 'bilibiliDynamic', kind: 'video', read: true },
      { id: 'other', source: 'youtube', kind: 'video' },
    ],
    history: { bilibiliDynamic: { supported: true } },
    resync: { running: true, live: {
      bilibiliDynamic: { fetched: 3, added: 2, pages: 1 }, bilibiliLive: { fetched: 1, added: 1, pages: 0 },
    } },
  };
  const context = vm.createContext({
    store: state, esc: String, $: () => list,
    el: () => ({ innerHTML: '' }), showTab() {},
    coverageBadge: () => '', compactDetail: (_source, status) => status.detail || '',
  });
  vm.runInContext(
    appjs.slice(appjs.indexOf('const SOURCE_META ='), appjs.indexOf('const KINDS =')) +
    platformHelpers +
    appjs.slice(appjs.indexOf('function compactDetail('), appjs.indexOf('function statusOf(')) +
    appjs.slice(appjs.indexOf('function statusOf('), appjs.indexOf('function counts(')) +
    appjs.slice(appjs.indexOf('function counts('), appjs.indexOf('function coverageBadge(')) +
    appjs.slice(appjs.indexOf('function renderSources('), appjs.indexOf('function talentOf(')) +
    appjs.slice(appjs.indexOf('function visibleItems('), appjs.indexOf('function renderFeed(')) +
    appjs.slice(appjs.indexOf('function resyncProgress('), appjs.indexOf('function syncResyncControls(')),
    context
  );
  context.renderSources();
  assert.equal(list.children.filter((node) => node.innerHTML.includes('<b>Bilibili')).length, 1);
  const bili = list.children.find((node) => node.innerHTML.includes('<b>Bilibili'));
  assert.ok(bili.innerHTML.includes('class="badge">2</span>'), 'unread dynamic and live rows are counted together');
  assert.equal(context.visibleItems().length, 3);
  state.kind = 'live';
  assert.equal(context.visibleItems()[0].id, 'live');
  const status = context.statusOf('bilibili');
  assert.equal(status.partial, true, 'a failed subtype must remain visible alongside a healthy one');
  assert.equal(status.live, true);
  assert.equal(status.accounts.length, 2);
  assert.ok(status.detail.includes('Dynamic failed') && status.detail.includes('Live now'));
  assert.equal(context.resyncProgress('bilibili').fetched, 4);
  state.statuses[0].accounts[0].live = true;
  assert.equal(context.compactDetail('bilibili', context.statusOf('bilibili')), '🔴 Owner', 'the same person is not listed twice');
  state.history = {};
  assert.equal(context.historyOf('bilibili').supported, true, 'the WebView keeps the known dynamic history capability before coverage arrives');
  state.settings.bilibiliDynamic.enabled = false;
  assert.equal(context.statusOf('bilibili').ok, true, 'a disabled subtype must not mark the platform unhealthy');
  assert.equal(context.historyOf('bilibili').supported, undefined);
});

test('upcoming cards display scheduled time instead of elapsed live duration', () => {
  const context = vm.createContext({ esc: String, fmtCN: (value) => `Scheduled ${value}` });
  vm.runInContext(appjs.slice(appjs.indexOf('function liveTimesHtml('), appjs.indexOf('function highlight(')), context);
  const scheduled = Date.parse('2026-11-29T13:30:00+08:00');
  const item = { kind: 'live_upcoming', live: false, extra: { scheduledStartTs: scheduled, startTs: scheduled - 60000, runningMin: 12 } };
  assert.equal(context.kindLabel(item.kind, item), '直播预告');
  assert.match(context.liveTimesHtml(item), new RegExp(`预定开播 Scheduled ${scheduled}`));
  assert.ok(!/正在|已播/.test(context.liveTimesHtml(item)));
  assert.match(context.liveTimesHtml({ ...item, extra: {} }), /开播时间待定/);
});

test('QQ housekeeping controls validate days, require confirmation and report failures', async () => {
  const nodes = {};
  const calls = [];
  const statuses = [];
  let confirmed = false;
  let fail = false;
  const node = (text) => ({ style: {}, textContent: text || '', append() {} });
  const context = vm.createContext({
    el: (_tag, _cls, text) => node(text),
    input: (_type, value, attrs) => {
      const input = { ...node(), ...attrs, value: String(value) };
      nodes[attrs.id] = input;
      return input;
    },
    field: (_label, input) => input,
    confirm: () => confirmed,
    setStatus: (text) => statuses.push(text),
    refreshAll: async () => {},
    console: { error() {} },
    api: { housekeepQQ: async (options) => {
      calls.push(JSON.parse(JSON.stringify(options)));
      if (fail) throw new Error('fixture cleanup failure');
      return { removed: 2, remaining: 1, keptStarred: 1, keptUnknown: 0 };
    } },
  });
  const buttons = [];
  context.el = (_tag, cls, text) => {
    const n = node(text);
    if (cls === 'btn') buttons.push(n);
    return n;
  };
  vm.runInContext(appjs.slice(appjs.indexOf('function renderQqHousekeeping()'), appjs.indexOf('function renderSettings()')), context);
  context.renderQqHousekeeping();
  nodes.qqHousekeepDays.value = '0';
  await buttons[0].onclick();
  assert.equal(calls.length, 0);
  assert.ok(statuses.at(-1).includes('正整数'));
  nodes.qqHousekeepDays.value = '45';
  await buttons[0].onclick();
  assert.equal(calls.length, 0, 'cancelled confirmation must not delete');
  confirmed = true;
  await buttons[0].onclick();
  assert.deepEqual(calls[0], { mode: 'older', days: 45 });
  nodes.qqHousekeepDays.value = 'invalid';
  await buttons[1].onclick();
  assert.deepEqual(calls[1], { mode: 'all' }, 'clear-all does not depend on the day input');
  fail = true;
  await buttons[1].onclick();
  assert.ok(statuses.at(-1).includes('fixture cleanup failure'));
  assert.equal(buttons[0].disabled, false);
  assert.equal(buttons[1].disabled, false);
});

function resyncControls(sources = { twitter: { icon: 'X', label: 'Twitter' } }) {
  const nodes = { resyncPanel: {} };
  const sourceButtons = [];
  const createNode = () => {
    const node = { dataset: {}, value: '', append() {}, appendChild(child) {
      if (child.dataset.rsrc) sourceButtons.push(child);
    }, setAttribute() {} };
    Object.defineProperty(node, 'id', { set(id) { nodes[id] = node; } });
    return node;
  };
  const state = {
    settings: { general: { backfillDays: 7 } },
    resync: { running: false, live: {} },
  };
  const context = vm.createContext({
    store: state, api: { resync() {} },
    SOURCE_META: sources,
    $: (id) => nodes[id],
    el: createNode,
    input: (type, value, attrs) => Object.assign(createNode(), attrs, { value: String(value) }),
    esc: (value) => value,
    document: {
      querySelector: () => createNode(),
      querySelectorAll: (selector) => selector === '[data-rsrc]' ? sourceButtons : [],
    },
  });
  vm.runInContext(platformHelpers + appjs.slice(appjs.indexOf('const RS_DAYS ='), appjs.indexOf('function resyncDoneText()')), context);
  context.buildResyncControls();
  return { context, nodes, state, sourceButtons };
}

test('Bilibili has one sync entry and aggregates dynamic/live progress as one platform', () => {
  const { context, state, sourceButtons } = resyncControls({
    bilibili: { label: 'Bilibili', icon: 'B', sources: ['bilibiliDynamic', 'bilibiliLive'] },
    bilibiliDynamic: { label: 'Dynamic', icon: 'D' },
    bilibiliLive: { label: 'Live', icon: 'L' },
    youtube: { label: 'YouTube', icon: 'Y' },
  });
  state.settings.bilibiliDynamic = { enabled: true };
  state.settings.bilibiliLive = { enabled: true };
  assert.deepEqual(sourceButtons.map((button) => button.dataset.rsrc), ['bilibili', 'youtube']);
  state.resync.running = true;
  state.resync.live = {
    bilibiliDynamic: { fetched: 3, added: 2, pages: 1 },
    bilibiliLive: { fetched: 1, added: 1, pages: 0 },
  };
  context.syncResyncControls();
  assert.ok(sourceButtons[0].innerHTML.includes('抓取 4 / 翻页 1'));
  assert.equal((context.rsProgressText().match(/Bilibili/g) || []).length, 1);
  state.resync.results = [
    { source: 'bilibiliDynamic', ok: true, fetched: 3, added: 2 },
    { source: 'bilibiliLive', ok: true, fetched: 1, added: 1 },
    { source: 'youtube', ok: true, fetched: 2, added: 2 },
  ];
  vm.runInContext(appjs.slice(appjs.indexOf('function resyncDoneText('), appjs.indexOf('async function startResync(')), context);
  assert.ok(context.resyncDoneText().includes('2 个平台'));
});

test('resync input retains edits and immediately updates the button and requested days', () => {
  const { context, nodes, state, sourceButtons } = resyncControls();
  const input = nodes.resyncDays;
  for (const value of ['3', '30']) {
    input.value = value;
    input.oninput();
    assert.equal(input.value, value, 'typing must not reset the input to the saved setting');
    assert.ok(nodes.btnResyncAll.textContent.includes(` ${value} `));
    assert.equal(context.rsRunDays(), Number(value));
    assert.ok(sourceButtons[0].title.includes(` ${value} `));
  }
  context.syncResyncControls();
  assert.equal(input.value, '30', 'progress/settings redraws preserve the per-run edit');
  assert.equal(state.settings.general.backfillDays, 7, 'per-run edits are not saved');
});

test('resync defaults update together and out-of-range edits normalize on blur', () => {
  const { context, nodes, state } = resyncControls();
  state.settings.general.backfillDays = 14;
  context.syncResyncControls();
  assert.equal(nodes.resyncDays.value, '14');
  assert.ok(nodes.btnResyncAll.textContent.includes(' 14 '));
  nodes.resyncDays.value = '400';
  nodes.resyncDays.oninput();
  nodes.resyncDays.onchange();
  assert.equal(nodes.resyncDays.value, '365');
  assert.ok(nodes.btnResyncAll.textContent.includes(' 365 '));
  assert.equal(context.rsRunDays(), 365);
  assert.equal(state.settings.general.backfillDays, 14);
});

test('custom emoji render inline without exposing metadata as unescaped HTML', () => {
  const context = vm.createContext({ store: { keywords: ['hello'] } });
  vm.runInContext(
    appjs.slice(appjs.indexOf('const esc ='), appjs.indexOf('const fmtNum =')) +
    appjs.slice(appjs.indexOf('function highlight('), appjs.indexOf('function titleOf(')),
    context
  );
  const code = '[tv_smile]';
  const html = context.postTextHtml({
    text: `hello ${code} ${code} <script>`,
    extra: { emojis: [
      { text: code, url: 'https://i0.hdslb.com/bfs/emote/smile.png?a=1&b=2' },
      { text: '<script>', url: 'javascript:alert(1)' },
    ] },
  });
  assert.equal((html.match(/class="inline-emoji"/g) || []).length, 2);
  assert.ok(html.includes('<mark>hello</mark>'), 'keyword highlighting is retained outside emoji');
  assert.ok(html.includes('a=1&amp;b=2'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('javascript:'));
  assert.equal(context.postTextHtml({ text: code }), code, 'missing emoji metadata keeps the original code visible');
});

test('archived Twitter quotes display compact gaps without dropping text or paragraph breaks', () => {
  const context = vm.createContext({ store: { keywords: [] } });
  vm.runInContext(
    appjs.slice(appjs.indexOf('const esc ='), appjs.indexOf('const fmtNum =')) +
    appjs.slice(appjs.indexOf('function highlight('), appjs.indexOf('function titleOf(')),
    context
  );
  const text = 'Own comment\r\n\r\n[引用] Name\r\n' + '\r\n \t'.repeat(16) +
    '\r\n@quoted\r\n\r\nFull quoted body\r\nSecond line\r\n\r\nFinal paragraph <end>';
  assert.equal(context.postTextHtml({ source: 'twitter', text }),
    'Own comment\n\n[引用] Name\n\n@quoted\n\nFull quoted body\nSecond line\n\nFinal paragraph &lt;end&gt;');
  assert.equal(context.postTextHtml({ source: 'bilibiliDynamic', text }), context.highlight(text),
    'other sources retain their original formatting');
});

test('video cards hide saved descriptions but keep posts, stream titles and history durations', () => {
  const context = vm.createContext({
    store: { keywords: [] }, SOURCE_META: { youtube: { label: 'YouTube', icon: 'YT', cls: 'yt' } },
    el: () => ({ querySelector: () => null, querySelectorAll: () => [], addEventListener() {} }),
    whoHtml: () => 'Owner', kindLabel: (kind) => kind, fmtDateTime: () => 'Date',
    fmtShort: () => 'Date', rel: () => 'Recent', fmtNum: String, liveTimesHtml: () => '<div>Stream timing</div>',
  });
  vm.runInContext(
    appjs.slice(appjs.indexOf('const esc ='), appjs.indexOf('const fmtNum =')) +
    appjs.slice(appjs.indexOf('function highlight('), appjs.indexOf('function titleOf(')) +
    appjs.slice(appjs.indexOf('function itemNode('), appjs.indexOf('function renderLive(')),
    context
  );
  const item = {
    source: 'youtube', kind: 'video', title: 'Stream archive', text: 'Long saved description',
    images: ['https://i.ytimg.com/vi/example/hq.jpg'], url: 'https://www.youtube.com/watch?v=example',
    metrics: { views: 123 }, ts: Date.now(),
  };
  const html = context.itemNode(item).innerHTML;
  assert.ok(!html.includes('Long saved description'));
  assert.ok(!html.includes('class="itext'));
  assert.ok(html.includes('Stream archive') && html.includes(item.images[0]) && html.includes(item.url));
  assert.ok(html.includes('123'));
  const upcoming = context.itemNode({ ...item, kind: 'live_upcoming', extra: { via: 'history' } }).innerHTML;
  assert.ok(!upcoming.includes(item.text), 'preview descriptions remain hidden even after history refresh');
  assert.ok(upcoming.includes('Stream timing'));
  for (const source of ['bilibiliDynamic', 'twitter']) {
    assert.ok(!context.itemNode({ ...item, source }).innerHTML.includes(item.text));
  }
  for (const variant of [
    { kind: 'post', text: 'Community post content' },
    { kind: 'live_start', text: 'Current stream title' },
    { kind: 'live_end', text: 'Finished stream title' },
    { extra: { via: 'history' }, text: 'Duration 2:30:00' },
    { source: 'twitter', kind: 'post', text: 'Unchanged post text' },
  ]) {
    assert.ok(context.itemNode({ ...item, ...variant }).innerHTML.includes(variant.text));
  }
});

test('layout: no vh-derived height on the shell, so body zoom cannot overflow it', () => {
  assert.ok(!/\.layout\{[^}]*100vh/.test(css), '.layout must not use vh heights');
  assert.ok(/\.layout\{[^}]*flex:1 1 auto/.test(css), '.layout should be flex-sized inside #app');
  assert.ok(/\.layout\{[^}]*min-height:0/.test(css), 'min-height:0 is required for a scrollable flex child');
});

test('layout: scroll containers are never zoomed themselves', () => {
  // the scale is applied to children/leaf boxes only
  const zoomRules = [...css.matchAll(/([^{}\n]+)\{[^}]*zoom:var\(--fz\)/g)].map((m) => m[1].trim());
  assert.ok(zoomRules.length >= 4, 'expected several zoom rules, got ' + zoomRules.join(', '));
  for (const sel of zoomRules) {
    assert.ok(!/(^|[, >])\.(content|sources)(?=,|$| >)/.test(sel) || /> *\./g.test(sel), `scroll container must not be zoomed directly: ${sel}`);
    assert.ok(!sel.includes('html') && !sel.includes(' body'), `shell must not be zoomed: ${sel}`);
  }
  // every zoom rule ends in a child selector or a non-scrolling box
  assert.ok(css.includes('.content > .toolbar,.content > .view{zoom:var(--fz)}'), 'content children carry the scale, not .content');
  assert.ok(css.includes('.side > .sources > .src{zoom:var(--fz)}'), 'source list items carry the scale, not .sources');
});

test('layout: html and body stay clipped but #app owns the overflow', () => {
  assert.ok(/html,body\{height:100%;overflow:hidden\}/.test(css), 'window itself must not gain a phantom scrollbar');
  assert.ok(/#app\{[\s\S]*?height:100%;width:100%;/.test(css), '#app fills the viewport');
  assert.ok(/\.content\{[^}]*overflow:auto/.test(css), '.content is the pane scroller');
  assert.ok(/\.content\{[^}]*scrollbar-gutter:stable/.test(css), 'gutter reserved so the scrollbar is always visible');
});

test('renderer: font scale writes --fz instead of zooming body', () => {
  // body zoom must appear ONLY as the documented fallback when #app is missing
  const bodyZoomAssigns = [...appjs.matchAll(/document\.body\.style\.zoom\s*=/g)].length;
  assert.ok(bodyZoomAssigns <= 1, 'at most one body-zoom fallback, found ' + bodyZoomAssigns);
  const lines = appjs.split('\n');
  lines.forEach((l, i) => {
    if (/document\.body\.style\.zoom\s*=/.test(l)) {
      assert.ok(/root === document\.body|else /.test(l) || /fallback /.test(lines[i - 1] || ''), `body zoom must be conditional (line ${i + 1}): ${l.trim()}`);
    }
  });
  assert.ok(appjs.includes("root.style.setProperty('--fz'"), 'scale is written as --fz on #app');
  assert.ok(/Math\.max\(85, Math\.min\(180/.test(appjs), 'fontScale clamped to 85..180');
  assert.ok(html.includes('<div id="app">'), '#app wrapper exists');
});

test('renderer: settings pane is reachable without a wheel', () => {
  assert.ok(appjs.includes('function renderViewNav'), 'jump bar exists');
  assert.ok(appjs.includes("'全部折叠'"), 'collapse-all control exists');
  assert.ok(appjs.includes("'回到顶部'"), 'back-to-top control exists');
  assert.ok(html.includes('id="settings" tabindex="0"'), 'pane is keyboard-focusable');
  assert.ok(appjs.includes("'PageDown'") && appjs.includes("sc.scrollTop +="), 'keyboard scrolling fallback present');
});

test('settings shortcuts scroll the chosen section below the sticky navigation', () => {
  const nav = {
    children: [], hidden: true,
    append(button) { this.children.push(button); },
    getBoundingClientRect: () => ({ height: 50 }),
  };
  const scrolls = [];
  const scroller = {
    scrollTop: 250,
    clientTop: 0,
    getBoundingClientRect: () => ({ top: 100 }),
    scrollTo: (options) => scrolls.push(options),
  };
  let sectionTop = 700;
  const section = {
    open: false, classList: { toggle() {} },
    querySelector: () => ({ textContent: '设置 ▾' }),
    getBoundingClientRect: () => ({ top: sectionTop }),
  };
  const store = { tab: 'settings' };
  const context = vm.createContext({
    store, $: () => nav, esc: String,
    getComputedStyle: () => ({ paddingTop: '14px' }),
    document: {
      querySelectorAll: () => [section],
      querySelector: () => scroller,
    },
    el: (_tag, _className, text) => ({ textContent: text }),
  });
  vm.runInContext(appjs.slice(appjs.indexOf('function renderViewNav()'), appjs.indexOf('function showTab(')), context);
  context.renderViewNav();
  nav.children[0].onclick();
  assert.equal(section.open, true);
  assert.equal(scrolls[0].top, 778);
  sectionTop = -500;
  nav.children[0].onclick();
  assert.equal(scrolls[1].top, 0, 'scroll position is not negative');
  store.tab = 'feed';
  context.renderViewNav();
  assert.equal(nav.hidden, true);
});

/* ---------- Material 3 layer (v1.5.0) ---------- */

test('M3 tokens and the two layout modes exist in CSS', () => {
  for (const tok of ['--md-sys-color-surface-1', '--md-sys-color-outline-variant', '--md-sys-radius-m', '--md-sys-eval-1', '--sp-3']) {
    assert.ok(css.includes(tok), `missing token ${tok}`);
  }
  assert.ok(css.includes('.feed--grid'), 'grid mode class defined');
  assert.ok(css.includes('.feed .irail'), 'leading media rail defined');
  assert.ok(css.includes('.feed .item > .livetimes { grid-area: times }'), 'live timing text must use its own full-width feed row');
  assert.ok(css.includes('"rail times" "rail foot"'), 'list mode must keep live timing beside the content, not in the media rail');
  assert.ok(css.includes('"times" "rail" "thumbs" "foot"'), 'grid mode must give live timing its own row');
  assert.ok(css.includes('.feed--grid .daydiv'), 'day dividers must span the grid, or columns appear to swap');
  assert.ok(css.includes('.feed--compact .item'), 'compact density has explicit metrics');
});

test('a card renders exactly one timestamp and a media rail', () => {
  const start = appjs.indexOf('rail + `<header class="ihead">');
  assert.ok(start > 0, 'the main card must include the rail element');
  const card = appjs.slice(start, appjs.indexOf('// CSP-safe', start));
  assert.equal((card.match(/fmtDateTime\(it\.ts\)/g) || []).length, 1, 'only the header tooltip may print an absolute time');
  assert.ok(card.includes('\u23f1 \u65f6\u95f4\u672a\u77e5'), 'unknown time is stated instead of showing the pull moment');
});

test('renderFeed guards settings before first paint', () => {
  const at = appjs.indexOf('function renderFeed()');
  const f = appjs.slice(at, at + 900);
  assert.ok(f.includes('(store.settings && store.settings.general) || {}'), 'unguarded settings read blanked the feed once');
});

test('a dead hotlinked thumbnail falls back to the source glyph', () => {
  assert.ok(appjs.includes("const railImg = n.querySelector('.irail img')"), 'rail image error handler present');
});

test('the owner line always names a person and never dangles', () => {
  assert.ok(appjs.includes('function displayName('), 'resolver exists');
  assert.ok(appjs.includes("return '未命名账号'"), 'final fallback is a name, not空白');
  assert.ok(appjs.includes('<span class="who">${whoHtml(it)}</span>'), 'cards use the resolver');
  assert.ok(!appjs.includes("${esc(talentName(it))}</span> · <b>"), 'no hard-coded separator that can dangle');
  assert.ok(css.includes('.feed .who .tn'), 'name has its own style');
});

test('every remote <img> suppresses the referer (i0.hdslb.com 403s otherwise)', () => {
  const imgs = appjs.match(/<img\b[^>]*/g) || [];
  assert.ok(imgs.length >= 2, 'feed renders img tags');
  const missing = imgs.filter((t) => !/referrerpolicy="no-referrer"/.test(t));
  assert.deepEqual(missing, [], `imgs without referrerpolicy: ${missing.map((m) => m.slice(0, 60))}`);
});

test('card header prints the person once, not twice', () => {
  assert.ok(appjs.includes('function tailFor('), 'tail de-dup helper exists');
  assert.ok(appjs.includes('tailFor(item, rawName)'), 'whoHtml uses it');
});
