'use strict';

const net = require('net');
const dgram = require('dgram');
const os = require('os');
const { open, seal } = require('../core/syncCrypto');

const DISCOVERY = 'yachan-sync-discover-v1';
const MAX_WIRE_BYTES = 3 * 1024 * 1024;
const MAX_AGE_MS = 5 * 60000;

function ipv4(value) {
  const parts = String(value || '').replace(/^::ffff:/, '').split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return null;
  return parts.reduce((number, part) => ((number << 8) | Number(part)) >>> 0, 0);
}

function isLocalPeer(address, interfaces = os.networkInterfaces()) {
  const remote = ipv4(address);
  if (remote === null) return false;
  if ((remote >>> 24) === 127) return true;
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (entry.internal || !(entry.family === 'IPv4' || entry.family === 4)) continue;
      const local = ipv4(entry.address);
      const mask = ipv4(entry.netmask);
      if (local !== null && mask !== null && mask !== 0 && (local & mask) === (remote & mask)) return true;
    }
  }
  return false;
}

class LanSyncServer {
  constructor({ code, exchange, claimRequest, log, port = 8791, discoveryPort = 8792 }) {
    if (typeof code !== 'string' || typeof exchange !== 'function') throw new Error('Sync server needs a pairing code and exchange handler');
    this.code = code;
    this.exchange = exchange;
    this.claimRequest = claimRequest;
    this.log = log || (() => {});
    this.port = port;
    this.discoveryPort = discoveryPort;
    this.server = null;
    this.discovery = null;
    this.discoveryBound = false;
    this.connections = new Set();
    this.requests = new Map();
  }

  async process(envelope) {
    const request = await open(this.code, envelope, 'request');
    const now = Date.now();
    if (!request || request.type !== 'exchange' || !/^[A-Za-z0-9_-]{22}$/.test(request.requestId || '')) {
      throw new Error('Invalid sync request');
    }
    if (!Number.isSafeInteger(request.sentAt) || Math.abs(now - request.sentAt) > MAX_AGE_MS) {
      return seal(this.code, {
        ok: false,
        error: 'Sync request expired; check that both device clocks are correct',
        requestId: request.requestId,
      }, 'response');
    }
    for (const [id, expires] of this.requests) if (expires <= now) this.requests.delete(id);
    if (this.requests.has(request.requestId)) throw new Error('Replayed sync request');
    if (this.requests.size >= 10000) throw new Error('Sync request limit reached');
    this.requests.set(request.requestId, now + 2 * MAX_AGE_MS);
    if (this.claimRequest) await this.claimRequest(request.requestId, now + 2 * MAX_AGE_MS, now);
    let response;
    try {
      response = { ok: true, result: await this.exchange(request.payload), requestId: request.requestId };
    } catch (error) {
      this.log(`Local sync exchange failed: ${error.message}`, 'error');
      response = { ok: false, error: String(error.message || 'Sync failed'), requestId: request.requestId };
    }
    return seal(this.code, response, 'response');
  }

  async start() {
    if (this.server) throw new Error('Sync server is already running');
    const server = net.createServer((socket) => {
      if (!isLocalPeer(socket.remoteAddress) || this.connections.size >= 32) {
        socket.destroy();
        return;
      }
      this.connections.add(socket);
      socket.setTimeout(15000, () => socket.destroy());
      socket.on('close', () => this.connections.delete(socket));
      socket.on('error', (error) => this.log(`Local sync connection failed: ${error.message}`, 'error'));
      let bytes = 0;
      const chunks = [];
      socket.on('data', async (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_WIRE_BYTES) return socket.destroy();
        chunks.push(chunk);
        const joined = Buffer.concat(chunks);
        const newline = joined.indexOf(10);
        if (newline < 0) return;
        socket.removeAllListeners('data');
        if (newline !== joined.length - 1) return socket.destroy();
        try {
          const response = await this.process(joined.subarray(0, newline).toString('utf8'));
          socket.end(response + '\n');
        } catch (error) {
          this.log(`Local sync request rejected: ${error.message}`, 'error');
          socket.destroy();
        }
      });
    });
    this.server = server;
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.port, '0.0.0.0', () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      server.on('error', (error) => this.log(`Local sync server failed: ${error.message}`, 'error'));
      this.port = server.address().port;
      const discovery = dgram.createSocket('udp4');
      this.discovery = discovery;
      discovery.on('message', (message, remote) => {
        if (message.toString('utf8') !== DISCOVERY || !isLocalPeer(remote.address)) return;
        discovery.send(Buffer.from(`yachan-sync-v1:${this.port}`), remote.port, remote.address, (error) => {
          if (error) this.log(`Local sync discovery reply failed: ${error.message}`, 'error');
        });
      });
      await new Promise((resolve, reject) => {
        discovery.once('error', reject);
        discovery.bind(this.discoveryPort, '0.0.0.0', () => {
          this.discoveryBound = true;
          discovery.removeListener('error', reject);
          resolve();
        });
      });
      discovery.on('error', (error) => this.log(`Local sync discovery failed: ${error.message}`, 'error'));
      this.discoveryPort = discovery.address().port;
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  stop() {
    for (const socket of this.connections) socket.destroy();
    this.connections.clear();
    if (this.server && this.server.listening) this.server.close();
    if (this.discovery && this.discoveryBound) this.discovery.close();
    this.server = null;
    this.discovery = null;
    this.discoveryBound = false;
  }
}

module.exports = { LanSyncServer, isLocalPeer, DISCOVERY };
