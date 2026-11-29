#!/usr/bin/env node
'use strict';
/**
 * Phone-delivery rehearsal, no external service and no real app needed:
 * starts the engine + QQ bridge + read-only phone page + a stand-in "phone"
 * (a local webhook receiver), then fires a fake stream-start through the whole
 * chain and prints what the phone would have received.
 *
 *   npm run phone:demo            # 20s rehearsal
 *   node scripts/phone-demo.js --keep
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { Manager, ADAPTERS } = require('../src/core/manager');
const { Forwarder } = require('../src/core/forwarders');
const { QqBridge } = require('../src/main/qqBridge');
const { MobileServer } = require('../src/main/mobileServer');

const dir = process.env.YW_DIR || path.join(os.tmpdir(), 'yachan-phone-demo');
fs.mkdirSync(dir, { recursive: true });
const keep = process.argv.includes('--keep');
const g = (n) => `\x1b[1m${n}\x1b[0m`;
const dim = (n) => `\x1b[2m${n}\x1b[0m`;

const received = [];
const phone = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => (b += c));
  req.on('end', () => {
    received.push({ method: req.method, url: req.url, headers: req.headers, body: b });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
});

function message() {
  return JSON.stringify({
    text: '卡诺娅 已开播：天命人酸败修仙大乱斗！',
    user: '卡诺娅Kanoa',
    account: 'kanoa',
    kind: 'live',
    url: 'https://live.bilibili.com/22529843',
    ts: Math.floor(Date.now() / 1000),
  });
}

(async () => {
  await new Promise((r) => phone.listen(0, '127.0.0.1', r));
  const phonePort = phone.address().port;

  // fresh profile, forwarding + phone view on, live polling off (offline demo)
  fs.rmSync(path.join(dir, 'settings.json'), { force: true });
  const manager = new Manager({
    dir,
    browser: { available: false, read: async () => ({ error: 'demo' }) },
    onEvent: (kind, payload) => {
      if (kind === 'item:new') console.log(dim(`  · in-app: [${payload.source}] ${payload.accountLabel} — ${String(payload.text).slice(0, 46)}`));
    },
  });
  manager.saveSettings({
    twitter: { enabled: false },
    bilibiliDynamic: { enabled: false },
    bilibiliLive: { enabled: false },
    youtube: { enabled: false },
    qq: { enabled: true, mode: 'bridge', bridgePort: 18899 },
    forward: { enabled: true, provider: 'webhook', webhookUrl: `http://127.0.0.1:${phonePort}/notify`, webhookToken: 'demo-token', sendLive: true },
    mobile: { enabled: true, port: 0, token: 'demotok' },
  });

  manager.forwarder = new Forwarder({ getSettings: () => manager.getSettings(), log: (m) => dim('  ' + m) });
  const bridge = new QqBridge({ port: 18899, log: (m) => dim('  ' + m), onMessage: (m) => manager.ingest(m) });
  await bridge.start();
  const mobile = new MobileServer({
    port: manager.settings.mobile.port,
    token: manager.settings.mobile.token,
    log: (m) => console.log(g(m)),
    getData: () => ({ items: manager.feed({ limit: 50 }), live: manager.liveBoard(), updatedAt: Date.now() }),
    onPush: (p) => manager.ingest(p),
  });
  await mobile.start();
  const mobileUrl = `http://127.0.0.1:${mobile.server.address().port}/?token=${manager.settings.mobile.token}`;

  console.log(g('\nやーちゃん Watch · 手机链路演练'));
  console.log(`  mock phone receiver : http://127.0.0.1:${phonePort}/notify`);
  console.log(`  QQ bridge           : http://127.0.0.1:18899/qq`);
  console.log(`  phone read-only page: ${mobileUrl}\n`);

  manager.start();
  await fetch('http://127.0.0.1:18899/qq', { method: 'POST', headers: { 'content-type': 'application/json' }, body: message() });
  await new Promise((r) => setTimeout(r, 900));

  console.log(g('\n手机（webhook）收到的内容:'));
  console.log(JSON.stringify(received.map((r) => ({ path: r.url, token: r.headers['x-hook-token'], payload: JSON.parse(r.body) })), null, 2));

  const page = await fetch(mobileUrl);
  const html = await page.text();
  const snap = process.env.YW_PHONE_SNAPSHOT || '';
  if (snap) fs.writeFileSync(snap, html);
  console.log(g('\n手机页面 (只读时间线):'));
  console.log(`  status ${page.status}, ${html.length} bytes`);
  console.log(`  包含卡诺娅: ${html.includes('卡诺娅')} | 包含やーちゃん: ${html.includes('やーちゃん')} | 含直播标记: ${/class="card live"|直播中/.test(html)} | 未授权保护: ${(await fetch(`http://127.0.0.1:${mobile.server.address().port}/`)).status === 401}`);
  if (snap) console.log(`  snapshot -> ${snap}`);

  phone.close();
  mobile.stop();
  bridge.stop();
  manager.store.flushNow();
  if (!keep) process.exit(0);
  console.log(dim('keeping services alive — Ctrl-C to stop'));
})();
