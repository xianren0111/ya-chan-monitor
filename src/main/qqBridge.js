'use strict';
/**
 * Local HTTP bridge so QQ 频道 messages can be pushed into the app without any
 * cloud dependency. Binds to 127.0.0.1 only.
 *
 *   POST http://127.0.0.1:8789/qq
 *   content-type: application/json
 *   { "text": "やーちゃん 開播啦", "user": "-bot-", "channel": "channelA",
 *     "kind": "live" | "post", "url": "...", "ts": 1730000000 }
 *   header x-hook-token: <bridgeToken>   (optional, checked when configured)
 *
 * Also accepts OneBot-v11 shaped payloads ({post_type, message, ...}) and an
 * array of messages, so a NapCat / LLOneBot / NoneBot forwarder can point here
 * without translation.
 */
const http = require('http');

class QqBridge {
  constructor({ port, token, onMessage, log }) {
    this.port = Number(port) || 8789;
    this.token = token || '';
    this.onMessage = onMessage;
    this.log = log || (() => {});
    this.server = null;
    this.stats = { received: 0, rejected: 0, lastAt: 0, lastError: '' };
  }

  start() {
    if (this.server) return true;
    this.server = http.createServer((req, res) => this.handle(req, res));
    return new Promise((resolve) => {
      this.server.once('error', (e) => {
        this.stats.lastError = e.message;
        this.log(`QQ bridge failed to bind :${this.port}: ${e.code || e.message}`);
        this.server = null;
        resolve(false);
      });
      this.server.listen(this.port, '127.0.0.1', () => {
        this.log(`QQ channel bridge listening on http://127.0.0.1:${this.port}/qq`);
        resolve(true);
      });
    });
  }

  stop() {
    if (this.server) this.server.close();
    this.server = null;
  }

  setPort(port) {
    if (Number(port) === this.port) return;
    this.stop();
    this.port = Number(port) || 8789;
    this.start();
  }

  setToken(t) {
    this.token = t || '';
  }

  async handle(req, res) {
    const url = (req.url || '').split('?')[0];
    if (req.method === 'GET' && (url === '/ping' || url === '/health')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, service: 'yachan-watch-qq-bridge', port: this.port, stats: this.stats }));
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end('method not allowed');
      return;
    }
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 2e6) {
        res.writeHead(413).end('too large');
        return;
      }
      chunks.push(c);
    }
    const body = Buffer.concat(chunks).toString('utf8');
    if (this.token && (req.headers['x-hook-token'] || '') !== this.token) {
      this.stats.rejected++;
      this.stats.lastError = 'token mismatch';
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'bad token' }));
    }
    let payload;
    try {
      payload = JSON.parse(body || '{}');
    } catch {
      if (/^application\/json\b/i.test(req.headers['content-type'] || '')) {
        this.stats.rejected++;
        this.stats.lastError = 'invalid JSON';
        this.log('QQ bridge rejected invalid JSON; check the forwarder UTF-8 body encoding');
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'invalid JSON; send UTF-8 JSON bytes, not a byte-number list' }));
      }
      payload = { text: body.slice(0, 800), user: 'raw' };
    }
    const msgs = normalise(payload);
    if (!msgs.length) {
      res.writeHead(422, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'no message found', need: ['text|content|message'] }));
    }
    const hdr = req.headers['x-account'] || req.headers['x-talent'];
    for (const m of msgs) {
      if (hdr && !m.account) m.account = String(hdr);
      this.stats.received++;
      this.stats.lastAt = Date.now();
      try {
        this.onMessage(m);
      } catch (e) {
        this.log(`qq onMessage error: ${e.message}`);
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, accepted: msgs.length }));
  }
}

/** accept plain, array, or OneBot v11 payloads */
function normalise(p) {
  const arr = Array.isArray(p) ? p : Array.isArray(p.messages) ? p.messages : [p];
  const out = [];
  for (const raw of arr) {
    if (!raw || typeof raw !== 'object') continue;
    const text =
      raw.text || raw.content || raw.message || (typeof raw.message === 'string' ? raw.message : '') || '';
    if (!text) continue;
    out.push({
      text: typeof text === 'string' ? text : JSON.stringify(text),
      user: raw.user || raw.sender?.nickname || raw.member?.nick || raw.author?.username || 'QQ',
      channel: raw.channel || raw.channel_id || raw.target_id || raw.group_id || '',
      kind: raw.kind || (/開播|开播|开始直播|配信開始|直播中|now live/i.test(String(text)) ? 'live' : raw.kind === 'message' ? 'post' : (/live/i.test(String(text)) ? 'live' : 'post')),
      url: raw.url || '',
      ts: raw.ts || raw.time || raw.timestamp || Math.floor(Date.now() / 1000),
      msg_id: raw.msg_id || raw.message_id || raw.id || '',
      account_label: raw.account_label || raw.accountLabel,
      account: raw.account || raw.account_key || raw.talent || "",
      images: Array.isArray(raw.images) ? raw.images : [],
    });
  }
  return out;
}

module.exports = { QqBridge, normalise };
