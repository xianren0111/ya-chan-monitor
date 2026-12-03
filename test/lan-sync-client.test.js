'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LanSyncServer } = require('../src/main/lanSyncServer');
const { newPairingCode, open, seal } = require('../src/core/syncCrypto');
const { exchangeWithDesktop } = require('../src/core/lanSyncClient');

test('client discovers and authenticates a desktop before accepting its response', async () => {
  const code = newPairingCode();
  const desktop = new LanSyncServer({ code, exchange: async (payload) => ({ received: payload }) });
  const transport = {
    discover: async () => ({ peers: [{ host: '192.168.1.1', port: 8791 }, { host: '192.168.1.2', port: 8791 }] }),
    exchange: async ({ host, envelope }) => {
      if (host === '192.168.1.1') throw new Error('offline');
      return { envelope: await desktop.process(envelope) };
    },
  };
  assert.deepEqual(await exchangeWithDesktop(transport, code, { item: 1 }), { received: { item: 1 } });
  await assert.rejects(exchangeWithDesktop(transport, newPairingCode(), {}), /authenticated desktop/);
});

test('client rejects a response for a different request and reports remote errors', async () => {
  const code = newPairingCode();
  const transport = {
    discover: async () => ({ peers: [{ host: '192.168.1.2', port: 8791 }] }),
    exchange: async ({ envelope }) => {
      const request = await open(code, envelope, 'request');
      return { envelope: await seal(code, { ok: true, requestId: request.requestId + 'x', result: {} }, 'response') };
    },
  };
  await assert.rejects(exchangeWithDesktop(transport, code, {}), /Invalid local sync response/);
  const desktop = new LanSyncServer({ code, exchange: async () => { throw new Error('conflict'); } });
  transport.exchange = async ({ envelope }) => ({ envelope: await desktop.process(envelope) });
  await assert.rejects(exchangeWithDesktop(transport, code, {}), /Desktop sync failed: conflict/);
});

test('client reports discovery failures explicitly', async () => {
  await assert.rejects(exchangeWithDesktop({ discover: async () => ({ peers: [] }), exchange: async () => {} }, newPairingCode(), {}), /No desktop found/);
});
