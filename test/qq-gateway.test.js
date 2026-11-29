'use strict';
/** QQ official-plantform gateway tests — handshake state machine, no real socket. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { QqGateway, DEFAULT_INTENTS, mapEvent, cleanText } = require('../src/core/qqGateway');
const { Manager } = require('../src/core/manager');
const CFG = require('../src/core/config');
const normalize = CFG.normalize;
const qqAdapter = require('../src/adapters/qqChannel');

class FakeWS {
  constructor(url) {
    this.url = url;
    this.sent = [];
    FakeWS.last = this;
    setTimeout(() => this.onopen && this.onopen(), 0);
  }
  send(str) {
    this.sent.push(str);
  }
  close(code) {
    this.closed = code || 1000;
    if (this.onclose) this.onclose({ code: this.closed });
  }
  emit(obj) {
    if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) });
  }
}

const httpStub = (routes) => async (url, opts = {}) => {
  for (const [k, v] of Object.entries(routes))
    if (url.includes(k)) return { ok: true, status: 200, text: '', json: typeof v === 'string' ? null : v, headers: {}, call: { url, opts } };
  return { ok: false, status: 404, text: '', json: null, headers: {} };
};

test('qq gateway: token -> /gateway/bot -> HELLO -> IDENTIFY -> READY', async () => {
  const calls = [];
  const http = async (url, opts = {}) => {
    calls.push({ url, auth: (opts.headers || {}).authorization, body: opts.body });
    if (url.includes('getAppAccessToken')) return { ok: true, status: 200, text: '', json: { access_token: 'AT123', expires_in: 3600 }, headers: {} };
    if (url.includes('/gateway/bot')) return { ok: true, status: 200, text: '', json: { url: 'wss://api.sgroup.qq.com/websocket', shards: 1 }, headers: {} };
    return { ok: false, status: 404, text: '', json: null, headers: {} };
  };
  const states = [];
  const g = new QqGateway({ appId: '100', clientSecret: 'sec', http, WebSocketImpl: FakeWS, onStatus: (s) => states.push(s.state), log: () => {} });
  const r = await g.start();
  assert.equal(r.ok, true);
  assert.equal(calls[0].url, 'https://bots.qq.com/app/getAppAccessToken');
  assert.deepEqual(JSON.parse(calls[0].body), { appId: '100', clientSecret: 'sec' });
  assert.equal(calls[1].auth, 'QQBot AT123', 'QQ uses the QQBot authorization scheme (a plain Bearer/Bot header is rejected)');

  const ws = FakeWS.last;
  ws.emit({ op: 10, d: { heartbeat_interval: 41250 } });
  const id = JSON.parse(ws.sent[0]);
  assert.equal(id.op, 2);
  assert.equal(id.d.token, 'QQBot AT123');
  assert.equal(id.d.intents, DEFAULT_INTENTS);
  assert.deepEqual(id.d.shard, [0, 1]);

  ws.emit({ op: 0, t: 'READY', s: 1, d: { session_id: 'SESS-1' } });
  assert.equal(g.state, 'ready');
  assert.equal(g.sessionId, 'SESS-1');
  assert.ok(states.includes('opening') && states.includes('ready'));
  g.stop();
});

test('qq gateway: message dispatches map to feed items, others are ignored', async () => {
  const msgs = [];
  const http = httpStub({ getAppAccessToken: { access_token: 'AT', expires_in: 60 }, 'gateway/bot': { url: 'wss://x/websocket' } });
  const g = new QqGateway({ appId: '1', clientSecret: '2', http, WebSocketImpl: FakeWS, onMessage: (m) => msgs.push(m), log: () => {} });
  await g.start();
  const ws = FakeWS.last;
  ws.emit({ op: 10, d: { heartbeat_interval: 45000 } });
  ws.emit({ op: 0, t: 'READY', s: 1, d: { session_id: 'S' } });
  ws.emit({
    op: 0,
    t: 'GUILD_MSG_CREATE',
    s: 2,
    d: { id: 'X1', content: '<at uid="1">卡诺娅Kanoa</at>已经开播啦<face id=1></face>', channel_id: 'c9', guild_id: 'g9', timestamp: '2026-11-27T13:00:00+08:00', member: { nick: '通知机器人' } },
  });
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].text, '卡诺娅Kanoa 已经开播啦', 'QQ inline markup stripped');
  assert.equal(msgs[0].kind, 'live');
  assert.equal(msgs[0].channelId, 'c9');
  assert.equal(msgs[0].author, '通知机器人');
  assert.equal(g.seq, 2, 'seq tracked for heartbeat and resume');

  ws.emit({ op: 0, t: 'GUILD_MEMBER_ADD', s: 3, d: { id: 'ignored' } });
  assert.equal(msgs.length, 1);
  assert.equal(g.stats.events, 2);
  ws.emit({ op: 1 }); // heartbeat ack has no t
  assert.equal(msgs.length, 1);
  g.stop();
});

test('qq gateway: heartbeat carries seq; RECONNECT and close trigger resume path', async () => {
  const http = httpStub({ getAppAccessToken: { access_token: 'AT', expires_in: 60 }, 'gateway/bot': { url: 'wss://x/websocket' } });
  const g = new QqGateway({ appId: '1', clientSecret: '2', http, WebSocketImpl: FakeWS, log: () => {} });
  await g.start();
  const ws = FakeWS.last;
  ws.emit({ op: 10, d: { heartbeat_interval: 5000 } });
  ws.emit({ op: 0, t: 'READY', s: 7, d: { session_id: 'SES' } });
  ws.emit({ op: 0, t: 'AT_MESSAGE_CREATE', s: 8, d: { id: 'a', content: 'hi', channel_id: 'c', author: { username: 'u' }, timestamp: new Date().toISOString() } });
  g.startHeartbeat(ws, 20); // clamped to the 1s floor by design
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(ws.sent.filter((f) => JSON.parse(f).op === 1).length, 0, 'the interval floor means no heartbeat yet');
  g.startHeartbeat(ws, 1000);
  await new Promise((r) => setTimeout(r, 1150));
  const hb = JSON.parse(ws.sent[ws.sent.length - 1]);
  assert.equal(hb.op, 1);
  assert.equal(hb.d, 8, 'heartbeat sends the last seq');
  g.stopHeartbeat();

  assert.equal(ws.sent.filter((f) => JSON.parse(f).op === 2).length, 1, 'identify sent exactly once');
  assert.ok(ws.sent.some((f) => JSON.parse(f).op === 1), 'heartbeat sent');
  g.stop();
  assert.equal(g.state, 'stopped');

  // a fresh socket after RECONNECT must RESUME (session_id + seq), not re-identify
  const g2 = new QqGateway({ appId: '1', clientSecret: '2', http, WebSocketImpl: FakeWS, log: () => {} });
  g2.token = 'AT';
  g2.tokenExp = Date.now() + 60000;
  g2.sessionId = 'SES';
  g2.seq = 8;
  await g2.start();
  const ws3 = FakeWS.last;
  ws3.emit({ op: 10, d: { heartbeat_interval: 45000 } });
  const pkt = JSON.parse(ws3.sent[0]);
  assert.equal(pkt.op, 6, 'RESUME op');
  assert.equal(pkt.d.session_id, 'SES');
  assert.equal(pkt.d.seq, 8);
  g2.stop();
});

test('qq gateway: failures are reported, not thrown', async () => {
  const noCreds = new QqGateway({ appId: '', clientSecret: '', http: httpStub({}), WebSocketImpl: FakeWS, log: () => {} });
  const a = await noCreds.start();
  assert.equal(a.ok, false);
  assert.match(a.error, /appId/);

  const badToken = new QqGateway({
    appId: 'x',
    clientSecret: 'y',
    http: async () => ({ ok: true, status: 200, text: '', json: { message: 'appid invalid', code: 100007 }, headers: {} }),
    WebSocketImpl: FakeWS,
    log: () => {},
  });
  const b = await badToken.start();
  assert.equal(b.ok, false);
  assert.equal(b.code, 100007);
  assert.equal(badToken.state, 'failed');

  const noWs = new QqGateway({ appId: '1', clientSecret: '2', http: httpStub({}), WebSocketImpl: null, log: () => {} }); // null = platform has no socket
  const c = await noWs.start();
  assert.equal(c.ok, false);
  assert.match(noWs.stats.lastError, /WebSocket/);
});

test('qq gateway: cleaned text keeps content, drops markup', () => {
  assert.equal(cleanText('<at user_id="2">某某</at> 晚上8点直播'), '某某 晚上8点直播');
  assert.equal(cleanText('<img subscore=1 url="x"/>开好局了'), '开好局了');
  assert.equal(cleanText('   '), '');
  assert.equal(cleanText(null), '');
});

test('manager: gateway events ingest as qq items routed by channel id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  m.settings.qq.accounts = [
    { key: 'qq-yahchan', label: 'やーちゃん · QQ 频道', talent: 'yahchan', channelId: 'chan-a' },
    { key: 'qq-kanoa', label: '卡诺娅Kanoa · QQ 频道', talent: 'kanoa', channelId: 'chan-b' },
  ];
  const evt = mapEvent('AT_MESSAGE_CREATE', {
    id: 'GW1',
    content: 'やーちゃん 开播了',
    channel_id: 'chan-a',
    guild_id: 'g7',
    timestamp: new Date().toISOString(),
    author: { username: 'やーちゃん' },
  });
  const it = m.ingestGateway(evt);
  assert.equal(it.accountLabel, 'やーちゃん · QQ 频道', 'matched by channel id');
  assert.equal(it.talent, 'yahchan');
  assert.equal(it.kind, 'live_start');
  assert.equal(m.feed({ source: 'qq' })[0].text, 'やーちゃん 开播了');

  const other = m.ingestGateway(mapEvent('GUILD_MSG_CREATE', { id: 'GW2', content: '今晚打游戏', channel_id: 'chan-b', guild_id: 'g8', timestamp: new Date().toISOString(), member: { nick: 'gal' } }));
  assert.equal(other.accountLabel, '卡诺娅Kanoa · QQ 频道');
  assert.equal(other.kind, 'post');
  assert.equal(other.url, 'https://pd.qq.com/s/g8/chan-b');
  const unknown = m.ingestGateway(mapEvent('GUILD_MSG_CREATE', { id: 'GW3', content: '未知频道', channel_id: 'zz', timestamp: new Date().toISOString() }));
  assert.equal(unknown.talent, 'yahchan', 'unknown channel falls back to the first row');
  assert.equal(m.feed({ source: 'qq' }).length, 3);
});

test('qq gateway: credential problems are reported before the socket check, and QQ errors pass through', async () => {
  const http = async (url, opts = {}) => {
    if (url.includes('getAppAccessToken'))
      return { ok: true, status: 200, text: '', json: { message: '机器人不存在', code: 10004 }, headers: {} };
    return { ok: false, status: 404, text: '', json: null, headers: {} };
  };
  const noCreds = new QqGateway({ appId: '', clientSecret: '', http, WebSocketImpl: null, log: () => {} });
  const a = await noCreds.start();
  assert.match(a.error, /appId/, 'missing config beats "no socket" so the user sees the real fix');

  const noSocket = new QqGateway({ appId: '1', clientSecret: '2', http, WebSocketImpl: null, log: () => {} });
  const b = await noSocket.start();
  assert.equal(b.error, 'no WebSocket implementation available');
  assert.equal(noSocket.state, 'unsupported');

  const rejected = new QqGateway({ appId: '1234567890', clientSecret: 'wrong', http, WebSocketImpl: FakeWS, log: () => {} });
  const c = await rejected.start();
  assert.equal(c.ok, false);
  assert.equal(c.error, '机器人不存在');
  assert.equal(c.code, 10004, 'QQ error code forwarded for the diagnostics panel');
});

test('qq adapter: rest-mode hint maps QQ error codes to advice', async () => {
  const qq = require('../src/adapters/qqChannel');
  const mk = (json) => async () => ({ ok: false, status: 401, text: JSON.stringify(json), json, headers: {} });
  const ctx = (http) => ({
    source: 'qq',
    cfg: { ...require('../src/core/config').DEFAULTS.qq, mode: 'bot', botAppId: '1', botSecret: '2', accounts: [{ key: 'k', label: 'L', talent: 'k' }] },
    account: { key: 'k', label: 'L' },
    state: {},
    http,
    log: () => {},
  });
  const t = await qq.check(ctx(mk({ message: 'AccessToken无效或过期', code: 11244 })));
  assert.equal(t.ok, false);
  assert.match(t.hint, /AppID|AppSecret/);
  const perm = await qq.check(ctx(mk({ message: '没有权限', code: 11252 })));
  assert.match(perm.hint, /消息权限|权限/);
});

test('qq adapter: gateway mode reflects the live connection state', async () => {
  const qq = require('../src/adapters/qqChannel');
  const base = { ...require('../src/core/config').DEFAULTS.qq, mode: 'gateway' };
  const r1 = await qq.check({ source: 'qq', cfg: { ...base, account: {} }, account: { key: 'k' }, state: {}, http: async () => { throw new Error('unused'); }, log: () => {}, gateway: null });
  assert.equal(r1.ok, false);
  assert.match(r1.detail, /未启动/);
  const r2 = await qq.check({ source: 'qq', cfg: { ...base, account: {} }, account: { key: 'k' }, state: {}, http: async () => { throw new Error('unused'); }, log: () => {}, gateway: { state: 'ready', stats: { events: 12, msgs: 5, lastAt: Date.now() } } });
  assert.equal(r2.ok, true);
  assert.match(r2.detail, /事件 12 \/ 消息 5/);
  assert.equal(r2.push, true);
  const r3 = await qq.check({ source: 'qq', cfg: { ...base, account: {} }, account: { key: 'k' }, state: {}, http: async () => { throw new Error('unused'); }, log: () => {}, gateway: { state: 'failed', error: '机器人不存在' } });
  assert.equal(r3.ok, false);
  assert.match(r3.detail, /机器人不存在/);
  assert.match(r3.hint, /已加入该频道|消息权限/);
});

test('qq gateway: full handshake against a real WebSocket server', async (t) => {
  let WebSocketServer, WebSocket;
  try {
    ({ WebSocketServer, WebSocket } = require('ws'));
  } catch {
    t.skip('ws not installed');
    return;
  }
  const http = async (url) =>
    url.includes('getAppAccessToken')
      ? { ok: true, status: 200, text: '', json: { access_token: 'REAL-ISH', expires_in: 3600 }, headers: {} }
      : url.includes('/gateway/bot')
      ? { ok: true, status: 200, text: '', json: { url: 'ws://127.0.0.1:PORT', shards: 1 }, headers: {} }
      : { ok: false, status: 404, text: '', json: null, headers: {} };

  const seen = [];
  const got = [];
  const msgs = [];
  const server = new WebSocketServer({ port: 0 });
  await new Promise((r) => server.on('listening', r));
  const port = server.address().port;
  const httpWithPort = async (url, o) => {
    const r = await http(url, o);
    if (r.json && r.json.url) r.json.url = `ws://127.0.0.1:${port}/websocket`;
    return r;
  };

  let hbSent = false;
  const closed = new Promise((r) => server.on('close', r));
  server.on('connection', (sock) => {
    sock.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 1200 } })); // HELLO
    sock.on('message', (raw) => {
      const pkt = JSON.parse(raw.toString());
      seen.push(pkt);
      if (pkt.op === 2) {
        sock.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { version: 1, session_id: 'S-REAL', user: { id: 'bot' }, sharded: false } }));
        setTimeout(() => {
          sock.send(
            JSON.stringify({
              op: 0,
              t: 'GUILD_MSG_CREATE',
              s: 2,
              d: { id: 'REAL1', content: '<at uid="9">やーちゃん</at> 现在开播', channel_id: 'chan-a', guild_id: 'g1', timestamp: new Date().toISOString(), member: { nick: '主播通知' } },
            })
          );
        }, 40);
      }
      if (pkt.op === 1) {
        hbSent = true;
        got.push(pkt);
        sock.send(JSON.stringify({ op: 1 })); // heartbeat ack
      }
    });
  });

  const g = new QqGateway({
    appId: '100',
    clientSecret: 'sec',
    http: httpWithPort,
    WebSocketImpl: WebSocket,
    onMessage: (m) => msgs.push(m),
    log: () => {},
  });
  const r = await g.start();
  assert.equal(r.ok, true, 'connected to the mock gateway');

  await new Promise((res) => setTimeout(res, 1800));

  const identify = seen.find((p) => p.op === 2);
  assert.ok(identify, 'IDENTIFY sent over the wire');
  assert.equal(identify.d.token, 'QQBot REAL-ISH');
  assert.deepEqual(identify.d.shard, [0, 1]);
  assert.equal(g.sessionId, 'S-REAL');
  assert.equal(g.state, 'ready');
  assert.equal(msgs.length, 1, 'channel message arrived as a feed event');
  assert.equal(msgs[0].text, 'やーちゃん 现在开播');
  assert.equal(msgs[0].kind, 'live');
  assert.ok(hbSent, 'heartbeat sent on the negotiated interval');
  assert.equal(got.length && got[0].d, 2, 'heartbeat carried the latest seq');

  g.stop();
  server.close();
  await closed;
});

/* --------------------- QQ via your own web session -------------------- */
test('qq session mode: scrapes the logged-in 频道 page into feed items', async () => {
  const qq = require('../src/adapters/qqChannel');
  const cfg = { ...require('../src/core/config').DEFAULTS.qq, mode: 'session' };
  const acc = { key: 'qq-kanoa', label: '卡诺娅Kanoa · QQ 频道', talent: 'kanoa' };
  const browser = {
    available: true,
    read: async (url, o) => ({
      out: [
        { id: 'm1', text: '<p>已经开播啦，速来</p>', author: '卡诺娅Kanoa', time: '2026-11-27T13:00:00Z', images: ['https://p.qpic.cn/a.jpg'] },
        { id: '', text: '今晚 21:00 打蓝色星原', author: '小助手', time: '2026-11-27T12:00:00Z', images: [] },
      ],
      url: 'https://pd.qq.com/aio/',
      title: 'QQ 频道',
      needLogin: false,
      bodySample: '频道列表',
      classes: ['msg-item', 'feed-list'],
    }),
  };
  const r = await qq.check({ source: 'qq', cfg: { ...cfg, account: acc }, account: acc, state: {}, http: async () => { throw new Error('unused'); }, log: () => {}, browser });
  assert.equal(r.ok, true);
  assert.equal(r.strategy, 'session');
  assert.equal(r.items.length, 2);
  assert.equal(r.items[0].kind, 'live_start', '开播 detected');
  assert.equal(r.items[0].accountLabel, '卡诺娅Kanoa · QQ 频道');
  assert.equal(r.items[0].talent, 'kanoa');
  assert.equal(r.items[0].text, '已经开播啦，速来', 'html stripped');
  assert.deepEqual(r.items[0].images, ['https://p.qpic.cn/a.jpg']);
  assert.match(r.items[1].id, /^qq:qq-kanoa:s:/, 'synthetic id is stable per account+text');

  // not logged in -> actionable hint, no crash
  const anon = { available: true, read: async () => ({ out: [], needLogin: true, bodySample: '请先扫码登录', title: '登录', url: 'https://pd.qq.com/aio/', classes: [] }) };
  const r2 = await qq.check({ source: 'qq', cfg: { ...cfg, account: acc }, account: acc, state: {}, http: async () => { throw new Error('x'); }, log: () => {}, browser: anon });
  assert.equal(r2.ok, false);
  assert.match(r2.hint, /扫码|登录/);

  // loaded but selectors missed -> report a DOM sample so they can be extended
  const weird = { available: true, read: async () => ({ out: [], needLogin: false, title: 'QQ 频道', url: 'u', bodySample: '看得到内容但类名不同', classes: ['xyz-msg-row'] }) };
  const r3 = await qq.check({ source: 'qq', cfg: { ...cfg, account: acc }, account: acc, state: {}, http: async () => { throw new Error('x'); }, log: () => {}, browser: weird });
  assert.equal(r3.ok, false);
  assert.match(r3.hint, /选择器/);
  assert.match(r3.hint, /xyz-msg-row/);

  // no browser at all (headless/webview) -> clear message
  const r4 = await qq.check({ source: 'qq', cfg: { ...cfg, account: acc }, account: acc, state: {}, http: async () => { throw new Error('x'); }, log: () => {}, browser: { available: false } });
  assert.equal(r4.ok, false);
  assert.match(r4.detail, /不可用/);
});

