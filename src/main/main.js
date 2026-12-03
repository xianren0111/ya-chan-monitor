'use strict';
/** Electron main process: window, tray, engine wiring, IPC, QQ bridge. */
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, Tray, Menu, ipcMain, shell, nativeImage, Notification, dialog } = require('electron');
const { Manager, ADAPTERS } = require('../core/manager');
const { redact } = require('../core/config');
const { logText } = require('../core/util');
const { BrowserPool, applySessionProxy } = require('./browserSession');
const { Notifier } = require('./notifier');
const { QqBridge } = require('./qqBridge');
const { Forwarder } = require('../core/forwarders');
const { TelegramBot } = require('../core/telegram');
const { renderTelegramCard } = require('./telegramCard');
const { fmtCN } = require('../core/timefmt');
const { MobileServer } = require('./mobileServer');
const { LanSyncServer } = require('./lanSyncServer');
const { newPairingCode } = require('../core/syncCrypto');
const { exchangeDesktop, recordAlert } = require('../core/syncExchange');
const { settingsValues } = require('../core/syncSettings');
const { QqGateway } = require('../core/qqGateway');
const { alive: winAlive, send: winSend, withWin, wcCall, makeDeadObjectGuard, makeNavigateGuard } = require('./safeWin');

// YW_DIR overrides the profile folder (used by CI / the headless smoke test)
// A poll finishing after the user closed the window used to raise
// "Uncaught Exception: TypeError: Object has been destroyed" and pop a modal
// error dialog. Swallow only that race; let any other real bug hit the default
// handler so it is still visible during development.
process.on('uncaughtException', (err) => {
  const guard = makeDeadObjectGuard((m) => console.log('[monitor]', logText(m)));
  if (guard(err)) return;
  console.error('[monitor] uncaught:', logText(err && (err.stack || err.message)));
  if (app && app.isPackaged) {
    try {
      const { dialog } = require('electron');
      dialog &&
        dialog.showMessageBox({
          type: 'error',
          title: 'やーちゃん Watch',
          message: '主进程出现异常，已在后台继续运行',
          detail: String((err && err.stack) || err).slice(0, 1500),
          buttons: ['OK'],
        });
    } catch {}
    return;
  }
  process.exit(1);
});

const DATA_DIR = process.env.YW_DIR || path.join(app.getPath('appData') || app.getPath('home'), 'yachan-watch');

app.commandLine.appendSwitch('no-sandbox'); // Linux sandbox helper is often missing
let win = null;
let tray = null;
let manager = null;
let browser = null;
let notifier = null;
let bridge = null;
let forwarder = null;
let tgBot = null;
let tgMuteTimer = null;
let mobile = null;
let lanSync = null;
let lanSyncError = '';
let gateway = null;
let clipTimer = null;
let clipLast = '';
let paused = false;
let unread = 0;

/* ------------------------------- bootstrap ------------------------------- */
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => focusWindow());
  app.whenReady().then(boot).catch((e) => {
    console.error('boot failed', logText(e.stack || e.message));
    app.quit();
  });
}

