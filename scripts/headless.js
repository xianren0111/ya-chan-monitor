#!/usr/bin/env node
'use strict';
/**
 * Headless mode: the same engine, no Electron. Notifications print to stdout and
 * the local QQ bridge still listens, so this works as a server / background run.
 *   npm run headless              # poll until Ctrl-C
 *   npm run headless -- --once    # single pass, print status table, exit
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const { Manager, ADAPTERS } = require('../src/core/manager');
const { mentionsLive } = require('../src/core/item');
const { QqBridge } = require('../src/main/qqBridge');
const { QqGateway } = require('../src/core/qqGateway');
const { Forwarder } = require('../src/core/forwarders');
const { logText } = require('../src/core/util');
const printLog = (...parts) => console.log(...parts.map(logText));

const dir = process.env.YW_DIR || path.join(os.homedir(), '.yachan-watch');
fs.mkdirSync(dir, { recursive: true });
const once = process.argv.includes('--once');

const manager = new Manager({
  dir,
  browser: { available: false, read: async () => ({ error: 'browser session unavailable in headless mode' }) },
  onEvent: (kind, payload) => {
    if (kind !== 'item:new') return;
    const i = payload;
    const urgent = i.kind.startsWith('live') || i.live || mentionsLive(`${i.title} ${i.text}`);
    printLog(
      `\n${urgent ? '\x1b[41m\x1b[37m' : '\x1b[36m'} ${new Date(i.ts).toISOString()} ` +
        `[${i.source}] account=${i.accountId}, kind=${i.kind}, id=${i.id} \x1b[0m\n  ${i.url || ''}`
    );
  },
});
manager.log = (m) => printLog(`\x1b[2m[${new Date().toISOString()}] ${m}\x1b[0m`);

let bridge = null;

async function boot() {
  printLog(
    `\x1b[1mYa-chan Watch - headless\x1b[0m\n` +
      `sources: ${ADAPTERS.filter((a) => manager.settings[a.source].enabled).map((a) => a.source).join(', ') || '(none)'}\n` +
      `data dir: ${dir}\n` +
      `note: browser strategies (X / Bilibili risk control) need the desktop app, not headless.\n`
  );
  if (manager.settings.forward.enabled) {
    manager.forwarder = new Forwarder({
      getSettings: () => manager.getSettings(),
      log: (m) => printLog(`\x1b[2m${m}\x1b[0m`),
    });
    printLog(`\x1b[2mMobile forwarding: ${manager.settings.forward.provider}\x1b[0m`);
  }
  const q = manager.settings.qq;
  if (q.enabled && q.mode === 'gateway' && q.botAppId && q.botSecret) {
    const gw = new QqGateway({
      appId: q.botAppId,
      clientSecret: q.botSecret,
      apiBase: q.sandbox ? 'https://sandbox.api.sgroup.qq.com' : 'https://api.sgroup.qq.com',
      intents: Number(q.intents) || undefined,
      http: require('../src/core/util').http,
      log: (m) => printLog(`\x1b[2m${m}\x1b[0m`),
      onStatus: (st) => manager.setGatewayStatus({ ...st, stats: gw.stats }),
      onMessage: (m) => manager.ingestGateway(m),
    });
    const r = await gw.start();
    printLog(r.ok ? '\x1b[32mQQ official gateway connecting (no bridge required)\x1b[0m' : `\x1b[31mQQ gateway failed: ${r.error}\x1b[0m`);
    manager.onGateway = gw;
  }
  if (q.enabled && q.mode === 'bridge') {
    bridge = new QqBridge({
      port: q.bridgePort,
      token: q.bridgeToken,
      log: (m) => printLog(`\x1b[2m${m}\x1b[0m`),
      onMessage: (m) => manager.ingest(m),
    });
    const running = await bridge.start();
    manager.setExternal('qqBridge', { running: !!running, port: bridge.port, stats: bridge.stats, error: running ? null : bridge.stats.lastError });
  }
  manager.start();

  if (once) {
    await Promise.all(ADAPTERS.map((a) => manager.check(a.source, { initial: manager.items.length === 0 })));
    manager.store.flushNow();
    for (const s of Object.values(manager.statuses)) {
      printLog(`${String(s.source).padEnd(16)} ${s.ok === null ? 'skip' : s.ok ? 'ok  ' : 'FAIL'}  ${s.detail || ''}  ${s.hint || ''}`);
    }
    printLog(`\nfeed: ${manager.items.length} items; live board: ${JSON.stringify(manager.liveBoard().map((r) => `${r.source}:${r.live ? 'LIVE' : 'off'}`))}`);
    bridge?.stop();
    process.exit(0);
  }
  const stop = () => {
    console.log('\nbye');
    bridge?.stop();
    manager.onGateway?.stop();
    manager.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

boot();
