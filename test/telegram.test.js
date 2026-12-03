'use strict';
/** Telegram bot: transport handling, splitting, and the command layer. No network. */
const test = require('node:test');
const assert = require('node:assert');
const { TelegramBot, splitText, escHTML, LIMIT, alertCaption, CAPTION_LIMIT } = require('../src/core/telegram');
const { createMonitorCommands } = require('../src/core/monitorCommands');
const { Manager } = require('../src/core/manager');
const { WebStore } = require('../src/web/webStore');

function fake(opts = {}) {
  const calls = [];
  const http = async (url, o) => {
    const body = o.body ? JSON.parse(o.body) : {};
    calls.push({ url: String(url), method: o.method, body, timeoutMs: o.timeoutMs, retries: o.retries });
    const m = String(url).split('/').pop();
    const handler = (opts.routes || {})[m];
    if (handler) return handler(body, calls.length);
    if (opts.always) return opts.always(m, body);
    return { ok: true, status: 200, json: { ok: true, result: opts.result } };
  };
  const logs = [];
  const state = opts.state || {};
  const bot = new TelegramBot({
    http,
    state,
    getConfig: () => opts.config || { forward: { telegramToken: 'TOK', telegramChat: '111' }, telegram: { pollTimeout: 2, ...(opts.telegram || {}) } },
    log: (m, l) => logs.push([m, l]),
    hooks: opts.hooks || {},
  });
  return { bot, calls, logs, state };
}

test('Telegram monitor commands require an explicitly authorized chat and validate input', async () => {
  let changes = 0;
  const hooks = { monitors: {
    list: () => [{ source: 'twitter', key: 'name', selector: 'twitter:name', label: '<name>', link: 'https://x.com/name', enabled: true }],
    add: async () => { changes++; return { row: { name: '<name>' }, notes: [] }; },
    remove: () => { changes++; return { entry: { link: 'https://x.com/name' } }; },
  } };
  const update = (text, id = '111') => ({ message: { text, from: { id: 1 }, chat: { id, type: 'private' } } });
  const { bot } = fake({ hooks });
  assert.match(await bot.handleUpdate(update('/monitors')), /&lt;name&gt;/);
  assert.match(await bot.handleUpdate(update('/monitor_add https://x.com/name')), /已添加/);
  assert.match(await bot.handleUpdate(update('/monitor_remove twitter:name')), /已移除/);
  assert.match(await bot.handleUpdate(update('/monitor_remove')), /用法/);
  assert.match(await bot.handleUpdate(update('/monitor_remove twitter:name', '222')), /未授权/);
  assert.equal(changes, 2);
  const bootstrap = fake({ hooks, config: { forward: { telegramToken: 'TOK', telegramChat: '' }, telegram: { bootstrap: true } } }).bot;
  assert.match(await bootstrap.handleUpdate(update('/monitor_add https://x.com/name')), /请先/);
  assert.equal(changes, 2);
});

test('Telegram monitor menu uses buttons to add a link and confirm removal', async () => {
  let updates = [];
  let added = '';
  let removed = '';
  const entries = [{
    source: 'bilibiliLive', selector: `bilibiliLive:${'a'.repeat(100)}`,
    label: '主播', link: 'https://live.bilibili.com/123', enabled: true,
  }];
  const { bot, calls } = fake({
    routes: { getUpdates: () => ({ ok: true, status: 200, json: { ok: true, result: updates } }) },
    hooks: { monitors: {
      list: () => entries,
      add: async (link) => {
        if (!link.startsWith('https://')) return { error: '无效链接' };
        added = link;
        return { row: { name: '新人' } };
      },
      remove: (selector) => { removed = selector; return { entry: entries[0] }; },
    } },
  });
  let id = 0;
  const message = (text) => ({ update_id: ++id, message: { text, from: { id: 1 }, chat: { id: 111, type: 'private' } } });
  const callback = (data, user = 1, chat = 111) => ({
    update_id: ++id, callback_query: { id: String(id), data, from: { id: user }, message: { chat: { id: chat, type: 'private' } } },
  });
  const poll = async (update) => {
    updates = [update];
    await bot.pollOnce();
    return calls.filter((call) => call.url.endsWith('/sendMessage')).at(-1)?.body;
  };
  const button = (payload, label) => payload.reply_markup.inline_keyboard.flat().find((item) => item.text === label).callback_data;
  let reply = await poll(message('/manage'));
  assert.ok(calls.find((call) => call.url.endsWith('/getUpdates')).body.allowed_updates.includes('callback_query'));
  reply = await poll(callback(button(reply, '➕ 添加链接')));
  assert.match(reply.text, /发送.*链接/);
  reply = await poll(message('not a link'));
  assert.match(reply.text, /无效链接/);
  reply = await poll(message('https://x.com/new_user'));
  assert.equal(added, 'https://x.com/new_user');
  assert.match(reply.text, /已添加/);
  reply = await poll(message('/manage'));
  reply = await poll(callback(button(reply, '➖ 移除监控')));
  reply = await poll(callback(button(reply, 'Bilibili')));
  const select = reply.reply_markup.inline_keyboard[0][0];
  assert.ok(Buffer.byteLength(select.callback_data) <= 64);
  reply = await poll(callback(select.callback_data));
  assert.equal(removed, '');
  reply = await poll(callback(button(reply, '确认移除')));
  assert.equal(removed, entries[0].selector);
  assert.match(reply.text, /已移除/);
  assert.ok(calls.some((call) => call.url.endsWith('/answerCallbackQuery')));
});

test('Telegram monitor menus reject unauthorized, stale and cross-user actions', async () => {
  let removed = 0;
  const entries = Array.from({ length: 10 }, (_, i) => ({
    source: 'twitter', selector: `twitter:user${i}`, label: `user${i}`,
    link: `https://x.com/user${i}`, enabled: true,
  }));
  const { bot, calls } = fake({ hooks: { monitors: {
    list: () => entries,
    add: async () => ({ error: 'invalid' }),
    remove: () => { removed++; return { entry: entries[0] }; },
  } } });
  const msg = (text, user = 1, chat = 111) => ({ message: { text, from: { id: user }, chat: { id: chat, type: 'private' } } });
  const callback = (data, user = 1, chat = 111) => ({ callback_query: {
    id: 'callback', data, from: { id: user }, message: { chat: { id: chat, type: 'private' } },
  } });
  const find = (reply, label) => reply.replyMarkup.inline_keyboard.flat().find((item) => item.text === label).callback_data;
  assert.match(await bot.handleUpdate(msg('/manage', 1, 222)), /未授权/);
  let reply = await bot.handleUpdate(msg('/manage'));
  const remove = find(reply, '➖ 移除监控');
  assert.equal(await bot.handleUpdate(callback(remove, 2)), null);
  assert.equal(calls.at(-1).body.show_alert, true);
  reply = await bot.handleUpdate(callback(remove));
  reply = await bot.handleUpdate(callback(find(reply, 'X / Twitter')));
  reply = await bot.handleUpdate(callback(find(reply, '下一页')));
  assert.match(reply.text, /2\/2/);
  reply = await bot.handleUpdate(callback(reply.replyMarkup.inline_keyboard[0][0].callback_data));
  const confirm = find(reply, '确认移除');
  entries.splice(8, 1);
  assert.match(await bot.handleUpdate(callback(confirm)), /已更改或移除/);
  assert.equal(removed, 0);
  assert.match(await bot.handleUpdate(callback(confirm)), /过期/);
  reply = await bot.handleUpdate(msg('/manage'));
  const add = find(reply, '➕ 添加链接');
  bot.monitorSessions.get('111:1').expires = Date.now() - 1;
  assert.equal(await bot.handleUpdate(callback(add)), null);
  assert.equal(calls.at(-1).body.show_alert, true);
});

test('Telegram menu removes only the chosen real account and cancel prevents adding', async () => {
  const store = new WebStore();
  const manager = new Manager({ store, http: async () => ({ ok: false, status: 404 }) });
  const commands = createMonitorCommands(manager);
  const { bot } = fake({ hooks: { monitors: commands } });
  const msg = (text) => ({ message: { text, from: { id: 1 }, chat: { id: 111, type: 'private' } } });
  const click = async (data) => bot.handleUpdate({ callback_query: {
    id: 'callback', data, from: { id: 1 }, message: { chat: { id: 111, type: 'private' } },
  } });
  const buttons = (reply) => reply.replyMarkup.inline_keyboard.flat();
  try {
    const help = await bot.handleUpdate(msg('/help'));
    assert.match(help, /\/manage/);
    assert.match(help, /&lt;链接&gt;/);
    let reply = await bot.handleUpdate(msg('/manage'));
    reply = await click(buttons(reply).find((b) => b.text === '➕ 添加链接').callback_data);
    assert.match(reply.text, /链接/);
    assert.match(await bot.handleUpdate(msg('/cancel')), /已取消/);
    assert.equal(await bot.handleUpdate(msg('https://x.com/after_cancel')), null);
    assert.ok(!commands.list().some((entry) => entry.link === 'https://x.com/after_cancel'));

    reply = await bot.handleUpdate(msg('/manage'));
    reply = await click(buttons(reply).find((b) => b.text === '➖ 移除监控').callback_data);
    reply = await click(buttons(reply).find((b) => b.text === 'X / Twitter').callback_data);
    reply = await click(buttons(reply).find((b) => b.text.includes('https://x.com/yahchan88')).callback_data);
    reply = await click(buttons(reply).find((b) => b.text === '确认移除').callback_data);
    assert.match(reply, /已移除/);
    assert.ok(!commands.list().some((entry) => entry.link === 'https://x.com/yahchan88'));
    assert.ok(commands.list().some((entry) => entry.link === 'https://x.com/yaaahchan888'));
  } finally {
    manager.stop();
  }
  const restored = new Manager({ store });
  assert.ok(!createMonitorCommands(restored).list().some((entry) => entry.link === 'https://x.com/yahchan88'));
});