test('manager: status is marked in-flight during a slow pass and cleared after', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Manager } = require('../src/core/manager');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  const qq = m.adapter('qq');
  const orig = qq.check;
  let seenRunning = null;
  qq.check = async (ctx) => {
    seenRunning = m.statuses.qq.running;
    await new Promise((r) => setTimeout(r, 120));
    return { items: [], ok: true, detail: 'slow ok', strategy: 'session' };
  };
  const p2 = m.check('qq');
  assert.equal(m.statuses.qq.running, true, 'flag set while running');
  await p2;
  qq.check = orig;
  assert.equal(m.statuses.qq.running, false, 'flag cleared when done');
  assert.equal(seenRunning, true);
  assert.match(m.statuses.qq.detail, /slow ok/);
});

/* --------------------- QQ local capture (no API) --------------------- */
test('clipboard capture: routes by group name, flags live, filters noise', () => {
  const { interpretClipboard, routeClipboard, matchWordsOf } = require('../src/core/qqClip');
  const rules = { keywords: ['ya酱笑声护理协会', '卡诺娅储备军大本营', '卡诺娅kanoa', 'やーちゃん'], ignore: ['密码'] };
  const grp = interpretClipboard('Ya酱笑声护理协会\n絕贊绝望中！：这首稳了', rules);
  assert.equal(grp.accept, true);
  assert.equal(grp.group, '', 'first line is treated as the sender prefix, not a 【】 group tag');
  assert.equal(grp.group, '');
  assert.equal(grp.text.includes('这首稳了'), true, 'body kept');
  const live = interpretClipboard('卡诺娅Kanoa：已经开播啦，速来 21:04', rules);
  assert.equal(live.accept, true);
  assert.equal(live.live, true, '开播 → live');
  assert.equal(interpretClipboard('https://example.com/x.png', rules).reason, 'url/number only');
  assert.equal(interpretClipboard('我的密码是 abc', rules).reason.indexOf('ignored'), 0);
  assert.equal(interpretClipboard('随便一个没在名单里的群消息内容', rules).reason, 'no keyword');
  // an all-CJK sentence must not be mistaken for punctuation noise (JS \W is not unicode-aware)
  assert.equal(interpretClipboard('今晚打蓝色星原，直播间见', { ...rules, requireKeyword: false }).accept, true);
  const short = interpretClipboard('嗯', rules);
  assert.equal(short.accept, false);
  assert.equal(short.reason, 'too short');
});

