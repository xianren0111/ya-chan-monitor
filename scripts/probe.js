#!/usr/bin/env node
'use strict';
/**
 * CLI health check for every monitor, no GUI required:
 *   npm run probe              -> one pass over all enabled sources
 *   npm run probe -- youtube   -> only that source
 * Useful to find out which source is IP-blocked and which strategy saved it.
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const { Manager } = require('../src/core/manager');
const { ADAPTERS } = require('../src/core/manager');
const { logText } = require('../src/core/util');
const printLog = (...parts) => console.log(...parts.map(logText));

const dir = process.env.YW_DIR || path.join(os.homedir(), '.yachan-watch-probe');
fs.mkdirSync(dir, { recursive: true });

const wanted = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const manager = new Manager({
  dir,
  browser: { available: false, read: async () => ({ error: 'browser session only in the desktop app' }) },
  onEvent: () => {},
});
manager.settings.general.notifications = false;

const colors = { ok: '\x1b[32m', err: '\x1b[31m', warn: '\x1b[33m', dim: '\x1b[2m', b: '\x1b[1m', off: '\x1b[0m' };

(async () => {
  printLog(`${colors.b}Ya-chan Watch - probe${colors.off}`);
  printLog(`data dir: ${dir}`);
  printLog(`proxy env: ${process.env.HTTPS_PROXY || process.env.https_proxy || '(none)'}`);
  console.log('');
  let fail = 0;
  for (const a of ADAPTERS) {
    if (wanted.length && !wanted.includes(a.source)) continue;
    const cfg = manager.settings[a.source];
    if (!cfg.enabled && !wanted.includes(a.source)) {
      printLog(`${colors.dim}${a.source}: disabled (see settings)${colors.off}`);
      continue;
    }
    manager.settings[a.source].enabled = true;
    process.stdout.write(logText(`${colors.b}${a.source}${colors.off} ... `));
    const t0 = Date.now();
    let res;
    try {
      res = await manager.check(a.source, { initial: true });
    } catch (e) {
      printLog(`${colors.err}threw ${e.message}${colors.off}`);
      fail++;
      continue;
    }
    const st = manager.statuses[a.source];
    const good = st.ok !== false;
    if (!good) fail++;
    printLog(`${good ? colors.ok + 'ok' : colors.err + 'FAIL'}${colors.off} ${(Date.now() - t0) / 1000}s; ${st.detail || ''}`);
    if (st.hint) printLog(`  ${colors.warn}hint: ${st.hint}${colors.off}`);
    const items = (res && res.items) || [];
    const shown = manager.feed({ source: a.source, limit: 4 });
    for (const it of shown) {
      printLog(`  ${colors.dim}${new Date(it.ts).toISOString().slice(5, 16)} ${String(it.kind).padEnd(10)}${colors.off} account=${it.accountId}, id=${it.id}`);
    }
    if (!items.length && !shown.length) console.log(`  ${colors.dim}(no items collected)${colors.off}`);
    console.log('');
  }
  const live = manager.liveBoard();
  if (live.length) {
    printLog(`${colors.b}Live board${colors.off}`);
    for (const r of live) printLog(`  ${r.live ? colors.err + 'LIVE' : colors.dim + 'off'}${colors.off} source=${r.source}, account=${r.accountId || r.key || ''}`);
  }
  manager.store.flushNow();
  console.log(`\n${fail ? colors.err + fail + ' source(s) need attention' : colors.ok + 'all sources reachable' + colors.off}`);
  process.exit(0);
})();
