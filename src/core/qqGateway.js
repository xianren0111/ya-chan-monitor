'use strict';
/**
 * Official QQ 开放平台 bot gateway — a direct connection, no third-party bridge.
 *
 * Flow (verified route shapes on api.sgroup.qq.com / bots.qq.com):
 *   1. POST https://bots.qq.com/app/getAppAccessToken  {appId, clientSecret}
 *   2. GET  {api}/gateway/bot    Authorization: QQBot <access_token>   -> wss url + shards
 *   3. WS   op2 IDENTIFY {token, intents, shard}  -> op10 READY (session_id)
 *   4. op1  heartbeat every heartbeat_interval ms (seq = last s, or resume via op6)
 *   5. dispatch events: GUILD_MSG_CREATE / AT_MESSAGE_CREATE / C2C_MSG_CREATE /
 *      GROUP_ADD_MESSAGE etc -> mapped to feed items
 *
 * The WebSocket class is injected so this is testable without a socket and works
 * in Node 22 / Electron / a WebView that has one.
 */
const INTENTS = {
  GUILDS: 1 << 0,
  GUILD_MEMBERS: 1 << 1,
  GUILD_MESSAGES: 1 << 9,
  GUILD_MESSAGE_REACTIONS: 1 << 10,
  PUBLIC_GUILD_MESSAGES: 1 << 12, // 频道公域消息（需在开放平台申请消息权限）
  GROUP_MESSAGES: 1 << 25,
  C2C_MESSAGES: 1 << 25,
  INTERACTION: 1 << 26,
};
// 频道公域消息 + 群消息 is the usual combo for "watch a channel/group"
const DEFAULT_INTENTS = INTENTS.PUBLIC_GUILD_MESSAGES | INTENTS.GUILD_MESSAGES;

function pickWs() {
  if (typeof WebSocket !== 'undefined') return WebSocket;
  try {
    return require('ws'); // devDependency-ish: only needed by the Electron main process
  } catch {
    return null;
  }
}

const OP = { DISPATCH: 0, HEARTBEAT: 1, IDENTIFY: 2, RESUME: 6, RECONNECT: 7, INVALID_SESSION: 9, HELLO: 10, READY: 11 };
const MSG_EVENTS = [
  'GUILD_MSG_CREATE',
  'AT_MESSAGE_CREATE',
  'PUBLIC_GUILD_MESSAGES',
  'GUILD_MESSAGE_CREATE',
  'GROUP_ADD_MESSAGE',
  'GROUP_AT_MESSAGE_CREATE',
  'C2C_MESSAGE_CREATE',
];
const LIVE_EVENTS = ['GUILD_ROLE_CHANGE', 'CHANNEL_CREATE'];