async function boot() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!Notification.isSupported?.()) console.log('desktop notifications unsupported here');

  browser = new BrowserPool({ enabled: true, log: (m) => console.log('[browser]', logText(m)) });
  manager = new Manager({
    dir: DATA_DIR,
    browser,
    onEvent,
  });
  forwarder = new Forwarder({
    getSettings: () => manager.getSettings(),
    log: (m) => manager.log(m),
    // the same fetcher the bot uses, so a cover that Telegram refuses to pull can still be
    // downloaded through the configured proxy and uploaded as bytes
    http: (url, opts) => manager.http(url, opts),
    renderCard: renderTelegramCard,
  });
  manager.purgeSelfCaptured();
  manager.forwarder = {
    // one fan-out for every alert: the configured forwarder (ntfy/pushover/...) plus an
    // optional copy through the Telegram bot. Manager only needs .enabled and .send().
    get enabled() {
      const tf = !!(manager.settings.telegram && manager.settings.telegram.alerts);
      return (forwarder && forwarder.enabled) || (tf && tgBot && tgBot.configured());
    },
    get stats() {
      const f = forwarder ? forwarder.stats : {};
      const t = tgBot ? tgBot.stats : {};
      return { ...f, tgSent: t.sent || 0, tgFailed: t.failed || 0, tgLastError: t.lastError || '' };
    },
    async send(msg) {
      let out = { ok: false, skipped: 'nothing configured' };
      const tfg = !!(manager.settings.telegram && manager.settings.telegram.alerts);
      const fwdTelegram = forwarder && forwarder.enabled && manager.settings.forward.provider === 'telegram';
      if (forwarder && forwarder.enabled) out = await forwarder.send(msg);
      if (tfg && tgBot && !fwdTelegram) {
        const only = manager.settings.telegram.urgentOnly !== false;
        if (only && !msg.urgent) out = { ...out, tg: { ok: false, skipped: 'urgentOnly' } };
        else {
          // one alert stays on a single screen: who, what, the cover/post image, the link
          const talents = manager.settings.talents || [];
          const t = talents.find((x) => x && (x.key === msg.talent || x.name === msg.accountLabel));
          const name = (t && t.name) || String(msg.accountLabel || msg.source || '').split(' · ')[0];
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
              name,
              title: msg.title || '',
              image: (msg.images || [])[0] || '',
              avatar: msg.avatar || '',
              startTs: (msg.extra || {}).startTs || 0,
              scheduledStartTs: (msg.extra || {}).scheduledStartTs || 0,
              endTs: (msg.extra || {}).endTs || 0,
              durationMin: (msg.extra || {}).durationMin || 0,
              runningMin: (msg.extra || {}).runningMin || 0,
              endApprox: !!(msg.extra || {}).endApprox,
              endUnknown: !!(msg.extra || {}).endUnknown,
              url: msg.url || '',
              silent: !!manager.settings.telegram.silent,
            }),
          };
        }
      }
      return out;
    },
  };

  tgBot = new TelegramBot({
    getConfig: () => manager.settings,
    syncAware: () => !!manager.settings.localSync?.enabled,
    renderCard: renderTelegramCard,
    // cursors live in state.json so the getUpdates offset survives a restart: without
    // it a restart replays old commands (a second /sync from ten minutes ago!)
    state: manager.stateFor('telegram', 'bot'),
    log: (m, lvl) => manager.log(m, lvl || 'info'),
    hooks: {
      monitors: require('../core/monitorCommands').createMonitorCommands(manager, () => winSend(() => win, 'settings:changed')),
      async status() {
        const rows = Object.values(manager.statuses).map((st) => `· ${st.label}：${st.ok === false ? '✗ ' : '✓ '}${String(st.detail || '').slice(0, 60)}`);
        const f = forwarder ? forwarder.stats : {};
        return ['<b>监控状态</b>', ...rows, '', `信息流 ${manager.items.length} 条 · 转发 ${f.sent || 0} 次`].join('\n');
      },
      async check(src) {
        const r = await manager.check(src || 'all');
        return { newCount: (r.items || []).length, detail: (r.status && r.status.detail) || '' };
      },
      async resync(src, days) {
        return manager.resync(src || 'all', { days });
      },
      async latest(n) {
        return manager.feed({ limit: n }).map((i) => ({ title: i.title || i.text, url: i.url, source: i.source, when: fmtCN(i.ts) }));
      },
      // when Telegram upgrades a group to a supergroup the chat id changes; adopt the
      // new one immediately so alerts keep flowing instead of erroring forever
      setChatId: async (chatId) => {
        const id = String(chatId || '').trim();
        if (!id) return { ok: false, error: '空 chat_id' };
        manager.saveSettings({ forward: { telegramChat: id } });
        manager.log(`telegram: notification chat updated to ${id}`);
        return { ok: true, chatId: id };
      },
      async mute(minutes) {
        if (tgMuteTimer) {
          clearTimeout(tgMuteTimer);
          tgMuteTimer = null;
        }
        notifier.setMuted(minutes > 0);
        if (minutes > 0) tgMuteTimer = setTimeout(() => notifier.setMuted(false), minutes * 60000);
        return { ok: true, minutes };
      },
    },
  });
  syncTelegram();

  notifier = new Notifier({
    getSettings: () => manager.settings,
    getWindow: () => win,
    sound: (kind) => winSend(() => win, 'play:sound', kind),
    log: (m) => manager.log(m),
  });

  await applyNetwork();
  createWindow(!manager.settings.general.startHidden);
  createTray();
  materializeHelpers();
  await startBridge();
  startMobile();
  await startGateway();
  startClipWatcher();
  await syncCookies();
  manager.start();
  await startLocalSyncServer();

  if (process.env.YW_BROWSER_TEST) {
    setTimeout(async () => {
      // exercises the exact mechanism the X / Bilibili fallbacks use
      const targets = [
        { url: 'https://example.com/', waitSelector: 'h1', script: `JSON.stringify({ h1: document.querySelector('h1').innerText, ok: true })`, partition: 'persist:bilibili' },
        { url: 'https://live.bilibili.com/25760587', waitSelector: 'title', script: `JSON.stringify({ title: document.title, url: location.href, chars: document.body.innerText.length })`, partition: 'persist:bilibili' },
      ];
      for (const t of targets) console.log('BROWSER_TEST', JSON.stringify(await browser.read(t.url, { ...t, timeoutMs: 40000 })));
      app.isQuitting = true;
      app.quit();
    }, 1500);
  }

  app.on('console-message', (_e, level, message) => {
    if (level >= 2) console.log('renderer console:', logText(message));
  });

  // YW_QA runs scripts/ui-qa.js; YW_QAFILE runs any harness file (theme checks etc).
  // Neither file ships inside the packaged app, so this must never throw here.
  // dev/QA: YW_KILLTEST reproduces the user-reported crash — the main window is
  // destroyed while polls are in flight; the app must keep running with no
  // "Object has been destroyed" modal.
  if (process.env.YW_KILLTEST) {
    setTimeout(() => {
      console.log('KILLTEST destroying window (polls still running)');
      try {
        withWin(() => win, (w) => w.destroy());
        win = null;
      } catch (e) {
        console.log('KILLTEST destroy threw', e.message);
      }
    }, Number(process.env.YW_KILLTEST || 6000));
    setTimeout(async () => {
      // force the two paths that used to throw: a renderer send from the notifier
      // and a hidden-window navigation event landing on a dead main window
      let ingestErr = '';
      try {
        manager.ingest({ text: 'KILLTEST 开播了', user: 'test', channel: 'kill', account: 'kanoa' });
      } catch (e) {
        ingestErr = e.message;
      }
      let navErr = '';
      try {
        const { webContents } = require('electron');
        const wc = webContents.getAllWebContents()[0];
        if (wc && !wc.isDestroyed() && winAlive(() => win) === false) {
          // re-entrantly fire the registered will-navigate listener
          wc.emit('will-navigate', { preventDefault() {}, url: 'https://x.com/foo' });
        }
      } catch (e) {
        navErr = e.message;
      }
      const still = manager && manager.logBuffer.length;
      const active = [...(manager?.active?.keys?.() || [])];
      console.log('KILLTEST alive after destroy: logs=', still, 'pollsRunning=', active.length, 'tray=', !!tray, 'ingestErr=', ingestErr || 'none', 'navErr=', navErr || 'none');
      app.isQuitting = true;
      app.quit();
    }, Number(process.env.YW_KILLTEST || 6000) + 9000);
  }

  // dev/QA: YW_WHEELTEST feeds *real* wheel events through the browser input stack
  // at given --fz values and reports whether the settings pane actually scrolls.
  if (process.env.YW_WHEELTEST) {
    setTimeout(async () => {
      try {
        win.show();
        win.focus();
        await new Promise((r) => setTimeout(r, 600));
        const script = `(async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const out = [];
          const app = document.getElementById('app');
          for (const fz of [1, 1.1, 1.35, 1.7]) {
            app.style.setProperty('--fz', String(fz));
            await sleep(120);
            document.querySelectorAll('#settings .acc').forEach((a) => (a.open = true));
            showTab('settings');
            await sleep(200);
            const c = document.querySelector('.content');
            c.scrollTop = 0;
            await sleep(60);
            out.push('fz=' + fz + ' clientH=' + Math.round(c.clientHeight) + ' scrollH=' + Math.round(c.scrollHeight) + ' bottomHit=' + (function(){const e=document.elementFromPoint(Math.round(innerWidth/2), innerHeight-3);return e?(String(e.className).split(' ')[0]||e.tagName):'null';})());
          }
          return out.join(' || ');
        })()`;
        console.log('GEOMETRY', await wcCall(() => win, (wc) => wc.executeJavaScript(script, true)));
        const wcLive = win.webContents;
        await wcLive.executeJavaScript(`document.querySelectorAll('#settings .acc').forEach(a=>a.open=true);'ok'`, true);
        for (const [label, fz] of [['fz1', 1], ['fz1.35', 1.35], ['fz1.7', 1.7]]) {
          await wcLive.executeJavaScript(`document.getElementById('app').style.setProperty('--fz','${fz}'); showTab('settings'); 'ok'`, true);
          await new Promise((r) => setTimeout(r, 350));
          const before = await wcLive.executeJavaScript(`(function(){var c=document.querySelector('.content');c.scrollTop=0;document.querySelectorAll('#settings .acc').forEach(a=>a.open=true);return c.scrollTop;})()`, true);
          // find a point that REALLY hit-tests inside .content (zoomed subtrees
          // return rects in their own space, so naive math lands outside)
          const box = await wcLive.executeJavaScript(
            `(function(){
              const c=document.querySelector('.content');
              const cr=c.getBoundingClientRect();
              for(let y=Math.round(cr.top+40); y<Math.round(cr.bottom-6); y+=14){
                for(let x=Math.round(cr.left+40); x<Math.round(cr.left+520); x+=90){
                  const e=document.elementFromPoint(x,y);
                  if(e && c.contains(e) && e.closest('#settings')) return {x,y,tested:true};
                }
              }
              const e=document.elementFromPoint(Math.round(cr.left+120),Math.round(cr.top+120));
              return {x:Math.round(cr.left+120),y:Math.round(cr.top+120),fallback:String(e && (e.className||e.tagName))};
            })()`,
            true
          );
          console.log('WHEEL point', JSON.stringify(box), 'clientH', await wcLive.executeJavaScript(`Math.round(document.querySelector('.content').clientHeight)`, true));
          wcLive.sendInputEvent({ type: 'mouseMove', x: box.x, y: box.y });
          await new Promise((r) => setTimeout(r, 200));
          for (let i = 0; i < 12; i++) {
            wcLive.sendInputEvent({ type: 'mouseWheel', x: box.x, y: box.y, deltaX: 0, deltaY: 240 });
            await new Promise((r) => setTimeout(r, 70));
          }
          const after = await wcLive.executeJavaScript(`(function(){var c=document.querySelector('.content');return {top:Math.round(c.scrollTop),max:Math.round(c.scrollHeight-c.clientHeight),lastBottom:(function(){var l=document.querySelectorAll('#settings .acc');var e=l[l.length-1];var r=e.getBoundingClientRect();return Math.round(r.bottom);})()};})()`, true);
          console.log('WHEEL', label, 'scrollTop', before, '->', JSON.stringify(after), 'reachable=', after.top > 200, 'atBottom=', after.top >= after.max - 5);
        }
      } catch (e) {
        console.log('WHEEL ERR', e.message);
      }
      app.isQuitting = true;
      app.quit();
    }, Number(process.env.YW_WAIT || 10000));
  }

  if (process.env.YW_QA || process.env.YW_QAFILE) {
    setTimeout(async () => {
      const file = process.env.YW_QAFILE || path.join(__dirname, '..', '..', 'scripts', 'ui-qa.js');
      try {
        if (!fs.existsSync(file)) {
          console.log('QA_RESULT skipped (harness not part of the packaged app)');
        } else {
          const res = await wcCall(() => win, (wc) => wc.executeJavaScript(fs.readFileSync(file, 'utf8'), true));
          const tag = process.env.YW_QAFILE ? 'THEME_QA' : 'QA_RESULT';
          console.log(tag, res);
        }
      } catch (e) {
        console.log('QA_RESULT ERR', e.message);
      }
      app.isQuitting = true;
      app.quit();
    }, Number(process.env.YW_WAIT || 12000));
  }

  // dev/QA flag: YW_SHOT="feed=/tmp/a.png,live=/tmp/b.png" captures tabs then exits
  if (process.env.YW_SHOT) {
    setTimeout(async () => {
      withWin(() => win, (w) => { w.show(); w.focus(); });
      for (const pair of process.env.YW_SHOT.split(',')) {
        const [tab, file] = pair.split('=').map((x) => (x || '').trim());
        if (!file) continue;
        try {
          // "settings@手机" also expands + scrolls that accordion into view
          const [baseTab, focusText] = (tab || 'feed').split('@');
          await wcCall(() => win, (wc) => wc.executeJavaScript(`try{ showTab(${JSON.stringify(baseTab)}); }catch(e){}; 'ok'`, true));
          if (focusText) {
            await wcCall(() => win, (wc) =>
              wc.executeJavaScript(
                `(()=>{const a=[...document.querySelectorAll('#settings .acc summary')].find(x=>x.textContent.includes(${JSON.stringify(focusText)}));if(a){a.parentElement.open=true;a.scrollIntoView({block:'start'});}return !!a;})()`,
                true
              )
            );
          }
          if (process.env.YW_SHOT_VERIFY && tab === 'settings') {
            // click 验证身份 for each row so the screenshot shows real identities
            await wcCall(() => win, (wc) =>
              wc.executeJavaScript(
                `(async()=>{ const bs=[...document.querySelectorAll('#settings .trow button')].filter(b=>b.textContent.includes('验证')); for(const b of bs){ b.click(); await new Promise(r=>setTimeout(r,120)); } return bs.length; })()`,
                true
              )
            );
          }
          await new Promise((r) => setTimeout(r, Number(process.env.YW_SETTLE || 800) + (process.env.YW_SHOT_VERIFY && tab === 'settings' ? 3500 : 0)));
          if (process.env.YW_SHOT_DEBUG) {
            const probe = await wcCall(() => win, (wc) => wc.executeJavaScript('window.__ywProbe ? __ywProbe() : {noProbe:true}', true));
            console.log('SHOT_DEBUG', tab, JSON.stringify(probe));
          }
          const img = await wcCall(() => win, (wc) => wc.capturePage());
          fs.writeFileSync(file, img.toPNG());
          console.log('shot:', tab || 'feed', '->', file);
        } catch (e) {
          console.error('shot failed', tab, e.message);
        }
      }
      app.isQuitting = true;
      app.quit();
    }, Number(process.env.YW_WAIT || 9000));
  }

  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-navigate', (ev, url) =>
      // guard() never throws, even when `win` is a destroyed BrowserWindow left
      // over from a close-during-poll race (the reported Windows crash)
      makeNavigateGuard(() => win, (u) => shell.openExternal(u))(ev, url)
    );
  });
  app.on('before-quit', () => {
    try { if (tgBot) tgBot.stop(); } catch { /* shutdown */ }
    if (lanSync) lanSync.stop();
    if (tgMuteTimer) { clearTimeout(tgMuteTimer); tgMuteTimer = null; }
    manager?.stop();
  if (clipTimer) clearInterval(clipTimer);
  bridge?.stop();
    browser?.destroy();
  });
  app.on('window-all-closed', () => {
    if (!tray || process.platform === 'darwin') return;
    if (manager.settings.general.minimizeToTray) return; // keep running in tray
    app.quit();
  });
  app.on('activate', () => focusWindow());
}