test('clipboard routing: group names win over the first talent', () => {
  const { interpretClipboard, routeClipboard } = require('../src/core/qqClip');
  const talents = [
    { key: 'yahchan', name: 'やーちゃん', biliUid: 1377545740, qqGroups: ['Ya酱笑声护理协会'] },
    { key: 'kanoa', name: '卡诺娅Kanoa', biliUid: 688053738, qqGroups: ['卡诺娅储备军大本营'] },
  ];
  const accounts = [
    { key: 'qq-yahchan', talent: 'yahchan', label: 'やーちゃん · QQ 消息' },
    { key: 'qq-kanoa', talent: 'kanoa', label: '卡诺娅Kanoa · QQ 消息' },
  ];
  const a = routeClipboard(talents, accounts, interpretClipboard('卡诺娅储备军大本营\n冥月：白给的十连', { requireKeyword: false }));
  assert.equal(a.talent, 'kanoa');
  const b = routeClipboard(talents, accounts, interpretClipboard('Ya酱笑声护理协会\n某人：开播了', { requireKeyword: false }));
  assert.equal(b.talent, 'yahchan');
});

test('manager: ingestClipboard end-to-end with talent groups', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const m = new Manager({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'yw-')), browser: { available: false }, onEvent: () => {} });
  m.settings.talents[0].qqGroups = ['Ya酱笑声护理协会'];
  m.settings.talents[1].qqGroups = ['卡诺娅储备军大本营'];
  const keep = m.ingestClipboard('卡诺娅储备军大本营\n主播：现在开播了');
  assert.equal(keep.accept, true);
  assert.equal(keep.account, '卡诺娅Kanoa · QQ 频道');
  assert.equal(keep.item.kind, 'live_start');
  const dupe = m.ingestClipboard('卡诺娅储备军大本营\n主播：现在开播了');
  assert.equal(dupe.reason, 'duplicate');
  const miss = m.ingestClipboard('陌生群名\n某人：随便聊天');
  assert.equal(miss.accept, false);
  assert.match(miss.reason, /no keyword/);
  assert.equal(m.feed({ source: 'qq' }).length, 1, 'history stays quiet: one item, no duplicates');
  const r = m.adapter('qq').check;
});

