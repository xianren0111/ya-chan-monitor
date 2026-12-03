'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { LanSyncServer, isLocalPeer } = require('../src/main/lanSyncServer');
const { newPairingCode, seal, open } = require('../src/core/syncCrypto');
const { Manager } = require('../src/core/manager');
const { WebStore } = require('../src/web/webStore');

test('LAN sync authenticates requests and rejects replay', async () => {
  const code = newPairingCode();
  let exchanges = 0;
  const server = new LanSyncServer({
    code,
    exchange: async (payload) => { exchanges++; return { received: payload }; },
  });
  const requestId = newPairingCode().slice(0, 22);
  const request = await seal(code, { type: 'exchange', requestId, sentAt: Date.now(), payload: { count: 2 } }, 'request');
  const result = await open(code, await server.process(request), 'response');
  assert.deepEqual(result, { ok: true, requestId, result: { received: { count: 2 } } });
  await assert.rejects(server.process(request), /Replayed/);
  const wrong = await seal(newPairingCode(), { type: 'exchange', requestId, sentAt: Date.now() }, 'request');
  await assert.rejects(server.process(wrong), /authentication failed/);
  assert.equal(exchanges, 1);
});

test('LAN sync restricts peers to local IPv4 subnets', () => {
  const interfaces = { wifi: [{ family: 'IPv4', internal: false, address: '192.168.10.2', netmask: '255.255.255.0' }] };
  assert.equal(isLocalPeer('192.168.10.10', interfaces), true);
  assert.equal(isLocalPeer('::ffff:192.168.10.20', interfaces), true);
  assert.equal(isLocalPeer('192.168.11.20', interfaces), false);
  assert.equal(isLocalPeer('8.8.8.8', interfaces), false);
  assert.equal(isLocalPeer('fe80::1', interfaces), false);
});

test('LAN sync returns exchange errors to authenticated clients', async () => {
  const code = newPairingCode();
  const server = new LanSyncServer({ code, exchange: async () => { throw new Error('conflict'); } });
  const requestId = newPairingCode().slice(0, 22);
  const request = await seal(code, { type: 'exchange', requestId, sentAt: Date.now(), payload: {} }, 'request');
  assert.deepEqual(await open(code, await server.process(request), 'response'), { ok: false, error: 'conflict', requestId });
});

test('persisted replay claims survive a server and manager restart', async () => {
  const code = newPairingCode();
  const store = new WebStore();
  const create = () => {
    const manager = new Manager({ store });
    return new LanSyncServer({ code, claimRequest: (...args) => manager.claimLocalSyncRequest(...args), exchange: async () => ({}) });
  };
  const requestId = newPairingCode().slice(0, 22);
  const request = await seal(code, { type: 'exchange', requestId, sentAt: Date.now(), payload: {} }, 'request');
  await create().process(request);
  await assert.rejects(create().process(request), /Replayed sync request/);
});

test('LAN sync reports expired requests without processing them', async () => {
  const code = newPairingCode();
  let processed = false;
  const server = new LanSyncServer({ code, exchange: async () => { processed = true; } });
  const requestId = newPairingCode().slice(0, 22);
  const request = await seal(code, { type: 'exchange', requestId, sentAt: Date.now() - 6 * 60000, payload: {} }, 'request');
  const response = await open(code, await server.process(request), 'response');
  assert.equal(response.ok, false);
  assert.match(response.error, /device clocks/);
  assert.equal(response.requestId, requestId);
  assert.equal(processed, false);
});

test('LAN sync sends encrypted replies over a local connection', async () => {
  const code = newPairingCode();
  const server = new LanSyncServer({ code, port: 0, discoveryPort: 0, exchange: async (payload) => payload });
  await server.start();
  try {
    const requestId = newPairingCode().slice(0, 22);
    const request = await seal(code, { type: 'exchange', requestId, sentAt: Date.now(), payload: { count: 1 } }, 'request');
    const wire = await new Promise((resolve, reject) => {
      const socket = net.connect(server.port, '127.0.0.1');
      const chunks = [];
      socket.on('connect', () => socket.write(request + '\n'));
      socket.on('data', (chunk) => chunks.push(chunk));
      socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').trim()));
      socket.on('error', reject);
    });
    assert.deepEqual(await open(code, wire, 'response'), { ok: true, requestId, result: { count: 1 } });
  } finally {
    server.stop();
  }
});
