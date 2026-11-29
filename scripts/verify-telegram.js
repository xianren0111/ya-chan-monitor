'use strict';
/**
 * End-to-end proof for the Telegram bot without touching api.telegram.org:
 * a loopback mock of the Bot API drives the real Manager (hooks, alert routing,
 * offset persistence) over the real HTTP client.
 *
 * Run: node scripts/verify-telegram.js
 */
const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const { Manager } = require('../src/core/manager');
const { TelegramBot } = require('../src/core/telegram');

const received = [];
let queue = []; // pending updates the mock server will hand out
let failNext = 0;

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const m = String(req.url).split('/').pop();
    res.setHeader('content-type', 'application/json');
    if (m === 'sendMessage') {
      received.push(JSON.parse(body || '{}'));
      return res.end(JSON.stringify({ ok: true, result: { message_id: received.length } }));
    }
    if (m === 'getMe') return res.end(JSON.stringify({ ok: true, result: { id: 9, username: 'yachan_watch_mock', first_name: 'Ya-chan Watch' } }));
    if (m === 'getUpdates') {
      if (failNext) {
        failNext--;
        return res.end(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 1 } }));
      }
      const mine = queue;
      queue = [];
      return res.end(JSON.stringify({ ok: true, result: mine }));
    }
    res.end(JSON.stringify({ ok: false, description: 'unknown method ' + m }));
  });
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  const apiBase = `http://127.0.0.1:${port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-tg-'));
  const events = [];
  const manager = new Manager({ dir, browser: { available: false }, onEvent: (k, p) => events.push(k) });
  manager.settings.general.backfillDays = 7;
  manager.settings.forward = { enabled: false, provider: 'ntfy', telegramToken: 'MOCK', telegramChat: '4242' };
  manager.settings.telegram = { alerts: true, commands: true, urgentOnly: false, pollTimeout: 0, apiBase };

  const yt = require('../src/adapters/youtube');
  yt.check = async () => ({ items: [{ source: 'youtube', accountId: 'c', nativeId: 'vid-new', id: 'youtube:c:vid-new', kind: 'video', title: '远程同步带回来的视频', url: 'https://youtu.be/vid-new', ts: Date.now() - 3600e3, extra: {} }], ok: true });
  yt.loadOlder = async () => ({ items: [], hasMore: false });
  const others = ['twitter', 'bilibiliDynamic', 'bilibiliLive', 'qq', 'missevan'].map((n) => manager.adapter(n)).filter(Boolean);
  for (const ad of others) {
    ad.check = async () => ({ items: [], ok: true, detail: 'mock' });
    if ('loadOlder' in ad) ad.loadOlder = undefined;
  }
  manager.settings.twitter = { enabled: true, intervalMs: 0, accounts: [{ key: 't', label: 'T' }] };
  manager.settings.bilibiliDynamic = { enabled: true, intervalMs: 0, accounts: [{ key: 'b', label: 'B' }] };
  manager.settings.bilibiliLive = { enabled: true, intervalMs: 0, accounts: [{ key: 'l', label: 'L' }] };
  manager.settings.qq = { enabled: true, intervalMs: 0, accounts: [{ key: 'q', label: 'Q' }] };
  manager.settings.missevan = { enabled: true, intervalMs: 0, accounts: [{ key: 'm', label: 'M' }] };
  manager.settings.youtube = { enabled: true, intervalMs: 0, accounts: [{ key: 'c', label: 'C' }] };

  const bot = new TelegramBot({
    getConfig: () => manager.settings,
    state: manager.stateFor('telegram', 'bot'),
    log: (m) => manager.log(m, 'info'),
    hooks: {
      status: async () => '✓ 全部正常 (mock)',
      check: async (src) => {
        const r = await manager.check(src);
        return { newCount: (r.items || []).length, detail: '' };
      },
      resync: (src, days) => manager.resync(src, { days }),
      latest: async (n) => manager.feed({ limit: n }).map((i) => ({ title: i.title, url: i.url, source: i.source, when: new Date(i.ts).toISOString().slice(0, 16) })),
      mute: async () => ({ ok: true }),
    },
  });

  manager.forwarder = {
    get enabled() {
      return !!manager.settings.telegram.alerts;
    },
    send: (msg) => bot.send(`${msg.urgent ? '🚨' : '🔔'} ${msg.accountLabel || msg.source}\n${msg.title}\n\n${String(msg.text || '').slice(0, 500)}`, { link: msg.url }),
  };

  console.log(`MOCK telegram on ${apiBase}`);
  const me = await bot.getMe();
  console.log('getMe →', JSON.stringify(me));

  // 1) an alert routes through the bot
  const fresh = await manager.check('youtube');
  void fresh;
  manager.publish([{ source: 'youtube', accountId: 'c', nativeId: 'vid-alert', id: 'youtube:c:vid-alert', kind: 'video', title: '<测试> 提醒 & 链接', text: '正文', url: 'https://youtu.be/vid-alert', ts: Date.now(), live: true, extra: {} }].map((i) => i));
  await wait(200);
  console.log(`alert routed: ${received.length} message(s)`, received.length ? `text=${JSON.stringify(received[received.length - 1].text.slice(0, 46))}` : '');

  // 2) remote commands: /status, /sync 7, /latest, /id
  let uid = 100;
  const cmd = (text) => queue.push({ update_id: uid++, message: { text, from: { id: 42 }, chat: { id: '4242', type: 'private' } } });
  cmd('/help');
  cmd('/status');
  cmd('/sync 7');
  cmd('/latest 5');
  cmd('/id');
  for (let i = 0; i < 3; i++) await bot.pollOnce();
  const texts = received.map((r) => String(r.text).replace(/\s+/g, ' ').slice(0, 62));
  console.log('replies:');
  for (const t of texts) console.log('   ', t);
  console.log('offset persisted =', manager.stateFor('telegram', 'bot').offset, '| commands =', bot.status().stats.commands);

  // 3) 429 from the server is handled without spamming
  failNext = 1;
  const beforeCalls = bot.stats.failed;
  await bot.pollOnce();
  console.log('afterforced429 fatal =', JSON.stringify(bot.status().lastPollError || ''), 'failedDelta =', bot.stats.failed - beforeCalls);

  // 4) offset truly survives a restart (no command replay)
  const bot2 = new TelegramBot({ getConfig: () => manager.settings, state: manager.stateFor('telegram', 'bot'), log: () => {} });
  queue = [];
  await bot2.pollOnce();
  console.log(`resume: offset stays ${bot2.status().offset} (no replay), updates=${bot2.status().stats.updates}`);
  console.log('DONE feedRows=', manager.items.length, '| tg sends=', bot.status().stats.sent, '| events=', [...new Set(events)].join(','));
  fs.rmSync(dir, { recursive: true, force: true });
  server.close();
  process.exit(0);
});