test('qq adapter: clipboard and session modes report their own state', async () => {
  const qq = qqAdapter;
  const base = { ...CFG.DEFAULTS.qq, account: {} };
  const acc = acc2();
  function acc2() { return { key: 'qq-yahchan', label: 'やーちゃん · QQ 消息', talent: 'yahchan' }; }
  const run = await qq.check({ source: 'qq', cfg: { ...base, mode: 'clipboard', account: acc }, account: acc, state: { clip: { lastAt: Date.now(), lastText: '刚刚那条' } }, http: async () => { throw new Error('x'); }, log: () => {}, clip: { running: true, pollMs: 1200 } });
  assert.match(run.detail, /剪贴板捕获中 · 每 1200ms/);
  assert.equal(run.strategy, 'clipboard');
  assert.equal(run.push, true);
  const off = await qq.check({ source: 'qq', cfg: { ...base, mode: 'clipboard', account: acc }, account: acc, state: {}, http: async () => { throw new Error('x'); }, log: () => {}, clip: { running: false } });
  assert.equal(off.ok, false);
});

test('clipboard: unknown groups become adoptable candidates, never silent drops', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Manager } = require('../src/core/manager');
  const ev = [];
  const m = new Manager({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'yw-')), browser: { available: false }, onEvent: (k, p) => ev.push([k, p]) });
  const miss = m.ingestClipboard('新人酱后援会\n某人：今晚nine点开播');
  assert.equal(miss.accept, false);
  assert.equal(miss.candidate, true, 'looks like a chat line → parked as a candidate');
  assert.equal(m.clipCandidates.length, 1);
  assert.equal(m.clipCandidates[0].guess, '新人酱后援会');
  assert.ok(ev.some(([k]) => k === 'clip:candidate'), 'UI is told');
  const noise = m.ingestClipboard('https://example.com/only-a-link');
  assert.equal(noise.candidate, false, 'pure noise is not parked as a candidate');
  assert.equal(m.clipCandidates.length, 1);

  const adopt = m.adoptClipCandidate(0, 'kanoa');
  assert.equal(adopt.ok, true);
  assert.equal(adopt.group, '新人酱后援会');
  assert.equal(adopt.ingested, true, 'the parked line is now ingested');
  const kanoa = m.settings.talents.find((t) => t.key === 'kanoa');
  assert.deepEqual(kanoa.qqGroups, ['新人酱后援会']);
  // and the same copy afterwards is accepted straight away
  const again = m.ingestClipboard('新人酱后援会\n某人：换了个新内容');
  assert.equal(again.accept, true);
  assert.equal(again.account, '卡诺娅Kanoa · QQ 频道');
  assert.equal(m.clipCandidates.length, 0);

  // the derived account rows must carry the adopted group among their match words
  const norm = normalize({ talents: m.settings.talents });
  const acc = norm.qq.accounts.find((a) => a.talent === 'kanoa');
  assert.ok(Array.isArray(acc.match), 'derived account exposes match words');
  assert.ok(acc.match.includes('新人酱后援会'), `group among match words: ${JSON.stringify(acc.match)}`);
  assert.ok(acc.match.includes('688053738'), 'uid also routes messages');
});

