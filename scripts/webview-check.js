#!/usr/bin/env node
'use strict';
/**
 * WebView portability gate: boots src/web/index.html (bundled engine + the real
 * desktop UI code) inside Chromium with NO preload, nodeIntegration off and
 * sandbox on — i.e. the same constraints an Android WebView imposes — and drives
 * the UI. Run: npm run web:check   (needs: npm run web:build)
 */
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');

// fixtures so this needs no network and no CORS-exempt API
app.commandLine.appendSwitch('no-sandbox');
let win;

app.whenReady().then(async () => {
  win = new BrowserWindow({
    show: false,
    width: 420,
    height: 860,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, partition: 'persist:webcheck' },
  });
  const errors = [];
  win.webContents.on('console-message', (_e, level, msg, line, src) => {
    if (level >= 2) errors.push(`L${level} ${msg} @${String(src || '').split('/').pop()}:${line}`);
  });
  // file:// keeps this self-contained: no dev server needed to verify portability
  const page = process.env.WEB_PAGE || 'file://' + path.join(__dirname, '..', 'src', 'renderer', 'index.html') + '?offline=1';
  await win.loadURL(page);

  // 1. the page must be Node-free
  const env = await win.webContents.executeJavaScript(
    `JSON.stringify({ require: typeof require, process: typeof process, Buffer: typeof Buffer, module: typeof module, yw: typeof window.yw, engine: typeof window.YWEngine })`,
    true
  );
  console.log('ENV', env);

  // 2. engine booted from the bundle and populated localStorage
  const boot = await win.webContents.executeJavaScript(
    `(async()=>{ const st = await window.yw.state(); return JSON.stringify({ platform: window.yw.platform, talents: st.settings.talents.map(t=>t.name), statuses: st.statuses.length, lsKeys: Object.keys(localStorage).filter(k=>k.startsWith('yachan:')) }); })()`
  );
  console.log('BOOT', boot);

  // 3. full monitor pass through the web engine (offline fixtures)
  const run = await win.webContents.executeJavaScript(
    `(async()=>{ const r = await Promise.all(['bilibiliLive','bilibiliDynamic','youtube','twitter','qq'].map(s=>window.yw.check(s))); const st = await window.yw.state(); const c = {}; st.items.forEach(i=>c[i.source]=(c[i.source]||0)+1); return JSON.stringify({ items: st.items.length, bySource: c, live: st.live.filter(l=>l.live).map(l=>l.label), firstLabels: [...new Set(st.items.map(i=>i.accountLabel))].slice(0,6), unread: st.unread }); })()`
  );
  console.log('MONitors', run);

  // 4. the UI renders from that data (phone-sized viewport)
  await new Promise((r) => setTimeout(r, 1200));
  const step = async (label, code) => {
    try {
      console.log(label, await win.webContents.executeJavaScript(code, true));
    } catch (e) {
      console.log(label, 'EXEC_ERR', e.message, '| page errors:', JSON.stringify(errors.slice(0, 3)));
    }
  };
  await step(
    'UI',
    `JSON.stringify({ cards: document.querySelectorAll('#feed .item').length, viewFeedActive: !!document.querySelector('#view-feed.active'), groups: document.querySelectorAll('#settings .acc').length, talentOptions: (document.getElementById('talentPick')||{}).length || (document.getElementById('talentPick')||{options:[]}).options.length, liveCards: document.querySelectorAll('#liveGrid .lcard').length, hasPhoneSection: [...document.querySelectorAll('#settings .acc summary')].some(s=>s.textContent.includes('手机')), title: (document.querySelector('.brand h1')||{}).textContent, ytDetail: ((window.__ywEngine.manager.statuses.youtube||{}).detail) })`
  );
  await step('STATUS', `JSON.stringify(Object.values(window.__ywEngine.manager.statuses).map(s=>[s.source, s.ok===null?'skip':s.ok?'ok':'FAIL', String(s.detail||'').slice(0,64)]))`);

  // 5. add a brand-new person through the web engine, then re-check persistence
  await step(
    'ADD_TALENT',
    `(async()=>{ const before=(await window.yw.state()).settings.talents.length; const res = await window.yw.addTalent('新人酱 https://space.bilibili.com/1636034895'); const after=(await window.yw.state()).settings.talents; return JSON.stringify({ before, after: after.length, name: res.row && res.row.name, err: res.error || null, stored: JSON.parse(localStorage.getItem('yachan:settings')||'{}').talents.length }); })()`,
  );

  // 6. outbound alert works from the web layer too
  await step(
    'FORWARD',
    `(async()=>{ await window.yw.setSettings({ forward: { enabled: true, provider: 'ntfy', topic: 'webview-check' } }); const r = await window.yw.testForward(); return JSON.stringify({ r, stats: await window.yw.forwardStats() }); })()`
  );

  // 7. reload: everything must come back from localStorage (app restart)
  await new Promise((r) => setTimeout(r, 900)); // let the debounced flush run
  await win.webContents.reload();
  await new Promise((r) => setTimeout(r, 2500));
  await step(
    'PERSIST',
    `(async()=>{ const st = await window.yw.state(); return JSON.stringify({ items: st.items.length, talents: st.settings.talents.length, forwardOn: st.settings.forward.enabled }); })()`
  );
  console.log('PAGE_ERRORS', JSON.stringify(errors.slice(0, 5)));

  const shot = process.env.WEB_SHOT || path.join(__dirname, '..', '..', 'screenshots', 'webview-feed.png');
  if (shot) {
    fs.mkdirSync(path.dirname(shot), { recursive: true });
    fs.writeFileSync(shot, (await win.webContents.capturePage()).toPNG());
    console.log('shot:', shot);
  }
  console.log('CONSOLE_ERRORS', JSON.stringify(errors.slice(0, 4)));
  app.quit();
});