/** strip QQ's inline markup tags from message content */
function cleanText(content) {
  return String(content || '')
    .replace(/<\/(?:at|img|face|emoji|quote|video|ark|json|url)[^>]*>/gi, ' ')
    .replace(/<(?:at|img|face|emoji|quote|video|ark|json|url)[^>]*>/gi, ' ')
    .replace(/<[^>]{1,120}>/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function mapEvent(t, d) {
  if (!d || typeof d !== 'object') return null;
  const content = cleanText(d.content || (d.body && d.body.content) || d.title || '');
  if (!content) return null;
  const author =
    (d.member && (d.member.nick || (d.member.user && d.member.user.username))) ||
    (d.author && (d.author.username || d.author.nick)) ||
    (d.user && (d.user.username || d.user.nick)) ||
    'QQ';
  const channelId = d.channel_id || (d.message && d.message.channel_id) || d.target_id || '';
  const guildId = d.guild_id || d.guild?.id || '';
  const { normTs } = require('./timefmt');
  const _ts = normTs(d.timestamp) || Date.parse(d.timestamp) || Date.now();
  return {
    nativeId: d.id || `${channelId}|${ts}`,
    channelId: String(channelId || ''),
    guildId: String(guildId || ''),
    author,
    text: content.slice(0, 1000),
    title: author,
    kind: /开播|直播|開播|now live|配信開始/i.test(content) ? 'live' : 'post',
    ts: _ts,
    url: guildId && channelId ? `https://pd.qq.com/s/${guildId}/${channelId}` : '',
    images: (d.attachments && d.attachments.images ? d.attachments.images : []).map((x) => x.url).filter(Boolean).slice(0, 3),
    event: t,
  };
}

class QqGateway {
  constructor({ appId, clientSecret, apiBase = 'https://api.sgroup.qq.com', tokenUrl = 'https://bots.qq.com/app/getAppAccessToken', intents = DEFAULT_INTENTS, shard = [0, 1], WebSocketImpl, http, onMessage, onStatus, log }) {
    Object.assign(this, {
      appId,
      clientSecret,
      apiBase,
      tokenUrl,
      intents,
      shard,
      // Resolution order: explicit injection (tests) → platform WebSocket
      // (Chromium renderer, WebView, Node ≥22) → optional `ws` (Electron's main
      // process runs Node 20, which has no global WebSocket).
      wsImpl: WebSocketImpl !== undefined ? WebSocketImpl : pickWs(),
      http,
      onMessage: onMessage || (() => {}),
      onStatus: onStatus || (() => {}),
      log: log || (() => {}),
    });
    this.ws = null;
    this.seq = null;
    this.sessionId = null;
    this.token = null;
    this.tokenExp = 0;
    this.timer = null;
    this.retryTimer = null;
    this.stopped = false;
    this.state = 'idle';
    this.stats = { events: 0, msgs: 0, heartbeats: 0, reconnects: 0, lastAt: 0, lastError: '' };
  }

  async accessToken() {
    if (this.token && this.tokenExp > Date.now() + 120000) return this.token;
    const r = await this.http(this.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId: this.appId, clientSecret: this.clientSecret }),
      retries: 1,
    });
    const tok = r.json && (r.json.access_token || (r.json.data && r.json.data.access_token));
    if (!tok) {
      const err = new Error((r.json && (r.json.message || r.json.error_description)) || `token http ${r.status}`);
      err.code = r.json && (r.json.code || r.json.error_code);
      throw err;
    }
    this.token = tok;
    this.tokenExp = Date.now() + Number((r.json && r.json.expires_in) || 1800) * 1000;
    return tok;
  }

  async gatewayUrl() {
    const tok = await this.accessToken();
    const r = await this.http(`${this.apiBase}/gateway/bot`, { headers: { authorization: `QQBot ${tok}` }, retries: 1 });
    const url = r.json && r.json.url;
    if (!url) {
      const err = new Error((r.json && r.json.message) || `gateway http ${r.status}`);
      err.code = r.json && r.json.code;
      throw err;
    }
    if (r.json.shards && r.json.shards > 1) this.shard = [this.shard[0], r.json.shards];
    return url;
  }

  async start() {
    // config errors first: otherwise a missing socket hides "you forgot the AppID"
    if (!this.appId || !this.clientSecret) {
      this.state = 'unconfigured';
      this.stats.lastError = '缺少 appId / clientSecret';
      this.onStatus({ state: 'unconfigured', error: this.stats.lastError });
      return { ok: false, error: this.stats.lastError };
    }
    if (!this.wsImpl) {
      this.state = 'unsupported';
      this.stats.lastError = 'no WebSocket implementation available';
      this.onStatus({ state: 'unsupported', error: this.stats.lastError });
      return { ok: false, error: this.stats.lastError };
    }
    try {
      this.state = 'connecting';
      const base = await this.gatewayUrl();
      const url = base.replace(/\/$/, '') + (base.includes('?') ? '&' : '?') + 'sn=' + encodeURIComponent('yachan-watch');
      this.state = 'opening';
      this.onStatus({ state: 'opening', url });
      const ws = new this.wsImpl(url);
      this.ws = ws;
      ws.onopen = () => {
        this.log('QQ gateway connected; sending identify');
      };
      ws.onmessage = (ev) => this.handleframe(String(typeof ev.data === 'string' ? ev.data : ''), ws);
      ws.onerror = () => {
        this.stats.lastError = 'socket error';
        this.onStatus({ state: 'error', error: 'socket error' });
      };
      ws.onclose = (e) => {
        this.stopHeartbeat();
        if (this.stopped) return;
        const code = e && (e.code ?? e._code);
        this.stats.reconnects++;
        // 4004 鉴权失败 / 4014 被踢出 → backoff harder
        const wait = code === 4004 ? 30000 : Math.min(30000, 2000 * this.stats.reconnects);
        this.state = 'retry';
        this.onStatus({ state: 'retry', code: code || 0, retryIn: wait });
        this.retryTimer = setTimeout(() => this.start().catch(() => {}), wait);
        if (this.retryTimer.unref) this.retryTimer.unref();
      };
      return { ok: true, url };
    } catch (e) {
      this.state = 'failed';
      this.stats.lastError = e.message;
      this.onStatus({ state: 'failed', error: e.message, code: e.code });
      return { ok: false, error: e.message, code: e.code };
    }
  }

  handleframe(raw, ws) {
    let pkt;
    try {
      pkt = JSON.parse(raw);
    } catch {
      return;
    }
    const { op, s, t, d } = pkt;
    if (typeof s === 'number') this.seq = s;
    if (op === OP.HELLO) {
      const interval = (d && d.heartbeat_interval) || 41250;
      this.identify(ws);
      this.startHeartbeat(ws, interval);
      return;
    }
    if (op === OP.DISPATCH) {
      if (t === 'READY') {
        this.sessionId = (d && d.session_id) || null;
        this.state = 'ready';
        this.onStatus({ state: 'ready', sessionId: this.sessionId, intents: this.intents });
        this.log(`QQ gateway READY (session ${String(this.sessionId).slice(0, 8)}...)`);
        return;
      }
      if (t === 'RESUMED') {
        this.state = 'ready';
        this.onStatus({ state: 'resumed' });
        return;
      }
      this.stats.events++;
      this.stats.lastAt = Date.now();
      if (MSG_EVENTS.includes(t) || LIVE_EVENTS.includes(t)) {
        const m = mapEvent(t, d);
        if (m) {
          this.stats.msgs++;
          this.onMessage(m);
        }
      }
      return;
    }
    if (op === OP.RECONNECT) {
      this.log('QQ gateway requested reconnection');
      try {
        ws.close(4000, 'reconnect');
      } catch {}
      return;
    }
    if (op === OP.INVALID_SESSION) {
      this.sessionId = null;
      this.seq = null;
      this.token = null;
    }
  }

  identify(ws) {
    if (this.sessionId && this.seq != null) {
      ws.send(JSON.stringify({ op: OP.RESUME, d: { token: this.token, session_id: this.sessionId, seq: this.seq } }));
      return;
    }
    ws.send(
      JSON.stringify({
        op: OP.IDENTIFY,
        d: { token: `QQBot ${this.token}`, intents: this.intents, shard: this.shard },
      })
    );
  }

  startHeartbeat(ws, interval) {
    this.stopHeartbeat();
    this.timer = setInterval(() => {
      try {
        ws.send(JSON.stringify({ op: OP.HEARTBEAT, d: this.seq }));
        this.stats.heartbeats++;
      } catch {
        /* socket gone; onclose handles retry */
      }
    }, Math.max(1000, interval)); // never faster than 1s (QQ sends ~41s)
    if (this.timer.unref) this.timer.unref();
  }

  stopHeartbeat() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  stop() {
    this.stopped = true;
    this.stopHeartbeat();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    try {
      this.ws && this.ws.close(1000, 'bye');
    } catch {}
    this.state = 'stopped';
    this.onStatus({ state: 'stopped' });
  }
}

module.exports = { QqGateway, INTENTS, DEFAULT_INTENTS, OP, MSG_EVENTS, mapEvent, cleanText };