test('Windows QQ bridge launcher validates settings; bridge handles routed UTF-8 payloads', { skip: process.platform !== 'win32' }, async () => {
  const { promisify } = require('util');
  const execFile = promisify(require('child_process').execFile);
  const { QqBridge } = require('../src/main/qqBridge');
  const received = [];
  const bridge = new QqBridge({ token: 'fixture-secret', onMessage: (m) => received.push(m) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-qq-launcher-'));
  const settingsPath = path.join(dir, 'settings.json');
  const launcher = path.join(__dirname, '..', 'scripts', 'qq-watch-bridge.ps1');
  const captureLauncher = path.join(dir, 'qq-watch-bridge.ps1');
  fs.copyFileSync(launcher, captureLauncher);
  fs.writeFileSync(path.join(dir, 'qq-watch-uia.ps1'), `
    param([string]$Endpoint, [string]$Token, [string]$Account, [object[]]$WindowRoutes, [switch]$DryRun, [switch]$ListTypes, [switch]$ListWindows)
    if ($ListWindows) {
      [pscustomobject]@{Handle=101;Title='First chat'}
      [pscustomobject]@{Handle=202;Title='Second chat'}
      exit 0
    }
    if ($Token -ne 'fixture-secret') { throw 'The saved token was not passed to capture.' }
    Write-Output ("Capture wiring: $Endpoint $Account")
    foreach ($route in $WindowRoutes) { Write-Output ("Route $($route.Handle):$($route.Account)") }
    exit 0
  `);
  const cfg = { enabled: true, mode: 'bridge', bridgePort: 8789, bridgeToken: 'fixture-secret',
    accounts: [{ key: 'qq-person', talent: 'person', enabled: true }] };
  const save = (patch = {}) => fs.writeFileSync(settingsPath, JSON.stringify({ qq: { ...cfg, ...patch } }));
  const request = async (method, url, body = '', headers = {}) => {
    const req = Object.assign(require('stream').Readable.from([Buffer.from(body, 'utf8')]), { method, url, headers });
    const result = {};
    await bridge.handle(req, {
      writeHead(status) { result.status = status; return this; },
      end(text) { result.json = JSON.parse(text); },
    });
    return result;
  };
  const quote = (s) => "'" + s.replace(/'/g, "''") + "'";
  // Loopback requests cannot reach the Node listener in the tool sandbox.
  // Stub only the health response; run the actual PowerShell settings validation.
  const run = (account = 'person', capture = false, multi = false) => execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `
    function Invoke-RestMethod { return @{ok=$true;service='yachan-watch-qq-bridge'} }
    $global:choices = New-Object System.Collections.Queue
    $global:choices.Enqueue('1'); $global:choices.Enqueue('2')
    function Read-Host { return $global:choices.Dequeue() }
    & ${quote(capture ? captureLauncher : launcher)} -SettingsPath ${quote(settingsPath)} ${multi ? '-MultiWindow' : (capture ? '-WindowHandle 101' : '-CheckOnly') + ' -Account ' + quote(account)}
  `], { timeout: 15000 });
  try {
    const health = await request('GET', '/ping');
    assert.equal(health.json.service, 'yachan-watch-qq-bridge');
    save();
    const result = await run();
    assert.match(result.stdout, /setup verified/);
    assert.ok(!result.stdout.includes(cfg.bridgeToken), 'the saved secret must not appear in output');
    assert.equal(received.length, 0, 'preflight must not capture or push chat text');
    const capture = await run('person', true);
    assert.match(capture.stdout, /Capture wiring: http:\/\/127\.0\.0\.1:8789\/qq qq-person/);
    assert.match(capture.stdout, /Route 101:qq-person/);
    assert.ok(!capture.stdout.includes(cfg.bridgeToken));
    save({ accounts: [...cfg.accounts, { key: 'qq-other', talent: 'other', enabled: true }] });
    const multi = await run('', true, true);
    assert.match(multi.stdout, /Route 101:qq-person/);
    assert.match(multi.stdout, /Route 202:qq-other/);
    save({ mode: 'clipboard' });
    await assert.rejects(run(), (e) => /select Local push bridge/.test(e.stdout));
    save();
    await assert.rejects(run('unknown'), (e) => /exactly one enabled QQ account/.test(e.stdout));
    save({ bridgePort: 70000 });
    await assert.rejects(run(), (e) => /between 1 and 65535/.test(e.stdout));
    const rejected = await request('POST', '/qq', '123 34 116 101 120 116 34',
      { 'content-type': 'application/json; charset=utf-8', 'x-hook-token': cfg.bridgeToken });
    assert.equal(rejected.status, 400);
    assert.equal(received.length, 0, 'byte-number text must not become a raw chat message');
    const response = await request('POST', '/qq',
      JSON.stringify({ text: '桥接消息', user: 'Fixture', account: 'qq-person', channel: 'qq-uia' }),
      { 'content-type': 'application/json', 'x-hook-token': cfg.bridgeToken });
    assert.equal(response.status, 200);
    assert.equal(received[0].text, '桥接消息');
    assert.equal(received[0].account, 'qq-person');
    const plain = await request('POST', '/qq', 'Legacy plain-text message',
      { 'content-type': 'text/plain', 'x-hook-token': cfg.bridgeToken });
    assert.equal(plain.status, 200);
    assert.equal(received[1].text, 'Legacy plain-text message', 'explicit plain-text forwarding remains supported');
  } finally {
    bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows UIA capture retries failed UTF-8 uploads and routes identical text by window', { skip: process.platform !== 'win32' }, async () => {
  const { promisify } = require('util');
  const execFile = promisify(require('child_process').execFile);
  const helper = path.join(__dirname, '..', 'scripts', 'qq-watch-uia.ps1').replace(/'/g, "''");
  const command = `
    $ErrorActionPreference = 'Stop'
    $source = Get-Content -LiteralPath '${helper}' -Raw -Encoding UTF8
    $ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$null, [ref]$null)
    $fn = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Out-JsonUtf8' }, $true)
    Invoke-Expression $fn.Extent.Text
    $OnlyKeywords = @(); $seen = @{}; $sent = 0; $passes = 0; $attempts = 0
    $LivePattern = 'now live'; $Account = 'qq-person'; $Token = 'fixture'; $Endpoint = 'http://127.0.0.1/qq'
    $DryRun = $false; $IntervalMs = 1
    function Get-QqWindows { return [pscustomobject]@{Name='Fixture'} }
    function Get-TextNodes { return [pscustomobject]@{Text='Visible message fixture';Type='Text'} }
    function Test-Noise { return $false }
    function Invoke-RestMethod {
      param([object]$Body)
      if ($Body -isnot [byte[]]) { throw 'Body must be a byte array, not a list of byte numbers' }
      $decoded = [System.Text.Encoding]::UTF8.GetString($Body) | ConvertFrom-Json
      $script:attempts++
      if ($script:routeMode) { $script:mapped += $decoded; return @{ok=$true} }
      if ($script:attempts -eq 1) { throw 'temporary fixture failure' }
      return @{ok=$true}
    }
    function Start-Sleep {
      $script:passes++
      if ($script:passes -eq 2) { throw 'fixture complete' }
    }
    try { Invoke-Expression $source.Substring($source.IndexOf('while ($true)')) }
    catch { if ($_.Exception.Message -ne 'fixture complete') { throw } }
    if ($attempts -ne 2 -or $sent -ne 1 -or $seen.Count -ne 1) { throw 'failed push was not retried' }
    Write-Output 'Retry verified'
    $seen = @{}; $sent = 0; $passes = 0; $attempts = 0; $mapped = @(); $routeMode = $true
    $WindowRoutes = @([pscustomobject]@{Handle=101;Account='qq-one'}, [pscustomobject]@{Handle=202;Account='qq-two'})
    function Get-QqWindows {
      return @([pscustomobject]@{Current=@{NativeWindowHandle=101}}, [pscustomobject]@{Current=@{NativeWindowHandle=202}})
    }
    try { Invoke-Expression $source.Substring($source.IndexOf('while ($true)')) }
    catch { if ($_.Exception.Message -ne 'fixture complete') { throw } }
    if ($mapped.Count -ne 2 -or $mapped[0].account -ne 'qq-one' -or $mapped[1].account -ne 'qq-two' -or
        $mapped[0].channel -ne 'qq-uia:101' -or $mapped[1].channel -ne 'qq-uia:202') { throw 'Window routing or deduplication failed' }
    Write-Output 'Window routes verified'
  `;
  const { stdout } = await execFile('powershell', ['-NoProfile', '-Command', command], { timeout: 15000 });
  assert.match(stdout, /Retry verified/);
  assert.match(stdout, /Window routes verified/);
});

test('Windows QQ helper uploads preserve UTF-8 bytes instead of enumerating them', { skip: process.platform !== 'win32' }, async () => {
  const { promisify } = require('util');
  const execFile = promisify(require('child_process').execFile);
  const scripts = ['qq-watch-uia.ps1', 'qq-watch-toast.ps1'].map((file) =>
    "'" + path.join(__dirname, '..', 'scripts', file).replace(/'/g, "''") + "'");
  const command = `
    $ErrorActionPreference = 'Stop'
    foreach ($file in @(${scripts.join(',')})) {
      $source = Get-Content -LiteralPath $file -Raw -Encoding UTF8
      $ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$null, [ref]$null)
      $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Out-JsonUtf8' }, $true)
      Invoke-Expression $fn.Extent.Text
      $text = [string][char]0x6865 + [char]0x63A5
      $bytes = Out-JsonUtf8 @{text=$text;user='Fixture';channel='chat'}
      if ($bytes -isnot [byte[]]) { throw 'UTF-8 byte array was enumerated into objects' }
      $decoded = [System.Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
      if ($decoded.text -ne $text) { throw 'Message text was corrupted' }
    }
    Write-Output 'Both UTF-8 uploads verified'
  `;
  const { stdout } = await execFile('powershell', ['-NoProfile', '-Command', command], { timeout: 15000 });
  assert.match(stdout, /Both UTF-8 uploads verified/);
});

test('shipped PowerShell helpers must stay ASCII-only (PS 5.1 reads BOM-less files as ANSI)', () => {
  const fs = require('fs'), path = require('path');
  for (const f of ['qq-watch-toast.ps1', 'qq-watch-uia.ps1']) {
    const buf = fs.readFileSync(path.join(__dirname, '..', 'scripts', f));
    const bad = [...buf].filter((b) => b > 127);
    assert.deepEqual(bad, [], `${f} contains ${bad.length} non-ASCII bytes -> mojibake/crash on Windows PowerShell 5.1`);
    const text = buf.toString('utf8');
    assert.equal(text.includes('\r\n'), true, `${f} should use CRLF line endings`);
    assert.ok(/\\u[0-9A-F]{4}/.test(text), `${f} encodes CJK as \\uXXXX escapes`);
    // the UTF-8 body guard: a string body would be Latin-1-encoded by PS 5.1
    assert.ok(text.includes('UTF8.GetBytes'), `${f} must POST UTF-8 bytes to preserve Chinese messages`);
    assert.ok(text.includes("charset=utf-8"), `${f} should declare the charset`);
  }
});

/* ---------- the app must not ingest its own UI text as a QQ message ---------- */

const { interpretClipboard } = require('../src/core/qqClip');

test('an account label copied out of this app is not a message', () => {
  for (const line of ['やーちゃん · QQ 频道', '卡诺娅Kanoa · B站动态', '棠果Anthea · 直播 1764823434', 'やーちゃん · 猫耳FM']) {
    const r = interpretClipboard(line, { minLen: 4, keywords: ['やーちゃん', '卡诺娅', '棠果'], requireKeyword: true });
    assert.equal(r.accept, false, `${line} must be rejected`);
    assert.match(r.reason, /label text/, `reason for ${line}: ${r.reason}`);
  }
});

test('a real QQ message mentioning the same talent is still accepted', () => {
  const r = interpretClipboard('やーちゃん：今晚21点直播蓝色星原，记得来！', { minLen: 4, keywords: ['やーちゃん'], requireKeyword: true });
  assert.equal(r.accept, true, r.reason);
  assert.equal(r.author, 'やーちゃん');
  assert.match(r.text, /今晚21点直播/);
});

test('manager refuses text it wrote to the clipboard itself', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Manager } = require('../src/core/manager');
  const m = new Manager({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'yw-clip-')), browser: { available: false }, onEvent: () => {} });
  m.settings.qq = { ...m.settings.qq, enabled: true, mode: 'clipboard', clipRequireKeyword: true };
  const own = 'やーちゃん · QQ 频道';
  assert.equal(m.ingestClipboard(own).accept, false, 'label-shaped text rejected even before self-copy tracking');
  const cmd = `curl -X POST http://127.0.0.1:8789/qq -H 'content-type: application/json' -d '{"text":"やーちゃん 開播啦","user":"やーちゃん"}'`;
  m.noteSelfCopy(cmd);
  assert.equal(m.isSelfCopy(cmd), true, 'tracked');
  const r = m.ingestClipboard(cmd);
  assert.equal(r.accept, false);
  assert.equal(r.reason, 'self-copy');
  assert.equal(m.items.filter((i) => i.source === 'qq').length, 0, 'nothing stored');
  fs.rmSync(m.store.dir, { recursive: true, force: true });
});

test('purgeSelfCaptured removes fakes that older builds stored', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Manager } = require('../src/core/manager');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-purge-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  m.items = [
    { id: 'qq:q:1', source: 'qq', accountId: 'q', accountLabel: 'やーちゃん · QQ 频道', kind: 'post', title: 'やーちゃん · QQ 频道', text: 'やーちゃん · QQ 频道', ts: Date.now(), url: '', extra: { via: 'clipboard' } },
    { id: 'qq:q:2', source: 'qq', accountId: 'q', accountLabel: 'やーちゃん · QQ 频道', kind: 'post', title: 'curl', text: `curl -X POST http://127.0.0.1:8789/qq -d '{"a":1}'`, ts: Date.now(), url: '', extra: { via: 'clipboard' } },
    { id: 'qq:q:3', source: 'qq', accountId: 'q', accountLabel: 'やーちゃん · QQ 频道', kind: 'post', title: '今晚', text: 'やーちゃん：今晚21点开播', ts: Date.now(), url: '', extra: { via: 'clipboard' } },
  ];
  m.state.seen = { 'qq:q:1': 1, 'qq:q:2': 1, 'qq:q:3': 1 };
  const r = m.purgeSelfCaptured();
  assert.equal(r.removed, 2, 'the label row and the curl example go, the real message stays');
  assert.equal(m.items.length, 1);
  assert.equal(m.items[0].id, 'qq:q:3');
  assert.ok(!m.state.seen['qq:q:1'], 'seen entry cleared so a future real copy is not swallowed');
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---- the toast echo loop: 「QQ号是空的，怎么有qq消息？」 ---- */

test('the app refuses text that its own notifications produced', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Manager } = require('../src/core/manager');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-echo2-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  m.settings.qq = { ...m.settings.qq, enabled: true, mode: 'bridge', accounts: [] };
  for (const echo of ['🐧 QQ 频道 · 卡诺娅Kanoa', '卡诺娅Kanoa · QQ 频道', '🔴 开播 · やーちゃん', '📝 B站动态 · 小小桃纸哟', 'QQ 频道 · 小小桃纸哟']) {
    const r = m.ingest({ text: echo, user: 'x', channel: 'qq-toast' });
    assert.equal(r.accept, false, `should block: ${echo}`);
    assert.equal(r.reason, 'self-echo');
  }
  assert.equal(m.items.filter((i) => i.source === 'qq').length, 0, 'nothing stored from echoes');
  // a genuine message still goes through and returns the stored item
  const ok = m.ingest({ text: '大家晚上好，今晚21点开始直播～', user: '卡诺娅Kanoa', channel: 'qq' });
  assert.ok(ok && ok.id, 'real message accepted');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('purgeSelfCaptured also removes stored toast echoes', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Manager } = require('../src/core/manager');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-echo3-'));
  const m = new Manager({ dir, browser: { available: false }, onEvent: () => {} });
  m.items = [
    { id: 'qq:a:1', source: 'qq', accountId: 'a', accountLabel: '卡诺娅Kanoa · QQ 频道', kind: 'post', title: '🐧 QQ 频道 · 卡诺娅Kanoa', text: '🐧 QQ 频道 · 卡诺娅Kanoa', ts: Date.now(), url: '', images: [], metrics: {}, extra: {}, read: true },
    { id: 'qq:a:2', source: 'qq', accountId: 'a', accountLabel: '卡诺娅Kanoa · QQ 频道', kind: 'post', title: '卡诺娅Kanoa', text: '今晚 21:00 见！', ts: Date.now(), url: '', images: [], metrics: {}, extra: {}, read: true },
  ];
  const r = m.purgeSelfCaptured();
  assert.equal(r.removed, 1, 'the echo goes, the real message stays');
  assert.equal(m.items.length, 1);
  assert.match(m.items[0].text, /今晚 21:00/);
  fs.rmSync(dir, { recursive: true, force: true });
});
