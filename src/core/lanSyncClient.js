'use strict';

const { newPairingCode, open, seal } = require('./syncCrypto');

async function exchangeWithDesktop(transport, code, payload) {
  if (!transport || typeof transport.discover !== 'function' || typeof transport.exchange !== 'function') {
    throw new Error('Local sync transport is unavailable');
  }
  const discovery = await transport.discover();
  if (!discovery || !Array.isArray(discovery.peers)) throw new Error('Invalid local discovery response');
  if (!discovery.peers.length) throw new Error('No desktop found on the local network');
  if (discovery.peers.length > 32) throw new Error('Too many local sync peers');

  const failures = [];
  for (const peer of discovery.peers) {
    if (!peer || typeof peer.host !== 'string' || !Number.isInteger(peer.port) || peer.port < 1 || peer.port > 65535) {
      throw new Error('Invalid local sync peer');
    }
    const requestId = newPairingCode().slice(0, 22);
    const request = await seal(code, { type: 'exchange', requestId, sentAt: Date.now(), payload }, 'request');
    let response;
    try {
      const wire = await transport.exchange({ host: peer.host, port: peer.port, envelope: request });
      response = await open(code, wire && wire.envelope, 'response');
    } catch (error) {
      failures.push(`${peer.host}:${peer.port}: ${error.message}`);
      continue;
    }
    if (!response || response.requestId !== requestId || typeof response.ok !== 'boolean') {
      throw new Error('Invalid local sync response');
    }
    if (!response.ok) {
      const error = new Error(`Desktop sync failed: ${response.error || 'unknown error'}`);
      error.authenticated = true;
      throw error;
    }
    return response.result;
  }
  throw new Error(`Could not connect to an authenticated desktop: ${failures.join('; ')}`);
}

module.exports = { exchangeWithDesktop };