test('monitor commands add and remove one link without resurrecting it on restart', async () => {
  const values = new Map();
  const backend = {
    getItem: (key) => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
  const store = new WebStore({ backend });
  const manager = new Manager({ store, http: async () => ({ ok: false, status: 404 }) });
  const commands = createMonitorCommands(manager);
  const before = commands.list();
  assert.ok(before.some((m) => m.link === 'https://x.com/yahchan88'));
  const added = await commands.add('https://www.twitch.tv/test_new_channel');
  assert.ok(!added.error, added.error);
  assert.ok(commands.list().some((m) => m.link === 'https://www.twitch.tv/test_new_channel'));
  const removed = commands.remove('https://twitter.com/yahchan88');
  assert.ok(!removed.error, removed.error);
  assert.ok(!commands.list().some((m) => m.link === 'https://x.com/yahchan88'));
  assert.ok(commands.list().some((m) => m.link === 'https://x.com/yaaahchan888'));
  assert.ok(commands.list().some((m) => m.link === 'https://live.bilibili.com/25760587'));
  assert.ok(commands.remove('https://x.com/yahchan88').error);
  assert.match((await commands.add('https://www.twitch.tv/test_new_channel')).error, /已在监控名单/);
  assert.ok(!(await commands.add('https://x.com/another_creator')).error);
  assert.ok(!commands.list().some((m) => m.link === 'https://x.com/yahchan88'));
  manager.stop();
  const restored = new Manager({ store: new WebStore({ backend }), http: manager.http });
  assert.ok(!createMonitorCommands(restored).list().some((m) => m.link === 'https://x.com/yahchan88'));
  assert.ok(createMonitorCommands(restored).list().some((m) => m.link === 'https://x.com/yaaahchan888'));
});

test('monitor list paginates without exposing other pages', async () => {
  const entries = Array.from({ length: 6 }, (_, i) => ({
    selector: `twitter:user${i}`, label: `user${i}`, link: `https://x.com/user${i}`, enabled: true,
  }));
  const { bot } = fake({ hooks: { monitors: { list: () => entries } } });
  const update = (text) => ({ message: { text, from: { id: 1 }, chat: { id: '111', type: 'private' } } });
  assert.match(await bot.handleUpdate(update('/monitors')), /1\/2/);
  const second = await bot.handleUpdate(update('/monitors 2'));
  assert.match(second, /twitter:user5/);
  assert.doesNotMatch(second, /twitter:user0/);
  assert.match(await bot.handleUpdate(update('/monitors 3')), /超出范围/);
});

test('monitor links remove only the selected source and preserve other identities', async () => {
  const manager = new Manager({ store: new WebStore(), http: async () => ({ ok: false, status: 404 }) });
  const commands = createMonitorCommands(manager);
  assert.ok(!commands.remove('https://space.bilibili.com/1377545740/dynamic').error);
  assert.ok(commands.list().some((m) => m.link === 'https://live.bilibili.com/25760587'));
  assert.ok(!commands.remove('https://www.youtube.com/channel/UC5k7bnDqybM_etGKfVMXWvQ').error);
  assert.ok(commands.list().some((m) => m.link === 'https://www.twitch.tv/yaaaaaachan'));
  assert.ok(!commands.remove('https://www.missevan.com/37680929/').error);
  assert.ok(commands.list().some((m) => m.link === 'https://fm.missevan.com/live/869215180'));
  assert.ok(!commands.remove('https://fm.missevan.com/live/869215180').error);
  assert.ok(!commands.list().some((m) => m.source === 'missevan'));
  const added = await commands.add('https://www.missevan.com/123456/');
  assert.ok(!added.error, added.error);
  assert.ok(commands.list().some((m) => m.link === 'https://www.missevan.com/123456/'));
  const room = await commands.add('https://fm.missevan.com/live/123456');
  assert.ok(!room.error, room.error);
  assert.ok(commands.list().some((m) => m.link === 'https://fm.missevan.com/live/123456'));
  manager.stop();
});

test('removing a MissEvan live room leaves its profile and disables room discovery', async () => {
  const store = new WebStore();
  const manager = new Manager({ store, http: async () => ({ ok: false, status: 404 }) });
  const commands = createMonitorCommands(manager);
  assert.ok(!commands.remove('https://fm.missevan.com/live/869215180').error);
  assert.ok(commands.list().some((m) => m.link === 'https://www.missevan.com/37680929/'));
  const account = manager.settings.missevan.accounts.find((a) => String(a.missEvanId) === '37680929');
  assert.equal(account.live, false);
  manager.stop();
  const restored = new Manager({ store, http: manager.http });
  assert.equal(restored.settings.missevan.accounts.find((a) => String(a.missEvanId) === '37680929').live, false);
});

test('removing the last channel stops scheduled and manual polling for that source', async () => {
  const manager = new Manager({ store: new WebStore(), http: async () => { throw new Error('unexpected network request'); } });
  const commands = createMonitorCommands(manager);
  for (const entry of commands.list().filter((m) => m.source === 'youtube')) {
    assert.ok(!commands.remove(`${entry.source}:${entry.key}`).error);
  }
  assert.equal(manager.settings.youtube.accounts.length, 0);
  assert.equal(manager.timers.has('youtube'), false);
  assert.equal((await manager.check('youtube')).skipped, 'no accounts');
  manager.stop();
});

test('splitText respects the 4096 cap and prefers clean boundaries', () => {
  const parts = splitText('x'.repeat(LIMIT + 10));
  assert.ok(parts.every((p) => p.length <= LIMIT), 'no chunk over the hard limit');
  assert.equal(parts.join('').replace(/\s/g, '').length, LIMIT + 10, 'nothing dropped');
  const lines = Array.from({ length: 300 }, (_, i) => `line ${i} ${'y'.repeat(30)}`).join('\n');
  const p2 = splitText(lines);
  assert.ok(p2.every((p) => p.length <= LIMIT));
  assert.ok(p2[0].endsWith('y'.repeat(30)), 'splits on a newline, not mid-line');
});

test('escHTML neutralises markup without eating the text', () => {
  assert.equal(escHTML('<script>'), '&lt;script&gt;');
  assert.equal(escHTML('a & b'), 'a &amp; b');
  assert.equal(escHTML(null), '');
});

test('send() posts to sendMessage with the configured chat', async () => {
  const { bot, calls } = fake();
  const r = await bot.send('新视频：<b>测试</b> & more', { link: 'https://youtu.be/x' });
  assert.equal(r.ok, true);
  assert.match(calls[0].url, /\/botTOK\/sendMessage$/);
  assert.equal(calls[0].body.chat_id, '111');
  assert.equal(calls[0].body.parse_mode, 'HTML');
  assert.equal(calls[0].body.text, '新视频：&lt;b&gt;测试&lt;/b&gt; &amp; more\nhttps://youtu.be/x');
});

test('send() splits a very long alert into several messages', async () => {
  const { bot, calls } = fake();
  const r = await bot.send('啊'.repeat(9000));
  assert.equal(r.ok, true);
  assert.ok(calls.length >= 3, `expected >=3 sendMessage calls, got ${calls.length}`);
  assert.ok(calls.every((c) => c.body.text.length <= LIMIT));
});

test('429 uses Telegram’s retry_after instead of hammering', async () => {
  let n = 0;
  const { bot, calls } = fake({
    always: (m) => {
      n++;
      if (n === 1) return { ok: false, status: 429, json: { ok: false, description: 'Too Many Requests', parameters: { retry_after: 1 } } };
      return { ok: true, status: 200, json: { ok: true, result: {} } };
    },
  });
  const r = await bot.send('busy?');
  assert.equal(r.ok, true, 'the bounded retry succeeds');
  assert.equal(calls.length, 2);
});

test('a rejected send reports the server description, not a fake success', async () => {
  const { bot, logs } = fake({
    always: () => ({ ok: true, status: 200, json: { ok: false, description: 'chat not found' } }),
  });
  const r = await bot.send('hi');
  assert.equal(r.ok, false);
  assert.match(r.error, /chat not found/);
  assert.ok(bot.stats.failed >= 1);
  void logs;
});

test('missing token / chat produce actionable Chinese errors', async () => {
  const a = fake({ config: { forward: { telegramToken: '', telegramChat: '1' }, telegram: {} } });
  assert.match((await a.bot.send('x')).error, /token/);
  const b = fake({ config: { forward: { telegramToken: 'T', telegramChat: '' }, telegram: {} } });
  assert.match((await b.bot.send('x')).error, /chat_id/);
});

test('getMe maps the bot identity for the 检查 Token button', async () => {
  const { bot } = fake({ result: { id: 7, username: 'yachan_monitor_bot', first_name: 'Ya-chan Watch', can_delete_messages: true } });
  const r = await bot.getMe();
  assert.deepEqual(r, { ok: true, username: 'yachan_monitor_bot', firstName: 'Ya-chan Watch', id: 7, canDelete: true });
});

test('pollOnce advances the offset by update_id+1 and dispatches commands', async () => {
  const seen = [];
  const { bot, calls, state } = fake({
    result: undefined,
    routes: {
      getUpdates: () => ({
        ok: true,
        status: 200,
        json: {
          ok: true,
          result: [
            { update_id: 10, message: { text: '/status', from: { id: 1 }, chat: { id: '111', type: 'private' } } },
            { update_id: 11, message: { text: '/sync 14', from: { id: 1 }, chat: { id: '111', type: 'private' } } },
          ],
        },
      }),
      sendMessage: (b) => {
        seen.push(b.text);
        return { ok: true, status: 200, json: { ok: true } };
      },
    },
    hooks: {
      status: async () => '✓ 全部正常',
      resync: async (src, days) => {
        assert.equal(src, 'all');
        assert.equal(days, 14);
        return { ok: true, days: 14, ms: 900, added: 3, refreshed: 5, results: [{ source: 'youtube', fetched: 8, added: 3, refreshed: 5, pages: 1, note: '' }] };
      },
    },
  });
  const r = await bot.pollOnce();
  assert.equal(r.ok, true);
  assert.equal(r.count, 2);
  assert.equal(state.offset, 12, 'next poll must resume after the last processed update');
  assert.equal(seen.length, 2, 'one reply per command');
  assert.match(seen[0], /全部正常/);
  assert.match(seen[1], /强制同步完成/);
  assert.match(seen[1], /近 14 天/);
  assert.match(seen[1], /youtube：抓取 8，新增 3，刷新 5/);
  void calls;
});

test('commands from an unknown chat are refused', async () => {
  let sent = 0;
  const { bot } = fake({
    telegram: { allowChats: ['999'] },
    routes: {
      getUpdates: () => ({ ok: true, status: 200, json: { ok: true, result: [{ update_id: 1, message: { text: '/sync 30', from: { id: 5 }, chat: { id: '111' } } }] } }),
      sendMessage: () => {
        sent++;
        return { ok: true, status: 200, json: { ok: true } };
      },
    },
    hooks: { resync: async () => { throw new Error('must not run'); } },
  });
  await bot.pollOnce();
  assert.equal(sent, 1, 'refusal is still one reply');
  assert.ok(bot.stats.commands === 0, 'a refused command is not counted as executed');
});

test('a plain group message during bootstrap reports the group id, not as a personal chat', async () => {
  let captured = '';
  const { bot, state } = fake({
    config: { forward: { telegramToken: 'T', telegramChat: '' }, telegram: { bootstrap: true } },
    routes: {
      getUpdates: () => ({ ok: true, status: 200, json: { ok: true, result: [{ update_id: 3, message: { text: '你好', from: { id: 77 }, chat: { id: '-100777', type: 'group' } } }] } }),
      sendMessage: (b) => {
        captured = b.text;
        return { ok: true, status: 200, json: { ok: true } };
      },
    },
  });
  await bot.pollOnce();
  assert.equal(state.lastChatId, undefined, 'a group id must not become the personal default');
  assert.equal(state.lastGroupId, '-100777', 'kept as the group id instead');
  assert.match(captured, /-100777/, 'still tells the user the id to paste');
  assert.match(captured, /群/, 'and labels it as a group');
  assert.equal(bot.rememberedChat(), '', '用最近会话 will not silently pick this up as a DM');
});

test('a plain private message during bootstrap becomes the one-click chat id', async () => {
  let captured = '';
  const { bot, state } = fake({
    config: { forward: { telegramToken: 'T', telegramChat: '' }, telegram: { bootstrap: true } },
    routes: {
      getUpdates: () => ({ ok: true, status: 200, json: { ok: true, result: [{ update_id: 4, message: { text: '在', from: { id: 8 }, chat: { id: '555111', type: 'private' } } }] } }),
      sendMessage: (b) => {
        captured = b.text;
        return { ok: true, status: 200, json: { ok: true } };
      },
    },
  });
  await bot.pollOnce();
  assert.equal(state.lastChatId, '555111', 'private id is what 用最近会话 should fill');
  assert.equal(bot.rememberedChat(), '555111');
  assert.match(captured, /私聊/);
  assert.ok(!/-100 开头/.test(captured), 'no group warning for a DM');
});

test('an unknown group command still falls through to authorization, not silent loss', async () => {
  const replies = [];
  const { bot } = fake({
    config: { forward: { telegramToken: 'T', telegramChat: '555111' }, telegram: { allowChats: ['555111'] } },
    routes: {
      getUpdates: () => ({ ok: true, status: 200, json: { ok: true, result: [{ update_id: 5, message: { text: '/nope', from: { id: 8 }, chat: { id: '555111', type: 'private' } } }] } }),
      sendMessage: (b) => {
        replies.push(b.text);
        return { ok: true, status: 200, json: { ok: true } };
      },
    },
  });
  await bot.pollOnce();
  assert.match(replies[0], /不认识 \\\/nope|不认识 \/nope/, 'the typo is echoed back');
  assert.match(replies[0], /\/status/);
});

test('401 and 409 become a fatal, human-readable stop', async () => {
  const a = fake({ routes: { getUpdates: () => ({ ok: false, status: 401, json: { ok: false, description: 'Unauthorized' } }) } });
  await a.bot.pollOnce();
  assert.match(a.state.fatal, /token 无效/);
  const b = fake({ routes: { getUpdates: () => ({ ok: false, status: 409, json: { ok: false, description: 'terminated by other getUpdates instance; 409 Conflict' } }) } });
  await b.bot.pollOnce();
  assert.match(b.state.fatal, /409/);
});

test('long polling sets an http timeout larger than the server timeout', async () => {
  const { bot, calls } = fake({ telegram: { pollTimeout: 25 } });
  await bot.pollOnce();
  const g = calls.find((c) => c.url.endsWith('/getUpdates'));
  assert.ok(g.timeoutMs > (25 + 10) * 1000, 'client must outlast the server hold');
  assert.equal(g.retries, 0, 'retrying getUpdates would duplicate updates');
});

test('/latest renders links and dates, /mute drives the notifier hook', async () => {
  const replies = [];
  const muted = [];
  const { bot } = fake({
    routes: {
      getUpdates: (b, i) => ({
        ok: true,
        status: 200,
        json: {
          ok: true,
          result: i === 1
            ? [{ update_id: 1, message: { text: '/latest 3', from: { id: 1 }, chat: { id: '111' } } }]
            : [{ update_id: 2, message: { text: '/mute 15', from: { id: 1 }, chat: { id: '111' } } }],
        },
      }),
      sendMessage: (b) => {
        replies.push(b.text);
        return { ok: true, status: 200, json: { ok: true } };
      },
    },
    hooks: {
      latest: async (n) => {
        assert.equal(n, 3);
        return [{ title: '开播 <测试> & "引号"', url: 'https://live.bilibili.com/1&x=2', source: 'bilibiliLive', when: '2026年11月28日 04:00' }];
      },
      mute: async (m) => {
        muted.push(m);
        return { ok: true };
      },
    },
  });
  await bot.pollOnce();
  await bot.pollOnce();
  assert.match(replies[0], /&lt;测试&gt;/, 'titles are escaped');
  assert.match(replies[0], /2026年11月28日 04:00/);
  assert.deepEqual(muted, [15]);
  assert.match(replies[1], /已静音 15 分钟/);
});

test('a throwing command hook replies with the error instead of dying', async () => {
  const replies = [];
  const { bot, logs } = fake({
    routes: {
      getUpdates: () => ({ ok: true, status: 200, json: { ok: true, result: [{ update_id: 9, message: { text: '/now yt', from: { id: 1 }, chat: { id: '111' } } }] } }),
      sendMessage: (b) => {
        replies.push(b.text);
        return { ok: true, status: 200, json: { ok: true } };
      },
    },
    hooks: { check: async () => { throw new Error('network down'); } },
  });
  await bot.pollOnce();
  assert.match(replies[0], /出错/, 'user sees the failure');
  assert.match(replies[0], /network down/);
  assert.ok(logs.some((l) => /command failed/.test(l[0])), 'and it is logged');
});

test('/sync maps short aliases to real source keys', async () => {
  const asked = [];
  const { bot } = fake({
    routes: {
      getUpdates: () => ({
        ok: true,
        status: 200,
        json: {
          ok: true,
          result: [
            { update_id: 1, message: { text: '/sync 7 yt', from: { id: 1 }, chat: { id: '111' } } },
            { update_id: 2, message: { text: '/now bili', from: { id: 1 }, chat: { id: '111' } } },
          ],
        },
      }),
      sendMessage: () => ({ ok: true, status: 200, json: { ok: true } }),
    },
    hooks: {
      resync: async (src, days) => {
        asked.push(['resync', src, days]);
        return { ok: true, days, ms: 1, added: 0, refreshed: 0, results: [] };
      },
      check: async (src) => {
        asked.push(['check', src]);
        return { newCount: 0, detail: '' };
      },
    },
  });
  await bot.pollOnce();
  assert.deepEqual(asked, [['resync', 'youtube', 7], ['check', 'bilibiliDynamic']]);
});

test('start()/stop() run one loop and never stack', async () => {
  let ticks = 0;
  const { bot } = fake({
    routes: {
      getUpdates: () => {
        ticks++;
        return { ok: true, status: 200, json: { ok: true, result: [] } };
      },
    },
    telegram: { pollTimeout: 0 },
  });
  const a = await bot.start();
  const b = await bot.start();
  assert.equal(a.ok, true);
  assert.equal(b.already, true, 'a second start must not spawn a second poller');
  await new Promise((r) => setTimeout(r, 120));
  bot.stop();
  assert.equal(bot.running, false);
  assert.ok(ticks >= 1, 'the loop polled at least once');
});

test('Telegram restart waits for an old poll and ignores its updates', async () => {
  const pending = [];
  const { bot, calls, state } = fake({
    routes: { getUpdates: () => new Promise((resolve) => pending.push(resolve)) },
  });
  await bot.start();
  const oldLoop = bot.abort;
  bot.stop();
  const restart = bot.start();
  assert.equal(pending.length, 1);
  pending[0]({ ok: true, status: 200, json: { ok: true, result: [
    { update_id: 7, message: { text: '/help', chat: { id: 111 }, from: { id: 1 } } },
  ] } });
  await oldLoop;
  await restart;
  const currentLoop = bot.abort;
  assert.equal(pending.length, 2);
  assert.equal(bot.running, true);
  assert.equal(state.offset, undefined);
  assert.equal(calls.filter((call) => call.url.endsWith('/sendMessage')).length, 0);
  bot.stop();
  pending[1]({ ok: true, status: 200, json: { ok: true, result: [] } });
  await currentLoop;
});

test('sync-aware Telegram polling retries a temporary 409 conflict', async () => {
  let polls = 0;
  let release;
  const { bot, calls } = fake({ telegram: { pollTimeout: 25 }, routes: {
    getUpdates: () => {
      polls++;
      if (polls === 1) return { ok: false, status: 409, json: { ok: false, description: '409 Conflict' } };
      return new Promise((resolve) => { release = resolve; });
    },
  } });
  bot.syncAware = () => true;
  await bot.start();
  await new Promise((resolve) => setTimeout(resolve, 3200));
  assert.equal(polls, 2);
  assert.equal(calls[0].body.timeout, 5);
  bot.stop();
  release({ ok: true, status: 200, json: { ok: true, result: [] } });
  await bot.abort;
});

test('start() refuses without a token and respects commands:false', async () => {
  const noTok = fake({ config: { forward: { telegramToken: '', telegramChat: '' }, telegram: {} } });
  assert.match((await noTok.bot.start()).error, /token/);
  const off = fake({ telegram: { commands: false } });
  assert.equal((await off.bot.start()).skipped !== undefined, true);
  assert.equal(off.bot.running, false);
});

test('status() exposes what the settings panel renders', async () => {
  const { bot, state } = fake({ state: { offset: 42, lastChatId: '555', chats: ['111', '555'] } });
  await bot.pollOnce().catch(() => {});
  const st = bot.status();
  assert.equal(st.offset, 42);
  assert.deepEqual(st.chats, ['111', '555']);
  assert.equal(st.configured, true);
  assert.equal(st.lastChatId, '555');
  assert.equal(st.api, 'https://api.telegram.org');
  assert.equal(typeof st.stats.sent, 'number');
});

test('our own echoed messages are ignored (no reply loop)', async () => {
  let sends = 0;
  const { bot } = fake({
    routes: {
      getUpdates: () => ({ ok: true, status: 200, json: { ok: true, result: [{ update_id: 5, message: { text: '/status', from: { id: 1, is_bot: true }, bot: { is_bot: true }, chat: { id: '111' } } }] } }),
      sendMessage: () => {
        sends++;
        return { ok: true, status: 200, json: { ok: true } };
      },
    },
  });
  await bot.pollOnce();
  assert.equal(sends, 0, 'never reply to ourselves');
});

test('command replies keep real anchors while alert text stays escaped', async () => {
  const { bot, calls } = fake();
  await bot.send('<a href="https://x/1">link</a>', { rawHtml: true });
  await bot.send('<script>alert(1)</script>');
  assert.equal(calls[0].body.text, '<a href="https://x/1">link</a>', 'markup from our own renderer survives');
  assert.equal(calls[0].body.parse_mode, 'HTML');
  assert.equal(calls[1].body.text, '&lt;script&gt;alert(1)&lt;/script&gt;', 'plain text can never inject markup');
});

test('send() self-repairs a migrated group id and persists the new one', async () => {
  const asked = [];
  const replies = [];
  const { bot } = fake({
    config: { forward: { telegramToken: 'TOK', telegramChat: '-987654321' }, telegram: {} },
    routes: {
      sendMessage: (b) => {
        asked.push(b.chat_id);
        if (String(b.chat_id) === '-987654321') {
          return { ok: true, status: 400, json: { ok: false, description: 'Bad Request: group chat was upgraded to a supergroup chat' } };
        }
        replies.push(b.text);
        return { ok: true, status: 200, json: { ok: true } };
      },
    },
  });
  bot.hooks.setChatId = async (id) => {
    asked.push('SET:' + id);
    return { ok: true };
  };
  const r = await bot.send('开播提醒');
  assert.equal(r.ok, true, 'the retry with -100<prefix> must succeed');
  assert.equal(r.migratedTo, '-100987654321');
  assert.deepEqual(asked, ['-987654321', '-100987654321', 'SET:-100987654321'], 'old id, derived id, then persist');
});

test('the derivation never double-prefixes an already-migrated id', () => {
  const { migratedChatId } = require('../src/core/telegram');
  assert.equal(migratedChatId('-100987654321'), '', 'already -100…');
  assert.equal(migratedChatId('-1001234567890'), '', 'channel style');
  assert.equal(migratedChatId('555111333'), '', 'a private user id is not a group');
  assert.equal(migratedChatId('-987654321'), '-100987654321');
  assert.equal(migratedChatId('junk'), '');
});

test('when even the derived id fails, the error names both ids', async () => {
  const { bot } = fake({
    config: { forward: { telegramToken: 'TOK', telegramChat: '-111222333' }, telegram: {} },
    always: () => ({ ok: true, status: 400, json: { ok: false, description: 'Bad Request: group chat was upgraded to a supergroup chat' } }),
  });
  const r = await bot.send('x');
  assert.equal(r.ok, false);
  assert.deepEqual(r.attempted, ['-111222333', '-100111222333']);
  assert.match(r.note, /\/chatid/);
});

/* ---------- compact alert format: name / title / cover / link ---------- */

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(4000, 7)]);

