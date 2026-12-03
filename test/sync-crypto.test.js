'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { newPairingCode, seal, open } = require('../src/core/syncCrypto');

test('paired peers exchange authenticated encrypted messages', async () => {
  const code = newPairingCode();
  const message = { requestId: '123', values: [{ name: 'Private monitor' }] };
  const envelope = await seal(code, message, 'request');
  assert.ok(!envelope.includes('Private monitor'));
  assert.deepEqual(await open(code, envelope, 'request'), message);
  assert.notEqual(envelope, await seal(code, message, 'request'));
  await assert.rejects(open(newPairingCode(), envelope, 'request'), /authentication failed/);
  await assert.rejects(open(code, envelope, 'response'), /authentication failed/);
});

test('malformed, tampered and oversized sync messages are rejected', async () => {
  const code = newPairingCode();
  const data = JSON.parse(await seal(code, { value: 1 }, 'response'));
  data.data = (data.data[0] === 'A' ? 'B' : 'A') + data.data.slice(1);
  await assert.rejects(open(code, JSON.stringify(data), 'response'), /authentication failed/);
  await assert.rejects(open(code, '{}', 'response'), /Unsupported/);
  await assert.rejects(seal('bad', {}, 'request'), /Invalid pairing code/);
  await assert.rejects(seal(code, { value: 'x'.repeat(2 * 1024 * 1024) }, 'request'), /too large/);
});