function onEvent(kind, payload) {
  if (kind === 'feed:cleared') {
    unread = manager.unreadCounts().all;
    refreshTray();
    winSend(() => win, 'engine:status', payload);
  }
  if (kind === 'cleanup') winSend(() => win, 'engine:cleanup', payload);
  if (kind === 'item:new') {
    const dec = notifier.handle(payload);
    if (dec.send) {
      try { recordAlert(manager, payload); }
      catch (error) {
        lanSyncError = `Alert sync failed: ${error.message}`;
        manager.log(lanSyncError, 'error');
      }
      unread++;
      refreshTray();
    }
  }
  if (kind === 'log') return;
  if (kind === 'status' || kind === 'items') winSend(() => win, 'engine:status', payload);
  if (kind === 'item:new') winSend(() => win, 'feed:event:item', payload);
  if (kind === 'log') winSend(() => win, 'engine:log', payload);
  // page-by-page resync progress rides the same fan-out as status/items, so the
  // renderer can show live counts instead of a frozen window for a long sweep
  if (kind === 'resync') winSend(() => win, 'engine:resync', payload);
  if (kind === 'item:new') withWin(() => win, (w) => w.setOverlayIcon && w.setOverlayIcon(overlayBadge(), '新消息'));
}

async function startLocalSyncServer() {
  const config = manager.settings.localSync;
  if (!config || !config.enabled || config.role !== 'desktop' || lanSync) return;
  const server = new LanSyncServer({
    code: config.code,
    claimRequest: (...args) => manager.claimLocalSyncRequest(...args),
    log: (message, level) => manager.log(message, level),
    exchange: async (payload) => {
      const before = JSON.stringify(settingsValues(manager.settings));
      const result = exchangeDesktop(manager, payload);
      if (before !== JSON.stringify(settingsValues(manager.settings))) winSend(() => win, 'settings:changed');
      return result;
    },
  });
  lanSync = server;
  try {
    await server.start();
    lanSyncError = '';
  } catch (error) {
    lanSync = null;
    lanSyncError = `Local sync server failed: ${error.message}`;
    manager.log(lanSyncError, 'error');
  }
}