function alertBot(routes) {
  const calls = [];
  const http = async (url, o) => {
    const u = String(url);
    calls.push({ u, body: o.body, headers: o.headers || {}, raw: !!o.raw, method: o.method });
    for (const [k, fn] of Object.entries(routes)) if (u.includes(k)) return fn(o);
    return { ok: true, status: 200, json: { ok: true, result: {} }, text: '', headers: {} };
  };
  return {
    calls,
    bot: new TelegramBot({
      http,
      state: {},
      getConfig: () => ({ forward: { telegramToken: 'TOK', telegramChat: '42' }, telegram: {} }),
      log: () => {},
    }),
  };
}

test('sendAlert uses sendPhoto with a compact caption (no body excerpt)', async () => {
  const { bot, calls } = alertBot({});
  const r = await bot.sendAlert({
    emoji: '🔔',
    name: 'やーちゃん',
    title: '11月29日 21:00 START！蓝色星原大冒险',
    image: 'https://i0.hdslb.com/bfs/new_dyn/cover.jpg',
    url: 'https://t.bilibili.com/123456',
    text: '这里是很长的正文，绝对不应该出现在通知里'.repeat(20),
  });
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'photo-url');
  const body = JSON.parse(calls[0].body);
  assert.match(calls[0].u, /\/sendPhoto$/, 'photo goes through sendPhoto');
  assert.equal(body.photo, 'https://i0.hdslb.com/bfs/new_dyn/cover.jpg');
  assert.ok(body.caption.includes('やーちゃん'), 'name present (bold)');
  assert.ok(body.caption.includes('<b>'), 'name is bolded like a card title');
  assert.ok(body.caption.includes('11月29日 21:00'), 'the content line is present');
  assert.ok(body.caption.includes('https://t.bilibili.com/123456'), 'link present');
  // content is BOUNDED rather than absent: the old complaint was a ~900-char wall
  assert.ok(!body.caption.includes('绝对不应该出现'.repeat(3)), 'body must not be dumped in full');
  assert.ok(body.caption.length <= 500, `caption must stay short, got ${body.caption.length}`);
});

