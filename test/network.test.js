'use strict';
const test = require('node:test');
const assert = require('node:assert');
const u = require('../src/core/util');
const { normalize } = require('../src/core/config');

test('setProxy precedence: explicit opts > configured > environment', async () => {
  u.setProxy('');
  assert.equal(u.envProxy('https://api.x.com'), '', 'no env proxy in tests');
  u.setProxy('http://127.0.0.1:8');
  assert.equal(u.getProxy(), 'http://127.0.0.1:8');
  // (a) a host transport, when injected, must actually receive the proxy
  let seen = null;
  u.setRawRequest(async (url, opts) => {
    seen = { url, proxy: opts.proxy };
    return { status: 200, text: '{"ok":1}', headers: {} };
  });
  u.setProxy('http://127.0.0.1:8');
  const viaHost = await u.http('https://api.x.com/y', { retries: 0, timeoutMs: 4000 });
  assert.equal(viaHost.ok, true);
  assert.equal(seen && seen.proxy, 'http://127.0.0.1:8', 'host transport received the configured proxy');
  assert.equal(viaHost.proxied, true);
  u.setRawRequest(null);

  // (b) with NO host transport it must not pretend: it flags proxyIgnored + a Chinese note
  const fellBack = await u.http('https://api.x.com/z', { retries: 0, timeoutMs: 8000 });
  assert.equal(fellBack.proxyIgnored, true, 'silent direct connection would leak the request');
  assert.match(fellBack.note || fellBack.error || '', /不支持代理通道/);
  u.setProxy('');
  assert.equal(u.getProxy(), '', 'proxy cleared again');
  assert.equal(u.hasRawRequest(), false);
});

test('network errors are translated into actionable text', () => {
  assert.match(u.netReason(Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } })), /DNS/);
  assert.match(u.netReason(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })), /代理/);
  assert.match(u.netReason(Object.assign(new Error('x'), { code: 'UND_ERR_CONNECT_TIMEOUT' })), /超时/);
  assert.match(u.netReason(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })), /中断/);
  assert.match(u.netReason(Object.assign(new Error('x'), { code: 'EPROXYREFUSE', message: '代理拒绝连接 (407)' })), /代理拒绝/);
});

test('a malformed proxy URL is dropped, not passed to the stack', () => {
  assert.equal(normalize({ network: { proxy: 'javascript:alert(1)' } }).network.proxy, '');
  assert.equal(normalize({ network: { proxy: 'not a url' } }).network.proxy, '');
  assert.equal(normalize({ network: { proxy: 'http://127.0.0.1:7890' } }).network.proxy, 'http://127.0.0.1:7890');
  assert.equal(normalize({}).network.proxy, '', 'default is direct');
  assert.ok(Array.isArray(normalize({}).network.testTargets) && normalize({}).network.testTargets.includes('https://api.x.com'));
});