function localSyncStatus() {
  const config = manager.settings.localSync || {};
  return { role: 'desktop', enabled: !!config.enabled, running: !!(lanSync && lanSync.server && lanSync.server.listening),
    code: config.enabled ? config.code : '', error: lanSyncError };
}

function overlayBadge() {
  try {
    const size = 64;
    const img = nativeImage.createEmpty();
    return img.isEmpty() ? img : img;
  } catch {
    return null;
  }
}

/* --------------------------------- window -------------------------------- */
function createWindow(show) {
  const size = (process.env.YW_SIZE || '').split('x');
  win = new BrowserWindow({
    width: Number(size[0]) || 1180,
    height: Number(size[1]) || 820,
    minWidth: 900,
    minHeight: 600,
    show,
    title: 'やーちゃん Watch · 配信 & 投稿モニター',
    backgroundColor: '#0d1117',
    icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      // YW_NOPRELOAD=1 renders the page like a plain browser (demo.js mock) — UI review mode
      preload: process.env.YW_NOPRELOAD ? undefined : path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  // YW_URL is a dev convenience: load the `npm run preview` server instead
  if (process.env.YW_URL) win.loadURL(process.env.YW_URL);
  else win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.on('close', (e) => {
    if (manager.settings.general.minimizeToTray && tray && !app.isQuitting) {
      e.preventDefault();
      try {
        win.hide();
      } catch {}
      return;
    }
    // closing the last window without a tray: stop polling first, otherwise an
    // in-flight adapter touches the dying webContents
    if (!tray || app.isQuitting) {
      manager?.stop();
      if (clipTimer) clearInterval(clipTimer);
    }
  });
}

function focusWindow() {
  if (!win || win.isDestroyed()) return createWindow(true);
  if (!win.isVisible()) win.show();
  if (win.isMinimized()) win.restore();
  win.focus();
  unread = 0;
  withWin(() => win, (w) => w.setOverlayIcon && w.setOverlayIcon(null, ''));
  refreshTray();
}

/* ---------------------------------- tray --------------------------------- */
function createTray() {
  const iconPath = path.join(__dirname, '..', '..', 'assets', 'tray.png');
  const image = fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
  try {
    tray = new Tray(image);
  } catch {
    tray = null;
    return;
  }
  tray.setToolTip('やーちゃん Watch');
  tray.on('click', () => focusWindow());
  refreshTray();
}

function refreshTray() {
  if (!tray) return;
  tray.setTitle(process.platform === 'win32' ? (unread ? ` ${unread}` : '') : '');
  const live = manager.liveBoard().filter((r) => r.live);
  tray.setContextMenu?.(null);
  const menu = Menu.buildFromTemplate([
    { label: live.length ? `🔴 直播中：${live.map((l) => l.label).join(' / ')}` : '⚪ 目前无直播', enabled: false },
    { type: 'separator' },
    { label: '打开窗口', click: () => focusWindow() },
    { label: unread ? `清空未读 (${unread})` : '无未读', enabled: unread > 0, click: () => { unread = 0; manager.markRead([]); refreshTray(); } },
    {
      label: paused ? '恢复通知' : '暂停通知',
      click: () => {
        paused = !paused;
        notifier.setMuted(paused);
        winSend(() => win, 'engine:paused', paused);
        refreshTray();
      },
    },
    { type: 'separator' },
    {
      label: '立即检查所有来源',
      click: () => ADAPTERS.forEach((a) => manager.check(a.source)),
    },
    {
      label: '打开来源主页',
      submenu: [
        { label: 'X @yahchan88', click: () => shell.openExternal('https://x.com/yahchan88') },
        { label: 'X @yaaahchan888', click: () => shell.openExternal('https://x.com/yaaahchan888') },
        { label: 'Bilibili 动态', click: () => shell.openExternal('https://space.bilibili.com/1377545740/dynamic') },
        { label: 'Bilibili 直播 25760587', click: () => shell.openExternal('https://live.bilibili.com/25760587') },
        { label: 'YouTube @Ya-chan', click: () => shell.openExternal('https://www.youtube.com/@Ya-chan') },
      ],
    },
    { type: 'separator' },
    { label: '退出', click: () => { app.isQuitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
}

/* -------------------------------- QQ bridge ------------------------------- */
async function startBridge() {
  const cfg = manager.settings.qq;
  bridge?.stop();
  bridge = null;
  if (!cfg.enabled || cfg.mode !== 'bridge') {
    manager.setExternal('qqBridge', { running: false, port: Number(cfg.bridgePort) || 8789, mode: cfg.mode });
    return;
  }
  bridge = new QqBridge({
    port: cfg.bridgePort,
    token: cfg.bridgeToken,
    log: (m) => manager.log(m),
    onMessage: (m) => manager.ingest(m),
  });
  const running = await bridge.start();
  manager.setExternal('qqBridge', {
    running: !!running,
    port: bridge.port,
    stats: bridge.stats,
    error: running ? null : bridge.stats.lastError || 'bind failed',
  });
}

/** pick up cookies the user obtained through 设置 → 登录 X / Bilibili */
/**
 * Apply 设置 → 网络代理 everywhere it matters: Node requests (adapters) and the hidden
 * Chromium sessions (the logged-in X/Bilibili fallback). Without this the user's browser
 * can open x.com through a system proxy while the app still fails, because Node's global
 * fetch ignores system proxy settings entirely.
 */
/** Electron's net stack honours session.setProxy, so it is the transport for the core */
function electronRawRequest(url, opts = {}) {
  const { net } = require('electron');
  return new Promise((resolve) => {
    let req;
    try {
      req = net.request({ method: opts.method || 'GET', url, redirect: 'follow', useSessionCookies: true });
    } catch (e) {
      return resolve({ status: 0, text: '', error: e.message });
    }
    const hdrs = { 'user-agent': require('../core/util').UA, ...(opts.headers || {}) };
    for (const k of Object.keys(hdrs)) {
      if (hdrs[k] == null || hdrs[k] === '') continue;
      try { req.setHeader(k, String(hdrs[k])); } catch { /* reserved header */ }
    }
    const chunks = [];
    let done = false;
    const finish = (obj) => {
      if (done) return;
      done = true;
      resolve(obj);
    };
    const timer = setTimeout(() => {
      try { req.abort(); } catch { /* already gone */ }
      finish({ status: 0, text: '', error: '连接超时（代理或目标站点无响应）' });
    }, opts.timeoutMs || 20000);
    req.on('response', (res) => {
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        clearTimeout(timer);
        const headers = {};
        try { Object.assign(headers, res.headers); } catch { /* ignore */ }
        finish({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), headers });
      });
      res.on('error', (e) => {
        clearTimeout(timer);
        finish({ status: 0, text: '', error: e.message });
      });
    });
    req.on('error', (e) => {
      clearTimeout(timer);
      finish({ status: 0, text: '', error: e.message });
    });
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function applyNetwork() {
  const n = manager.settings.network || {};
  const proxy = String(n.proxy || '').trim();
  try {
    const util = require('../core/util');
    util.setRawRequest(electronRawRequest);
    util.setProxy(proxy);
  } catch (e) {
    manager.log(`Proxy settings were not applied: ${e.message}`, 'error');
  }
  await applySessionProxy(proxy, (message, level) => manager.log(message, level));
  if (proxy) manager.log(`Network proxy enabled: ${proxy}`);
  return { ok: true, proxy };
}

/** quick reachability probe so 「X 收不到」 can be answered with facts, not guesses */
ipcMain.handle('net:test', async () => {
  const targets = (manager.settings.network && manager.settings.network.testTargets) || ['https://api.x.com', 'https://x.com', 'https://api.bilibili.com'];
  const { http } = require('../core/util');
  const rows = await Promise.all(
    targets.map(async (u) => {
      const t0 = Date.now();
      try {
        const r = await http(u, { retries: 0, timeoutMs: 8000, method: 'GET' });
        const status = r.status || 0;
        // any HTTP answer at all means the network path works; 404/401 on a bare host is
        // expected and must not be reported as 「不通」 (that would send users hunting
        // for a proxy they do not need)
        return { url: u, ok: status > 0, http: status, status, ms: Date.now() - t0, error: r.error || '', note: status >= 400 ? '可达（接口对该路径返回 ' + status + '）' : '' };
      } catch (e) {
        return { url: u, ok: false, status: 0, ms: Date.now() - t0, error: e.message, note: '连不上' };
      }
    })
  );
  return { ok: true, proxy: require('../core/util').getProxy() || '', rows };
});

async function syncCookies() {
  try {
    const bili = await browser.cookieHeader('bilibili');
    const xraw = await browser.cookieHeader('x');
    const pick = (name, from) => (from.match(new RegExp('(?:^|; )' + name + '=([^;]+)')) || [])[1] || '';
    manager.setRuntime({
      bilibiliCookies: bili,
      twitterAuth: pick('auth_token', xraw) ? { auth_token: pick('auth_token', xraw), ct0: pick('ct0', xraw) } : null,
    });
    if (bili) manager.log('Using the embedded Bilibili browser session (' + bili.split(';').length + ' cookies)');
    if (pick('auth_token', xraw)) manager.log('Using the embedded X browser session');
  } catch (e) {
    console.log('cookie sync skipped:', logText(e.message));
  }
}

/**
 * Clipboard capture (QQ 消息 without any API): when 接入方式 = clipboard, each new
 * clipboard string is interpreted by core/qqClip and, if it matches a monitored
 * talent / group, ingested as a QQ item — which then notifies like any other.
 */
function startClipWatcher() {
  if (clipTimer) clearInterval(clipTimer);
  clipTimer = null;
  const cfg = manager.settings.qq;
  if (!cfg.enabled || cfg.mode !== 'clipboard') {
    manager.setExternal('clip', { running: false, mode: cfg.mode, pollMs: cfg.clipPollMs || 1200 });
    return;
  }
  const { clipboard } = require('electron');
  let last = '';
  try {
    last = clipboard.readText() || '';
  } catch {}
  clipLast = last;
  clipTimer = setInterval(() => {
    let cur = '';
    try {
      cur = clipboard.readText() || '';
    } catch {
      return;
    }
    if (!cur || cur === clipLast) return;
    clipLast = cur;
    const r = manager.ingestClipboard(cur, { hashSeed: String(cur.length) + cur.slice(0, 12) });
    if (r.accept) manager.log(`Clipboard capture accepted: account=${r.account}, id=${r.item.id}`);
    else if (r.reason && !['too short', 'duplicate'].includes(r.reason)) manager.log(`Clipboard capture ignored (${r.reason})`);
  }, Math.max(400, Number(cfg.clipPollMs) || 1200));
  if (clipTimer.unref) clipTimer.unref();
  manager.setExternal('clip', { running: true, mode: 'clipboard', pollMs: Number(cfg.clipPollMs) || 1200 });
  manager.log(`QQ clipboard capture enabled: polling every ${cfg.clipPollMs || 1200}ms`);
}

/** read-only phone timeline on the LAN (token-protected when a token is set) */
function mobileInfo() {
  const cfg = manager.settings.mobile;
  return mobile
    ? { port: mobile.port, running: !!mobile.server, url: `http://${mobile.lanAddress()}:${mobile.port}/`, needsToken: !!mobile.token, stats: mobile.stats, error: mobile.stats.lastError || '', enabled: true }
    : { running: false, enabled: !!cfg.enabled, port: cfg.port, error: '未启动' };
}

function startMobile() {
  const cfg = manager.settings.mobile;
  mobile?.stop();
  mobile = null;
  if (!cfg.enabled) return;
  mobile = new MobileServer({
    port: cfg.port,
    token: cfg.token,
    log: (m) => manager.log(m),
    getData: () => ({
      items: manager.feed({ limit: 80 }),
      live: manager.liveBoard(),
      statuses: Object.values(manager.statuses).map((s) => ({ source: s.source, ok: s.ok, live: s.live, detail: s.detail, ts: s.ts })),
      talents: manager.settings.talents.map((t) => ({ key: t.key, name: t.name, biliRoom: t.biliRoom })),
      updatedAt: Date.now(),
    }),
    onPush: (payload) => manager.ingest(payload),
  });
  mobile.start();
}

/** official QQ bot gateway — a direct connection, no third-party bridge */
async function startGateway() {
  const cfg = manager.settings.qq;
  if (gateway) {
    gateway.stop();
    gateway = null;
  }
  if (!cfg.enabled || cfg.mode !== 'gateway') {
    manager.setGatewayStatus({ state: 'off', error: '' });
    return;
  }
  if (!cfg.botAppId || !cfg.botSecret) {
    manager.setGatewayStatus({ state: 'unconfigured', error: '缺少 AppID / AppSecret' });
    manager.log('QQ official gateway not started: configure AppID / AppSecret in Settings');
    manager.check('qq');
    return;
  }
  gateway = new QqGateway({
    appId: cfg.botAppId,
    clientSecret: cfg.botSecret,
    apiBase: cfg.sandbox ? 'https://sandbox.api.sgroup.qq.com' : 'https://api.sgroup.qq.com',
    intents: Number(cfg.intents) || undefined,
    http: require('../core/util').http,
    log: (m) => manager.log(m),
    onStatus: (st) => {
      manager.setGatewayStatus({ ...st, stats: gateway ? gateway.stats : {} });
      manager.check('qq');
    },
    onMessage: (m) => manager.ingestGateway(m),
  });
  const r = await gateway.start();
  if (!r.ok) manager.log(`QQ gateway startup failed: ${r.error}`);
  manager.check('qq');
}

/* ----------------------------------- IPC ---------------------------------- */
ipcMain.handle('engine:pause', (_e, on) => {
  paused = !!on;
  notifier.setMuted(paused);
  refreshTray();
  return paused;
});
ipcMain.handle('state:get', () => ({
  settings: redact(manager.settings),
  statuses: Object.values(manager.statuses),
  items: manager.feed({ limit: 300 }),
  live: manager.liveBoard(),
  unread,
  paused,
  bridge: bridge ? { port: bridge.port, running: !!bridge.server, stats: bridge.stats } : { running: false },
  forward: forwarder ? { enabled: forwarder.enabled, provider: manager.settings.forward.provider, ...forwarder.stats } : { enabled: false },
  telegram: tgBot ? tgBot.status() : { running: false, configured: false },
  mobile: mobileInfo(),
  sources: ADAPTERS.map((a) => ({ source: a.source, label: a.label, icon: a.icon, kind: a.kind, history: !!a.loadOlder, how: a.historyHow || '' })),
  history: manager.historyPayload(),
  app: { version: app.getVersion(), dataDir: DATA_DIR, electron: process.versions.electron, chrome: process.versions.chrome },
}));

ipcMain.handle('local-sync:status', () => localSyncStatus());
ipcMain.handle('local-sync:start', async () => {
  if (!manager.settings.localSync?.enabled) manager.configureLocalSync('desktop', newPairingCode(), newPairingCode());
  await startLocalSyncServer();
  return localSyncStatus();
});
ipcMain.handle('local-sync:stop', () => {
  manager.disableLocalSync();
  if (lanSync) lanSync.stop();
  lanSync = null;
  lanSyncError = '';
  return localSyncStatus();
});
ipcMain.handle('feed:get', (_e, f) => manager.feed(f || {}));
ipcMain.handle('feed:read', (_e, ids) => {
  const n = manager.markRead(ids);
  unread = Math.max(0, unread - n);
  refreshTray();
  return n;
});
ipcMain.handle('feed:clear', (_e, source) => manager.clearFeed(source));
ipcMain.handle('qq:housekeep', (_e, options) => {
  const result = manager.housekeepQQ(options);
  unread = manager.unreadCounts().all;
  refreshTray();
  return result;
});
/** start/stop the command poller to match the current settings */
function syncTelegram() {
  try {
    const t = manager.settings.telegram || {};
    const hasToken = !!(manager.settings.forward && String(manager.settings.forward.telegramToken || '').trim());
    if (!tgBot) return { ok: false, error: 'bot 尚未初始化' };
    if (!hasToken || t.commands === false) {
      if (tgBot.running) tgBot.stop();
      return { ok: true, running: false };
    }
    if (!tgBot.running) tgBot.start().catch((e) => manager.log(`telegram startup failed: ${e.message}`, 'error'));
    return { ok: true, running: tgBot.running };
  } catch (e) {
    manager.log(`telegram sync failed: ${e.message}`, 'error');
    return { ok: false, error: e.message };
  }
}

ipcMain.handle('tg:status', () => (tgBot ? tgBot.status() : { running: false, configured: false, hasToken: false, error: '未初始化' }));
ipcMain.handle('tg:test', async () => (tgBot ? tgBot.getMe() : { ok: false, error: '未初始化' }));
ipcMain.handle('tg:send', async (_e, text) => {
  if (!tgBot) return { ok: false, error: '未初始化' };
  if (text) return tgBot.send(String(text), { rawHtml: false });
  // Use an archived item when possible to exercise the generated card.
  const sample = manager.sampleAlert();
  if (sample) return tgBot.sendAlert({ ...sample, name: sample.name || 'やーちゃん' });
  return tgBot.sendAlert({ emoji: '🔔', kind: 'post', source: 'bilibiliDynamic', name: 'やーちゃん', title: '测试图片通知', text: '这是一条用于测试图片通知的示例内容。', url: 'https://space.bilibili.com/1377545740/dynamic' });
});
ipcMain.handle('tg:setchat', async (_e, chatId) => {
  const id = String(chatId || (tgBot && tgBot.rememberedChat()) || '').trim();
  if (!id) return { ok: false, error: '没有可用的 chat_id' };
  manager.saveSettings({ forward: { telegramChat: id } });
  return { ok: true, chatId: id };
});
ipcMain.handle('tg:start', async () => (tgBot ? tgBot.start() : { ok: false, error: '未初始化' }));
ipcMain.handle('tg:stop', () => (tgBot ? tgBot.stop() : { ok: false, error: '未初始化' }));

ipcMain.handle('settings:set', async (_e, patch) => {
  const prevMode = manager.settings.qq.mode;
  manager.saveSettings(patch);
  if (patch && patch.network) await applyNetwork();
  await startBridge();
  startMobile();
  if (patch && patch.qq && (patch.qq.mode || patch.qq.clipKeywords || patch.qq.clipIgnore || patch.qq.clipPollMs)) startClipWatcher();
  if (patch && patch.qq && (patch.qq.mode || patch.qq.botAppId || patch.qq.botSecret || patch.qq.enabled || patch.qq.intents || patch.qq.sandbox !== undefined || prevMode === 'gateway'))
    await startGateway();
  manager.check('qq');
  if (patch && (patch.telegram || patch.forward)) syncTelegram();
  return redact(manager.settings);
});
ipcMain.handle('talent:remove', (_e, key) => ({
  ok: true,
  settings: redact(manager.removeTalent(key)),
}));
ipcMain.handle('source:check', async (_e, source) => {
  if (source === 'all') {
    await Promise.all(ADAPTERS.map((a) => manager.check(a.source)));
    return manager.statuses;
  }
  return manager.check(source);
});
ipcMain.handle('browser:login', async (_e, key) => {
  const urls = {
    x: 'https://x.com/login',
    bilibili: 'https://www.bilibili.com/',
    twitch: 'https://www.twitch.tv/',
    qq: manager.settings.qq.sessionUrl || 'https://pd.qq.com/',
    missvan: 'https://www.missevan.com/',
  };
  return new Promise((resolve) => {
    browser.openLogin(key, urls[key] || urls.bilibili, async (partition) => {
      manager.log(`Browser session completed (${partition})`);
      await syncCookies();
      const src = key === 'x' ? 'twitter' : key === 'bilibili' ? 'bilibiliDynamic' : key === 'twitch' ? 'twitch' : key === 'missvan' ? 'missevan' : 'qq';
      manager.check(src);
      resolve({ ok: true, partition });
    });
  });
});
ipcMain.handle('browser:status', async () => {
  const out = {};
  for (const [k, p] of Object.entries(require('./browserSession').PARTITIONS)) {
    const cookies = await browser.cookieHeader(p);
    out[k] = { partition: p, hasCookies: cookies.length > 20, cookieCount: cookies ? cookies.split(';').length : 0 };
  }
  // the renderer needs to answer 「我登录了吗」 with what the ENGINE sees, not what the
  // browser partition holds: SESSDATA presence and where it came from
  // merge, don't replace: the partition loop above already recorded hasCookies, and
  // overwriting it hid exactly the login evidence this panel exists to show
  out.bilibili = { ...(out.bilibili || {}), ...manager.bilibiliAuth() };
  out.x = { ...(out.x || {}), ...manager.xAuth(), partition: String((require('./browserSession').PARTITIONS || {}).x || '') };
  return out;
});
ipcMain.handle('export:json', async () => {
  const file = path.join(app.getPath('documents') || app.getPath('home'), `yachan-watch-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(manager.exportJson(), null, 2));
  return file;
});
ipcMain.handle('talent:inspect', async (_e, row) => {
  const { inspect } = require('../core/talent');
  try {
    const info = await inspect(require('../core/util').http, row || {});
    return { key: row?.key, ...info };
  } catch (e) {
    return { key: row?.key, ok: false, error: e.message };
  }
});
ipcMain.handle('talent:hydrate', async (_e, row) => {
      try {
        const info = await require('../core/talent').hydrate(require('../core/util').http, row || {});
        if (info.biliRoom || info.biliUid || info.name) {
          const talents = manager.settings.talents.map((x) =>
            x.key === (row || {}).key ? { ...x, biliUid: info.biliUid || x.biliUid, biliRoom: info.biliRoom || x.biliRoom, name: x.name && !/^(B站 |监控 |\d)/.test(x.name) ? x.name : info.name || x.name } : x
          );
          manager.saveSettings({ talents });
          for (const [k, v] of Object.entries(info)) if (k === 'biliUid' || k === 'biliRoom') manager.check(k === 'biliUid' ? 'bilibiliDynamic' : 'bilibiliLive');
          manager.check('bilibiliDynamic');
          manager.check('bilibiliLive');
        }
        return { ok: true, ...info, talents: manager.settings.talents };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    });
    ipcMain.handle('talent:add', async (_e, text) => {
  const { addFromText } = require('../core/talent');
  try {
    const res = await addFromText(require('../core/util').http, manager.settings.talents, String(text || ''));
    if (res.error) return res;
    manager.saveSettings({ talents: res.talents });
    for (const src of ['bilibiliDynamic', 'bilibiliLive', 'twitter', 'youtube', 'twitch', 'qq', 'missevan']) {
      if (manager.settings[src].enabled) manager.check(src);
    }
    return { ok: true, row: res.row, notes: res.notes, updated: res.updated, talents: manager.settings.talents };
  } catch (e) {
    return { error: e.message };
  }
});
ipcMain.handle('forward:test', async () => {
  if (!forwarder.enabled) return { ok: false, error: '未启用：先选择提供方并填写参数' };
  return forwarder.send({
    kind: 'post',
    source: 'test',
    accountId: 'test',
    accountLabel: 'やーちゃん Watch',
    title: '测试推送 · やーちゃん Watch',
    text: '如果你在手机上看到这条，说明转发配置正确。',
    url: 'https://ntfy.sh',
    ts: Date.now(),
    urgent: true,
    talent: null,
  });
});
ipcMain.handle('forward:stats', () => (forwarder ? { enabled: forwarder.enabled, provider: manager.settings.forward.provider, ...forwarder.stats } : { enabled: false }));
ipcMain.handle('mobile:status', () => mobileInfo());
/**
 * The two Windows helpers live inside app.asar in a packaged build, and
 * PowerShell can't read a file out of an asar — so extract them next to the
 * user data and hand back real, runnable paths.
 */
function materializeHelpers() {
  const dest = path.join(DATA_DIR, 'helpers');
  try {
    fs.mkdirSync(dest, { recursive: true });
    for (const f of ['qq-watch-uia.ps1', 'qq-watch-toast.ps1', 'qq-watch-bridge.ps1', 'qq-push-example.js']) {
      const src = path.join(__dirname, '..', '..', 'scripts', f);
      const dst = path.join(dest, f);
      if (fs.existsSync(src)) fs.copyFileSync(src, dst);
    }
  } catch (e) {
    console.log('helper extract failed:', logText(e.message));
  }
  return dest;
}

ipcMain.handle('helperPaths', () => {
  const dest = materializeHelpers();
  const at = (f) => {
    const p2 = path.join(dest, f);
    return fs.existsSync(p2) ? p2 : '';
  };
  return {
    dir: dest,
    uia: at('qq-watch-uia.ps1'),
    toast: at('qq-watch-toast.ps1'),
    bridge: at('qq-watch-bridge.ps1'),
    example: at('qq-push-example.js'),
    platform: process.platform,
  };
});
ipcMain.handle('clip:self', (_e, text) => manager.noteSelfCopy(text));
ipcMain.handle('clip:candidates', () => manager.clipCandidates || []);
ipcMain.handle('clip:adopt', (_e, { index, talentKey } = {}) => manager.adoptClipCandidate(index, talentKey));
ipcMain.handle('qq:clip-test', (_e, text) => {
  const r = manager.ingestClipboard(String(text || ''), { hashSeed: 'manual' });
  return r;
});
ipcMain.handle('qq:clip-status', () => {
  const cfg = manager.settings.qq;
  let clip = '';
  try {
    clip = require('electron').clipboard.readText();
  } catch {}
  return { running: !!clipTimer, mode: cfg.mode, pollMs: cfg.clipPollMs || 1200, sample: clip.slice(0, 120) };
});
ipcMain.handle('qq:gateway-test', async () => {
  await startGateway();
  return { state: gateway ? gateway.state : 'off', stats: gateway ? gateway.stats : null, status: manager.external.gateway || null };
});
ipcMain.handle('history:load', async (_e, { source, accountKey } = {}) => {
  const res = await manager.loadOlder(source || 'bilibiliDynamic', accountKey);
  const sources = source === 'bilibili' ? manager.bilibiliSources() : [source || 'bilibiliDynamic'];
  for (const member of sources) winSend(() => win, 'engine:status', manager.statuses[member]);
  return res;
});
ipcMain.handle('history:coverage', () => {
  const out = {};
  for (const a of ADAPTERS) out[a.source] = manager.historyCoverage(a.source);
  return out;
});
/**
 * 强制同步 (forced resync) is the repair path for a damaged / lost local history:
 * it wipes the incremental cursors and re-pulls a whole window. Two sweeps on the
 * same source would race over those cursors and can drop rows that only one of them
 * saw, so an already-running source is refused instead of restarted — and any
 * failure must come back as a value, never as an unhandled rejection that kills the app.
 */
const resyncInFlight = new Map(); // source -> Promise
ipcMain.handle('engine:resync', async (_e, { source, days } = {}) => {
  const src = source || 'all';
  if (resyncInFlight.has(src)) return { ok: false, pending: true };
  const job = (async () => {
    try {
      // `days` is passed through untouched: falsy means "use the configured window"
      const rep = await manager.resync(src, { days });
      console.log(`resync ${src}: ok=${rep.ok} added=${rep.added} refreshed=${rep.refreshed} pages=${rep.pages} ms=${rep.ms}`);
      return rep;
    } catch (err) {
      console.log('resync failed:', src, err && err.message);
      return { ok: false, error: String((err && err.message) || err) };
    }
  })().finally(() => resyncInFlight.delete(src));
  resyncInFlight.set(src, job);
  return job;
});
/**
 * Store integrity: which history files were reloaded from a backup, which got
 * quarantined as *.corrupt-<ts>. The UI needs it to tell the user that data was
 * recovered (or lost) instead of silently showing a shorter timeline. A WebView
 * host can inject a store without this method, so `ok` there means "handler ran".
 */
ipcMain.handle('app:integrity', () => {
  try {
    const rep = manager?.store?.integrityReport?.();
    if (!rep) return { ok: true, unsupported: true };
    return { ok: true, ...rep }; // rep.ok is the store's own verdict; `error` marks a handler failure
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});
ipcMain.handle('log:tail', () => manager.logBuffer.slice(-120));
ipcMain.handle('notify:test', () => {
  manager.onEvent('item:new', {
    source: 'test',
    accountId: 'test',
    accountLabel: '测试通知',
    kind: 'live_start',
    live: true,
    title: '测试',
    text: '这是一条测试通知（如果你看到它，说明桌面通知工作正常）',
    url: 'https://live.bilibili.com/25760587',
    ts: Date.now(),
  });
  return true;
});
ipcMain.handle('open:external', (_e, url) => {
  if (/^https?:\/\//i.test(url || '')) shell.openExternal(url);
  return true;
});
ipcMain.handle('app:quit', () => {
  app.isQuitting = true;
  app.quit();
});
ipcMain.handle('app:autostart', (_e, on) => {
  app.setLoginItemSettings({ openAtLogin: !!on });
  return app.getLoginItemSettings().openAtLogin;
});