test('the card names the platform and room instead of a bare 直播间 prefix', () => {
  const live = alertCaption({ kind: 'live_start', source: 'bilibiliLive', accountId: '1764823434', name: '棠果Anthea', title: '开播', url: 'https://live.bilibili.com/1764823434', startTs: Date.now() });
  assert.match(live, /B站 · 房间 1764823434/, live);
  const ms = alertCaption({ kind: 'live_start', source: 'missevan', roomId: '869215180', name: 'やーちゃん', title: '开播', url: 'https://fm.missevan.com/live/869215180', startTs: Date.now() });
  assert.match(ms, /猫耳FM · 房间 869215180/, ms);
  const post = alertCaption({ kind: 'post', source: 'bilibiliDynamic', name: 'A', title: '标题', text: '内容', url: 'https://t.bilibili.com/1' });
  assert.match(post, /B站动态/, post);
  assert.ok(post.includes('https://t.bilibili.com/1'), 'link still shown');
});

test('when Telegram cannot fetch the CDN image, the app downloads and uploads it', async () => {
  const { bot, calls } = alertBot({
    // sendPhoto with a remote URL is refused (hotlink protection on the CDN)
    '/sendPhoto': (o) => o.body instanceof FormData
      ? { ok: true, status: 200, json: { ok: true }, text: '', headers: {} }
      : { ok: false, status: 400, json: { ok: false, description: 'Bad Request: can’t parse file' }, text: '', headers: {} },
    'i0.hdslb.com': (o) => (o.raw ? { ok: true, status: 200, body: JPG, headers: { 'content-type': 'image/jpeg' } } : { ok: true, status: 200, text: '', json: null, headers: {} }),
  });
  const r = await bot.sendAlert({ name: 'やーちゃん', title: '带封面的动态', image: 'https://i0.hdslb.com/bfs/new_dyn/x.jpg', url: 'https://t.bilibili.com/1' });
  assert.equal(r.ok, true, 'the upload fallback rescues the alert');
  assert.equal(r.mode, 'photo-upload');
  const uploads = calls.filter((c) => c.u.includes('/sendPhoto'));
  assert.ok(uploads.length >= 2, `expected a retry with bytes, got ${uploads.length} sendPhoto calls`);
  const up = uploads[uploads.length - 1];
  const usedForm = typeof FormData === 'function' && up.body instanceof FormData;
  const usedMultipart = !usedForm && Buffer.isBuffer(up.body) && up.body.includes('multipart/form-data');
  assert.ok(usedForm || usedMultipart, `upload used neither FormData nor multipart (body=${typeof up.body})`);
  if (usedForm) {
    assert.equal(up.body.get('chat_id'), '42');
    assert.ok(String(up.body.get('caption')).includes('带封面的动态'), 'caption preserved through upload');
    assert.equal(up.body.get('photo').name, 'cover.jpg', 'file part named for Telegram');
  }
});

