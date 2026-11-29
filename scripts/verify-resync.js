'use strict';
/**
 * Live verification for the forced-resync work:
 *  1. real resync of every platform over the configured window
 *  2. corrupt items.json on purpose and prove the archive survives
 * Run: node scripts/verify-resync.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Manager } = require('../src/core/manager');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-resync-'));
const phases = [];
const m = new Manager({ dir, browser: { available: false }, onEvent: (k, p) => k === 'resync' && phases.push(p.phase) });

for (const s of ['twitter', 'bilibiliDynamic', 'bilibiliLive', 'youtube', 'missevan', 'qq']) {
  m.settings[s] = Object.assign({}, m.settings[s], {
    enabled: true,
    intervalMs: 0,
    accounts: (m.settings[s] && m.settings[s].accounts) || [{ key: s, label: s }],
  });
}
m.settings.general.backfillDays = 7;

m
  .resync('all')
  .then((r) => {
    console.log(`RESYNC ok=${r.ok} added=${r.added} refreshed=${r.refreshed} pages=${r.pages} ms=${r.ms} events=${JSON.stringify(phases)}`);
    for (const x of r.results) {
      console.log(
        ` - ${x.source.padEnd(15)} fetch=${String(x.fetched).padStart(4)} add=${String(x.added).padStart(3)} ref=${String(x.refreshed).padStart(3)} out=${x.outside} pg=${x.pages} cov=${x.accounts.map((a) => (a.covered ? 'Y' : 'n')).join('/')} | ${(x.note || '').slice(0, 62)}`
      );
    }
    const oldest = m.items.length ? Math.min(...m.items.map((i) => Number(i.ts) || Date.now())) : 0;
    console.log(`feed rows=${m.items.length} oldest=${oldest ? new Date(oldest).toISOString().slice(0, 16) : '-'} unread=${m.items.filter((i) => !i.read).length}`);
    const rep = m.store.integrityReport();
    console.log(`integrity ok=${rep.ok} sources=${rep.files.map((f) => f.kind + ':' + f.source).join(',')} backups=${JSON.stringify(rep.backups)}`);

    // ---- damage simulation: a truncated write such as a power loss mid-save ----
    m.store.flushNow();
    const before = m.items.length;
    const itemsFile = path.join(dir, 'items.json');
    const good = JSON.parse(fs.readFileSync(itemsFile, 'utf8'));
    fs.writeFileSync(itemsFile, '[{"id":"trunc');

    const m2 = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
    const loaded = m2.store.loadItems();
    const rep2 = m2.store.integrityReport();
    console.log(`CORRUPT-> load=${loaded.length} (was ${before}, good=${good.length}) recovered=${rep2.recovered} source=${m2.store.integrity.items.source}`);
    console.log(`  quarantine/backups: ${JSON.stringify(fs.readdirSync(dir).filter((n) => n.includes('corrupt') || n.includes('.bak')))} corruptionSeen=${m2.store.corruptionSeen}`);
    const sameIds = loaded.length && loaded.every((x) => x.id);
    console.log(`  recovered rows are usable=${!!sameIds} newest=${loaded.length ? new Date(loaded[0].ts).toISOString().slice(0, 16) : '-'}`);
    fs.rmSync(dir, { recursive: true, force: true });
  })
  .catch((e) => {
    console.log('RESYNC FAILED', e.message, e.stack.split('\n').slice(0, 4).join(' | '));
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(1);
  });