test('no image (or a non-image response) degrades to a short text alert', async () => {
  const { bot, calls } = alertBot({
    // Telegram refuses to fetch the hotlink-protected image...
    '/sendPhoto': () => ({ ok: true, status: 400, json: { ok: false, description: 'Bad Request: can’t parse the photo' }, text: '', headers: {} }),
    // ...and the URL turns out to serve HTML anyway, so there is nothing to upload
    'hdslb.com': (o) =>
      o.raw
        ? { ok: true, status: 200, body: Buffer.from('<html><body>not an image at all, padding padding padding padding padding padding</body></html>'), headers: { 'content-type': 'text/html' } }
        : { ok: true, status: 200, text: '', json: null, headers: {} },
  });
  const r = await bot.sendAlert({ name: 'やーちゃん', title: '纯文字通知', image: 'https://i0.hdslb.com/notimage', url: 'https://x.com/a/status/1' });
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'text');
  const last = JSON.parse(calls[calls.length - 1].body);
  assert.match(last.text, /纯文字通知/);
  assert.match(last.text, /https:\/\/x\.com\/a\/status\/1/);
  assert.ok(last.text.length < 200, `text alert stays short: ${last.text.length}`);
});

test('live cards carry the event, the person, and the session span', () => {
  const now = Date.now();
  const start = new Date(now - 179 * 60000);
  const running = alertCaption({ kind: 'live_start', source: 'bilibiliLive', accountId: '22725947', emoji: '🚨', name: '小小桃纸哟', title: 'B站开播了！', text: '崩铁3.4主线！！', url: 'https://live.bilibili.com/22725947', startTs: start.getTime() });
  assert.match(running, /直播开播/, running);
  assert.ok(running.includes('<b>小小桃纸哟</b>'), 'person is the headline');
  const startLabel = `${start.getMonth() + 1}月${start.getDate()}日 ${String(start.getHours()).padStart(2, '0')}:${String(start.getMinutes()).padStart(2, '0')}`;
  assert.ok(running.includes(`开播 ${startLabel}`), 'start time');
  assert.match(running, /已播 2 小时 59 分/, 'and for how long');
  const ended = alertCaption({ kind: 'live_end', source: 'bilibiliLive', accountId: '1', emoji: '⏹', name: 'やーちゃん', title: 'B站直播结束', url: 'https://live.bilibili.com/1', startTs: now - 140 * 60000, endTs: now - 20 * 60000 });
  assert.match(ended, /已下播/);
  assert.match(ended, /结束 /, 'end time');
  assert.match(ended, /本场时长 2 小时 0 分/, 'duration computed even when the adapter omitted it');
});

test('a caller that forgets kind still gets an event line and a name (no anonymous alert)', () => {
  const now = Date.now();
  const end = alertCaption({ source: 'bilibiliLive', accountId: '1764823434', name: '棠果Anthea', title: 'B站直播结束', url: 'https://live.bilibili.com/1764823434', startTs: now - 180 * 60000, endTs: now });
  assert.match(end, /已下播/, 'event inferred from the title/time');
  assert.match(end, /棠果Anthea/);
  const start = alertCaption({ source: 'bilibiliLive', accountId: '1', title: '🔴 B站开播了！', url: 'https://live.bilibili.com/1', startTs: now });
  assert.match(start, /直播开播/);
  // nothing at all still identifies the source rather than rendering blank
  const bare = alertCaption({ url: 'https://live.bilibili.com/22725947' });
  assert.match(bare, /22725947/, bare);
});

test('card content is bounded so the caption cannot become a wall again', () => {
  const cap = alertCaption({ kind: 'post', source: 'bilibiliDynamic', name: 'A', title: '图片动态', text: '很长'.repeat(500), url: 'https://t.bilibili.com/1' });
  assert.ok(cap.length <= 500, `caption grew to ${cap.length}`);
  assert.ok(cap.includes('https://t.bilibili.com/1'), 'link survives trimming');
});

test('generated alert cards upload the full content with a short typed caption and original link', async () => {
  const { cardFields } = require('../src/core/telegramCard');
  const original = '长正文 <&> '.repeat(80);
  let rendered;
  const calls = [];
  const bot = new TelegramBot({
    getConfig: () => ({ forward: { telegramToken: 'TOK', telegramChat: '42' }, telegram: {} }),
    renderCard: async (fields) => {
      rendered = cardFields(fields);
      return { buffer: Uint8Array.from([137, 80, 78, 71]), type: 'image/png' };
    },
    http: async (url, opts) => {
      calls.push({ url, ...opts });
      return { ok: true, status: 200, json: { ok: true } };
    },
  });
  const res = await bot.sendAlert({ kind: 'post', source: 'twitter', name: 'A & B', title: '标题', text: original, url: 'https://x.com/a/1', silent: true });
  assert.equal(res.mode, 'card');
  assert.ok(rendered.body.includes(original.trim()));
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /sendPhoto$/);
  const multipart = calls[0].body.toString('utf8');
  assert.match(multipart, /filename="card\.png"/);
  assert.match(multipart, /【新推文】 A & B\nhttps:\/\/x\.com\/a\/1/);
  assert.doesNotMatch(multipart, /长正文/);
  assert.match(multipart, /name="disable_notification"\r\n\r\ntrue/);
});

test('card captions identify notification kinds without repeating the post body', () => {
  const { shortCaption } = require('../src/core/telegramCard');
  const cases = [
    ['live_start', 'bilibiliLive', '直播开播'],
    ['live_end', 'youtube', '已下播'],
    ['live_update', 'bilibiliLive', '直播信息更新'],
    ['live_upcoming', 'youtube', '直播预告'],
    ['video', 'youtube', '新视频'],
    ['post', 'bilibiliDynamic', '新动态'],
    ['post', 'twitter', '新推文'],
    ['post', 'youtube', '社区动态'],
    ['post', 'qq', 'QQ 消息'],
  ];
  for (const [kind, source, event] of cases) {
    assert.equal(shortCaption({ kind, source, name: 'A <&> B', text: '正文'.repeat(500), url: 'https://example.com/post' }),
      `【${event}】 A <&> B\nhttps://example.com/post`);
  }
  const caption = shortCaption({ event: '自定义'.repeat(100), name: '名字'.repeat(100), url: 'https://example.com/' + 'a'.repeat(830) });
  assert.ok(caption.length <= 1024);
  assert.ok(caption.endsWith('a'.repeat(830)), 'the original link stays intact');
});

test('generated card upload failures are reported without claiming success', async () => {
  const logs = [];
  const bot = new TelegramBot({
    getConfig: () => ({ forward: { telegramToken: 'TOK', telegramChat: '42' } }),
    renderCard: async () => ({ buffer: Uint8Array.from([137, 80]), type: 'image/png' }),
    http: async () => ({ ok: true, status: 200, json: { ok: false, description: 'rejected' } }),
    log: (msg) => logs.push(msg),
  });
  const res = await bot.sendAlert({ text: '内容' });
  assert.equal(res.ok, false);
  assert.match(res.error, /rejected/);
  assert.equal(bot.stats.sent, 0);
  assert.ok(logs.some((msg) => msg.includes('rejected')));
});

test('link messages work for all sources and request a preview when enabled', async () => {
  for (const url of ['https://www.youtube.com/watch?v=abc', 'https://t.bilibili.com/123456', 'https://x.com/a/1']) {
    const calls = [];
    const bot = new TelegramBot({
      getConfig: () => ({ forward: { telegramToken: 'TOK', telegramChat: '42', telegramPhoto: false, telegramLink: true }, telegram: { noPreview: true } }),
      renderCard: async () => ({ buffer: Uint8Array.from([137, 80]), type: 'image/png' }),
      http: async (target, opts) => {
        calls.push({ target, body: opts.body });
        return { ok: true, status: 200, json: { ok: true } };
      },
    });
    const result = await bot.sendAlert({ kind: 'video', name: 'A', url });
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(result.mode, 'text');
    assert.match(calls[0].target, /sendMessage$/);
    const body = JSON.parse(calls[0].body);
    assert.match(body.text, /新视频.*A/);
    assert.ok(body.text.endsWith(url));
    assert.equal(body.disable_web_page_preview, false);
    assert.equal(body.disable_notification, false);
  }
});

test('image and link delivery can be independently selected, including partial failure', async () => {
  for (const [photo, link, failLink] of [[true, false, false], [false, true, false], [true, true, false], [true, true, true]]) {
    const calls = [];
    const logs = [];
    const bot = new TelegramBot({
      getConfig: () => ({ forward: { telegramToken: 'TOK', telegramChat: '42', telegramPhoto: photo, telegramLink: link } }),
      renderCard: async () => ({ buffer: Uint8Array.from([137, 80]), type: 'image/png' }),
      http: async (url) => {
        calls.push(url);
        return url.endsWith('/sendPhoto') || !failLink
          ? { ok: true, status: 200, json: { ok: true } }
          : { ok: false, status: 403, json: { ok: false, description: 'preview rejected' } };
      },
      log: (message) => logs.push(message),
    });
    const result = await bot.sendAlert({ kind: 'video', url: 'https://www.youtube.com/watch?v=abc' });
    assert.equal(result.ok, !failLink);
    assert.equal(calls.filter((url) => url.endsWith('/sendPhoto')).length, photo ? 1 : 0);
    assert.equal(calls.filter((url) => url.endsWith('/sendMessage')).length, link ? 1 : 0);
    if (failLink) {
      assert.match(result.error, /preview rejected/);
      assert.equal(result.partial, true);
      assert.equal(result.image.ok, true);
      assert.ok(logs.some((message) => /链接消息发送失败/.test(message)));
    }
  }
});

test('both messages follow Telegram group migration after the image', async () => {
  const chats = [];
  const bot = new TelegramBot({
    getConfig: () => ({ forward: { telegramToken: 'TOK', telegramChat: '-987654321', telegramPhoto: true, telegramLink: true } }),
    renderCard: async () => ({ buffer: Uint8Array.from([137, 80]), type: 'image/png' }),
    http: async (url, opts) => {
      const chat = url.endsWith('/sendPhoto')
        ? opts.body.toString().match(/name="chat_id"\r\n\r\n([^\r]+)/)[1]
        : JSON.parse(opts.body).chat_id;
      chats.push(chat);
      return chat === '-987654321'
        ? { ok: false, status: 400, json: { ok: false, description: 'group chat was upgraded to a supergroup' } }
        : { ok: true, status: 200, json: { ok: true } };
    },
    log: () => {},
  });
  const result = await bot.sendAlert({ kind: 'video', url: 'https://www.youtube.com/watch?v=abc' });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'both');
  assert.deepEqual(chats, ['-987654321', '-100987654321', '-100987654321']);
});

test('both messages retain the link, honor preview settings and silence the second message', async () => {
  const calls = [];
  const url = `https://x.com/a/status/${'1'.repeat(1000)}`;
  const bot = new TelegramBot({
    getConfig: () => ({ forward: { telegramToken: 'TOK', telegramChat: '42', telegramPhoto: true, telegramLink: true, telegramPreview: false } }),
    renderCard: async () => ({ buffer: Uint8Array.from([137, 80]), type: 'image/png' }),
    http: async (target, opts) => { calls.push({ target, body: opts.body }); return { ok: true, status: 200, json: { ok: true } }; },
  });
  const result = await bot.sendAlert({ kind: 'post', source: 'twitter', name: 'A', url });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  const body = JSON.parse(calls[1].body);
  assert.equal(body.text, `【新推文】 A\n${url}`);
  assert.equal(body.disable_web_page_preview, true);
  assert.equal(body.disable_notification, true);
});

test('a failed image does not suppress the separately selected link', async () => {
  const calls = [];
  const bot = new TelegramBot({
    getConfig: () => ({ forward: { telegramToken: 'TOK', telegramChat: '42', telegramPhoto: true, telegramLink: true } }),
    renderCard: async () => ({ buffer: Uint8Array.from([137, 80]), type: 'image/png' }),
    http: async (target, opts) => {
      calls.push({ target, body: opts.body });
      return target.endsWith('/sendPhoto')
        ? { ok: false, status: 400, json: { ok: false, description: 'photo rejected' } }
        : { ok: true, status: 200, json: { ok: true } };
    },
    log: () => {},
  });
  const result = await bot.sendAlert({ kind: 'video', url: 'https://youtu.be/abc' });
  assert.equal(result.ok, false);
  assert.equal(result.partial, true);
  assert.equal(result.link.ok, true);
  assert.match(result.error, /photo rejected/);
  assert.equal(calls.length, 2);
  assert.equal(JSON.parse(calls[1].body).disable_notification, false);
});

test('invalid link and unselected formats fail explicitly without inventing a notification', async () => {
  for (const [photo, link, url] of [[false, true, ''], [false, true, 'not a url'], [false, false, 'https://x.com/a']]) {
    const logs = [];
    const bot = new TelegramBot({
      getConfig: () => ({ forward: { telegramToken: 'TOK', telegramChat: '42', telegramPhoto: photo, telegramLink: link } }),
      http: async () => { assert.fail('must not send'); }, log: (message) => logs.push(message),
    });
    const result = await bot.sendAlert({ url });
    assert.equal(result.ok, false);
    assert.ok(result.error);
    assert.ok(logs.length);
  }
});

test('live image cards download the cover and include its bytes for both bot and forwarding field shapes', async () => {
  const jpeg = Buffer.concat([Buffer.from([255, 216, 255, 224]), Buffer.alloc(1500, 7)]);
  for (const fields of [{ image: 'https://img.example/cover.jpg' }, { images: ['https://img.example/cover.jpg'] }]) {
    let rendered;
    const calls = [];
    const bot = new TelegramBot({
      getConfig: () => ({ forward: { telegramToken: 'TOK', telegramChat: '42' } }),
      renderCard: async (input) => { rendered = input; return { buffer: Uint8Array.from([137, 80]), type: 'image/png' }; },
      http: async (url, opts) => {
        calls.push({ url, opts });
        return url.includes('img.example')
          ? { ok: true, status: 200, body: jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.byteLength), headers: { 'content-type': 'image/jpeg' } }
          : { ok: true, status: 200, json: { ok: true } };
      },
    });
    assert.equal((await bot.sendAlert({ ...fields, kind: 'live_start', text: 'Kanoa' })).mode, 'card');
    assert.equal(rendered.coverDataUrl, `data:image/jpeg;base64,${jpeg.toString('base64')}`);
    assert.equal(calls.length, 2, 'one CDN download and one combined Telegram photo');
    assert.equal(calls[0].opts.raw, true);
    assert.match(calls[1].url, /sendPhoto$/);
  }
});

test('an unavailable live cover is logged but does not block the information card', async () => {
  const logs = [];
  const bot = new TelegramBot({
    getConfig: () => ({ forward: { telegramToken: 'TOK', telegramChat: '42' } }),
    renderCard: async (fields) => {
      assert.equal(fields.coverDataUrl, undefined);
      return { buffer: Uint8Array.from([137, 80]), type: 'image/png' };
    },
    http: async (url) => url.includes('img.example') ? { ok: false, status: 403 } : { ok: true, status: 200, json: { ok: true } },
    log: (message) => logs.push(message),
  });
  assert.equal((await bot.sendAlert({ kind: 'live_start', image: 'https://img.example/cover.jpg' })).ok, true);
  assert.ok(logs.some((message) => /cover unavailable/.test(message)));
});

test('Telegram cards download and reuse Bilibili custom emoji, retaining codes on failure', async () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
  const requests = [];
  const logs = [];
  let rendered;
  const bot = new TelegramBot({
    getConfig: () => ({ forward: { telegramToken: 'TOK', telegramChat: '42' } }),
    renderCard: async (fields) => { rendered = fields; return { buffer: png, type: 'image/png', emojiErrors: ['[broken]: decoding failed'] }; },
    http: async (url) => {
      requests.push(url);
      if (url.includes('/good.png')) return { ok: true, status: 200, body: png, headers: { 'content-type': 'image/png' } };
      if (url.includes('/bad.png')) return { ok: false, status: 403 };
      return { ok: true, status: 200, json: { ok: true } };
    },
    log: (message) => logs.push(message),
  });
  const result = await bot.sendAlert({
    source: 'bilibiliDynamic', text: 'Hi [smile] [smile] [other] [bad] [blocked]',
    extra: { emojis: [
      { text: '[smile]', url: 'https://i0.hdslb.com/bfs/emote/good.png' },
      { text: '[other]', url: 'https://i0.hdslb.com/bfs/emote/good.png' },
      { text: '[bad]', url: 'https://i0.hdslb.com/bfs/emote/bad.png' },
      { text: '[blocked]', url: 'https://example.com/image.png' },
      { text: '[unused]', url: 'https://i0.hdslb.com/bfs/emote/unused.png' },
    ] },
  });
  assert.equal(result.ok, true);
  assert.equal(requests.filter((url) => url.endsWith('/good.png')).length, 1);
  assert.ok(!requests.some((url) => url.includes('unused.png') || url.includes('example.com')));
  assert.deepEqual(rendered.emojiData.map((item) => item.text), ['[smile]', '[other]']);
  assert.equal(rendered.emojiData[0].dataUrl, 'data:image/png;base64,iVBORw==');
  assert.ok(logs.some((message) => message.includes('[bad]')));
  assert.ok(logs.some((message) => message.includes('[blocked]')));
  assert.ok(logs.some((message) => message.includes('[broken]')));
});

test('serialized card draws emoji inline and leaves failed emoji codes as text', async () => {
  const vm = require('node:vm');
  const { cardFields, drawCard, renderCardData } = require('../src/core/telegramCard');
  const draws = [];
  const texts = [];
  const context = {
    measureText: (text) => ({ width: [...text].length * 20 }), fillRect() {},
    createLinearGradient: () => ({ addColorStop() {} }),
    beginPath() {}, roundRect() {}, fill() {}, save() {}, restore() {}, arc() {}, clip() {},
    fillText: (text, x, y) => texts.push({ text, x, y }),
    drawImage: (image, x, y, w, h) => draws.push({ src: image.src, x, y, w, h }),
  };
  class Image {
    naturalWidth = 40;
    naturalHeight = 40;
    set src(value) {
      this.value = value;
      if (value) queueMicrotask(() => value === 'bad' ? this.onerror() : this.onload());
    }
    get src() { return this.value; }
  }
  const data = cardFields({
    name: 'A', text: 'before[smile]after[smile] [bad]',
    emojiData: [{ text: '[smile]', dataUrl: 'good' }, { text: '[bad]', dataUrl: 'bad' }],
  });
  const result = await vm.runInNewContext(`(() => {
    const drawCard = ${drawCard.toString()};
    return (${renderCardData.toString()})(data);
  })()`, {
    Image, setTimeout, clearTimeout, document: { createElement: () => ({
      getContext: () => context, toDataURL: () => 'data:image/png;base64,AA==',
    }) }, data,
  });
  assert.equal(draws.length, 2);
  assert.ok(draws.every((draw) => draw.src === 'good' && draw.w === 32 && draw.h === 32));
  assert.ok(texts.some((text) => text.text === 'before' && text.x < draws[0].x));
  assert.ok(texts.some((text) => text.text === 'after' && text.x > draws[0].x));
  assert.ok(texts.some((text) => text.text.includes('[bad]')));
  assert.match(result.emojiErrors[0], /\[bad\].*decoding failed/);
  draws.length = 0;
  texts.length = 0;
  const wrapped = { ...data, body: 'X'.repeat(36) + '[smile]end', emojiData: [{ text: '[smile]', dataUrl: 'good' }] };
  await vm.runInNewContext(`(() => {
    const drawCard = ${drawCard.toString()};
    return (${renderCardData.toString()})(data);
  })()`, {
    Image, setTimeout, clearTimeout, document: { createElement: () => ({
      getContext: () => context, toDataURL: () => 'data:image/png;base64,AA==',
    }) }, data: wrapped,
  });
  assert.equal(draws[0].x, 78, 'an emoji that does not fit starts a new line');
  assert.ok(draws[0].y > texts.find((text) => text.text === 'X'.repeat(36)).y);
});

test('web direct Telegram alerts retain Bilibili emoji metadata', async () => {
  const { createEngine } = require('../src/web/engine');
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
  const requests = [];
  const engine = createEngine({ store: new WebStore(), http: async (url) => {
    requests.push(url);
    return { ok: true, status: 200, body: png, headers: { 'content-type': 'image/png' } };
  } });
  engine.manager.settings.forward = { enabled: false, telegramToken: 'TOK', telegramChat: '42' };
  engine.manager.settings.telegram = { alerts: true, urgentOnly: false };
  const url = 'https://i0.hdslb.com/bfs/emote/smile.png';
  const result = await engine.manager.forwarder.send({ kind: 'post', source: 'bilibiliDynamic', text: '[smile]', extra: { emojis: [{ text: '[smile]', url }] } });
  assert.ok(requests.includes(url));
  assert.equal(result.tg.ok, false, 'Node does not provide a canvas');
  engine.stop();
});

test('native WebView HTTP returns bytes for raw emoji downloads', async () => {
  const { nativeHttp } = require('../src/web/engine');
  const prior = global.window;
  let request;
  global.window = { Capacitor: { Plugins: { Http: { request: async (opts) => {
    request = opts;
    return { status: 200, data: 'iVBORw==', headers: { 'content-type': 'image/png' } };
  } } } } };
  try {
    const result = await nativeHttp()('https://i0.hdslb.com/bfs/emote/smile.png', { raw: true });
    assert.equal(request.responseType, 'arraybuffer');
    assert.deepEqual([...result.body], [0x89, 0x50, 0x4e, 0x47]);
  } finally {
    if (prior === undefined) delete global.window;
    else global.window = prior;
  }
});

test('serialized card rendering fits the cover below the body and falls back explicitly on decoding failure', async () => {
  const vm = require('node:vm');
  const { drawCard, renderCardData } = require('../src/core/telegramCard');
  for (const fail of [false, true]) {
    const draws = [];
    const texts = [];
    const canvas = {
      getContext: () => ({
        measureText: (text) => ({ width: text.length * 20 }), fillRect() {},
        createLinearGradient: () => ({ addColorStop() {} }),
        beginPath() {}, roundRect() {}, fill() {}, save() {}, restore() {}, arc() {}, clip() {},
        fillText: (text, x, y) => texts.push({ text, y }),
        drawImage: (image, x, y, w, h) => draws.push({ x, y, w, h }),
      }),
      toDataURL: () => 'data:image/png;base64,AA==',
    };
    class Image {
      naturalWidth = 1600;
      naturalHeight = 900;
      set src(value) {
        if (value) queueMicrotask(() => fail ? this.onerror() : this.onload());
      }
    }
    const result = await vm.runInNewContext(`(() => {
      const drawCard = ${drawCard.toString()};
      return (${renderCardData.toString()})(data);
    })()`, {
      Image, setTimeout, clearTimeout, document: { createElement: () => canvas },
      data: { heading: '开播', body: 'Kanoa', coverDataUrl: 'data:image/png;base64,AA==' },
    });
    assert.equal(result.dataUrl, 'data:image/png;base64,AA==');
    if (fail) {
      assert.match(result.coverError, /decoding failed/);
      assert.equal(draws.length, 0);
    } else {
      assert.equal(result.coverError, '');
      assert.equal(draws.length, 1);
      const cover = draws[0];
      assert.equal(cover.w / cover.h, 1600 / 900, 'the cover is not cropped or stretched');
      assert.ok(cover.x >= 78 && cover.x + cover.w <= 822);
      assert.ok(texts.find((line) => line.text === 'Kanoa').y < cover.y, 'text must be above the cover');
    }
  }
});

test('serialized card renders an avatar and reports decoding failures independently of the cover', async () => {
  const vm = require('node:vm');
  const { drawCard, renderCardData } = require('../src/core/telegramCard');
  const draws = [];
  const ctx = {
    measureText: (text) => ({ width: text.length * 20 }), fillRect() {}, fillText() {},
    createLinearGradient: () => ({ addColorStop() {} }),
    beginPath() {}, roundRect() {}, fill() {}, save() {}, restore() {}, arc() {}, clip() {},
    drawImage: (image) => draws.push(image.src),
  };
  class Image {
    naturalWidth = 100;
    naturalHeight = 100;
    set src(value) {
      this.value = value;
      if (value) queueMicrotask(() => value === 'bad-avatar' ? this.onerror() : this.onload());
    }
    get src() { return this.value; }
  }
  const render = (avatarDataUrl) => vm.runInNewContext(`(() => {
    const drawCard = ${drawCard.toString()};
    return (${renderCardData.toString()})(data);
  })()`, {
    Image, setTimeout, clearTimeout, document: { createElement: () => ({
      getContext: () => ctx, toDataURL: () => 'data:image/png;base64,AA==',
    }) }, data: { name: 'A', event: '直播开播', body: 'Title', coverDataUrl: 'cover', avatarDataUrl },
  });
  assert.equal((await render('avatar')).avatarError, '');
  assert.deepEqual(draws, ['avatar', 'cover']);
  draws.length = 0;
  const failed = await render('bad-avatar');
  assert.match(failed.avatarError, /decoding failed/);
  assert.equal(failed.coverError, '');
  assert.deepEqual(draws, ['cover']);
});

test('generated card delivery retries and saves a migrated group id', async () => {
  const chats = [];
  let saved;
  const bot = new TelegramBot({
    getConfig: () => ({ forward: { telegramToken: 'TOK', telegramChat: '-987654321' } }),
    renderCard: async () => ({ buffer: Uint8Array.from([137, 80]), type: 'image/png' }),
    http: async (_url, opts) => {
      const body = opts.body.toString();
      const chat = body.match(/name="chat_id"\r\n\r\n([^\r]+)/)[1];
      chats.push(chat);
      return chat === '-987654321'
        ? { ok: false, status: 400, json: { ok: false, description: 'group chat was upgraded to a supergroup chat' } }
        : { ok: true, status: 200, json: { ok: true } };
    },
    hooks: { setChatId: async (chat) => { saved = chat; } },
    log: () => {},
  });
  assert.equal((await bot.sendAlert({ text: '内容' })).ok, true);
  assert.deepEqual(chats, ['-987654321', '-100987654321']);
  assert.equal(saved, '-100987654321');
});

test('card renderer wraps and visibly marks content that exceeds the image limit', () => {
  const { drawCard, cardFields } = require('../src/core/telegramCard');
  const drawn = [];
  const ctx = { measureText: (s) => ({ width: [...s].length * 20 }), fillRect() {}, fillText: (s) => drawn.push(s),
    createLinearGradient: () => ({ addColorStop() {} }), beginPath() {}, roundRect() {}, fill() {}, save() {},
    restore() {}, arc() {}, clip() {} };
  const canvas = { getContext: () => ctx, toDataURL: () => 'data:image/png;base64,AA==' };
  const previous = global.document;
  global.document = { createElement: () => canvas };
  try {
    const data = cardFields({ kind: 'live_end', source: 'bilibiliLive', name: 'A', text: '字'.repeat(5000), extra: { startTs: Date.now() - 7200000, endTs: Date.now(), durationMin: 120 } });
    assert.match(data.heading, /本场时长/);
    drawCard(data);
    assert.ok(drawn.includes('… 内容过长，请查看原文'));
    assert.ok(canvas.height < 5000);
  } finally {
    if (previous === undefined) delete global.document;
    else global.document = previous;
  }
});

test('picture cards include post images and distinct avatars, and retain notification details', async () => {
  const { cardFields } = require('../src/core/telegramCard');
  const jpeg = Buffer.concat([Buffer.from([255, 216, 255, 224]), Buffer.alloc(1500, 7)]);
  const seen = [];
  let rendered;
  const bot = new TelegramBot({
    getConfig: () => ({ forward: { telegramToken: 'TOK', telegramChat: '42' } }),
    renderCard: async (input) => { rendered = cardFields(input); return { buffer: Uint8Array.from([137, 80]), type: 'image/png' }; },
    http: async (url) => {
      seen.push(url);
      return url.includes('img.example')
        ? { ok: true, status: 200, body: url.includes('avatar') ? jpeg.subarray(0, 100) : jpeg, headers: { 'content-type': 'image/jpeg' } }
        : { ok: true, status: 200, json: { ok: true } };
    },
  });
  const result = await bot.sendAlert({ kind: 'post', source: 'twitter', name: 'A & B',
    text: 'Post content', images: ['https://img.example/post.jpg'], avatar: 'https://img.example/avatar.jpg',
    url: 'https://x.com/a/1' });
  assert.equal(result.ok, true);
  assert.equal(rendered.name, 'A & B');
  assert.equal(rendered.event, '新推文');
  assert.equal(rendered.body, 'Post content');
  assert.ok(rendered.coverDataUrl.startsWith('data:image/jpeg;base64,'));
  assert.ok(rendered.avatarDataUrl.startsWith('data:image/jpeg;base64,'));
  assert.equal(seen.length, 3);
});

test('card footer shows post time without repeating the source and retains live details', () => {
  const { cardFields, drawCard } = require('../src/core/telegramCard');
  const { fmtCN } = require('../src/core/timefmt');
  const ts = Date.now() - 86400000;
  const input = { kind: 'post', source: 'bilibiliDynamic', name: 'A', text: 'Post', ts };
  const card = cardFields(input);
  const drawn = [];
  const context = {
    measureText: (s) => ({ width: [...s].length * 20 }), fillRect() {}, fillText: (s, x, y) => drawn.push({ s, x, y }),
    createLinearGradient: () => ({ addColorStop() {} }), beginPath() {}, roundRect() {}, fill() {}, save() {},
    restore() {}, arc() {}, clip() {},
  };
  const previous = global.document;
  global.document = { createElement: () => ({ getContext: () => context, toDataURL: () => 'data:image/png;base64,AA==' }) };
  try {
    drawCard(card);
  } finally {
    if (previous === undefined) delete global.document;
    else global.document = previous;
  }
  assert.equal(drawn.filter((line) => line.s === 'B站动态').length, 1);
  assert.ok(drawn.some((line) => line.s === `发布时间：${fmtCN(ts)}` && line.y > 168));
  assert.equal(cardFields({ ...input, extra: { tsApprox: true } }).footer[0], `发布时间：≈${fmtCN(ts)}`);
  assert.equal(cardFields({ ...input, extra: { timeUnknown: true } }).footer[0], '发布时间：未知');
  assert.equal(cardFields({ ...input, ts: 0 }).footer[0], '发布时间：未知');
  const live = cardFields({ kind: 'live_end', source: 'bilibiliLive', name: 'A', accountId: '123',
    startTs: ts, endTs: ts + 3600000, durationMin: 60 });
  assert.equal(live.source, 'B站');
  assert.ok(live.footer.some((line) => line.includes('本场时长')));
  assert.ok(live.footer.includes('房间 123'));
  assert.ok(!live.footer.some((line) => line.includes('B站')));
});

test('web direct alerts and sample alerts preserve post timestamps and uncertainty', async () => {
  const { createEngine } = require('../src/web/engine');
  const engine = createEngine({ store: new WebStore(), http: async () => ({ ok: true, json: { ok: true } }) });
  const original = TelegramBot.prototype.sendAlert;
  let received;
  TelegramBot.prototype.sendAlert = async function (fields) { received = fields; return { ok: true }; };
  try {
    engine.manager.settings.forward = { enabled: false, telegramToken: 'TOK', telegramChat: '42' };
    engine.manager.settings.telegram = { alerts: true, urgentOnly: false };
    const ts = Date.now() - 10000;
    const item = { kind: 'post', source: 'youtube', accountId: 'x', ts, url: 'https://example.com',
      images: ['https://example.com/image.jpg'], extra: { timeUnknown: true, tsApprox: true } };
    await engine.manager.forwarder.send(item);
    assert.equal(received.ts, ts);
    assert.equal(received.extra.timeUnknown, true);
    assert.equal(received.extra.tsApprox, true);
    engine.manager.items = [item];
    const sample = engine.manager.sampleAlert();
    assert.equal(sample.ts, ts);
    assert.equal(sample.extra.timeUnknown, true);
    assert.equal(sample.extra.tsApprox, true);
  } finally {
    TelegramBot.prototype.sendAlert = original;
    engine.stop();
  }
});

test('live card favors the stream title and retains room and session details', () => {
  const { cardFields } = require('../src/core/telegramCard');
  const now = Date.now();
  const card = cardFields({ kind: 'live_end', source: 'bilibiliLive', name: '棠果Anthea',
    accountId: '1764823434', title: '⏹ B站直播结束', text: '「影之刃零」gogogo',
    startTs: now - 3600000, endTs: now });
  assert.equal(card.name, '棠果Anthea');
  assert.equal(card.event, '已下播');
  assert.equal(card.body, '「影之刃零」gogogo');
  assert.match(card.heading, /房间 1764823434/);
  assert.match(card.heading, /本场时长/);
});

test('an unavailable avatar uses a fallback without blocking delivery', async () => {
  const logs = [];
  const bot = new TelegramBot({
    getConfig: () => ({ forward: { telegramToken: 'TOK', telegramChat: '42' } }),
    renderCard: async (fields) => {
      assert.equal(fields.avatarDataUrl, undefined);
      return { buffer: Uint8Array.from([137, 80]), type: 'image/png' };
    },
    http: async (url) => url.includes('img.example') ? { ok: false, status: 403 } : { ok: true, status: 200, json: { ok: true } },
    log: (message) => logs.push(message),
  });
  assert.equal((await bot.sendAlert({ name: 'A', avatar: 'https://img.example/avatar.jpg' })).ok, true);
  assert.ok(logs.some((message) => /avatar unavailable/.test(message)));
});

test('web card uploads use FormData and reject a Telegram ok:false response', async () => {
  const previous = global.document;
  global.document = {};
  let form;
  try {
    const bot = new TelegramBot({
      getConfig: () => ({ forward: { telegramToken: 'TOK', telegramChat: '42' } }),
      renderCard: async () => ({ buffer: Uint8Array.from([137, 80]), type: 'image/png' }),
      http: async (_url, opts) => { form = opts.body; return { ok: true, status: 200, json: { ok: false, description: 'rejected' } }; },
      log: () => {},
    });
    const result = await bot.sendAlert({ name: 'A', text: '正文', url: 'https://x.com/a/1' });
    assert.equal(result.ok, false);
    assert.match(result.error, /rejected/);
    assert.equal(form.get('caption'), '【新内容】 A\nhttps://x.com/a/1');
    assert.equal(form.get('photo').name, 'card.png');
  } finally {
    if (previous === undefined) delete global.document;
    else global.document = previous;
  }
});
