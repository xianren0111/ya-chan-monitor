'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createNativeEngineBridge } = require('../src/web/nativeEngineBridge');

async function result(bridge, id) {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    const value = bridge.take(id);
    if (value !== null) return JSON.parse(value);
  }
  assert.fail('Bridge request did not settle');
}

test('native bridge passes arguments and consumes asynchronous engine results once', async () => {
  const bridge = createNativeEngineBridge({ check: async (source) => ({ source, count: 2 }) });
  bridge.start('1', 'check', ['bilibili']);
  assert.equal(bridge.take('1'), null);
  assert.deepEqual(await result(bridge, '1'), { ok: true, value: { source: 'bilibili', count: 2 } });
  assert.equal(bridge.take('1'), null);
});

test('native bridge reports engine errors and rejects unsupported methods and arguments', async () => {
  const bridge = createNativeEngineBridge({ check: async () => { throw new Error('network unavailable'); } });
  bridge.start('1', 'check', []);
  bridge.start('2', 'constructor', []);
  bridge.start('3', 'check', {});
  assert.deepEqual(await result(bridge, '1'), { ok: false, error: 'network unavailable' });
  assert.deepEqual(await result(bridge, '2'), { ok: false, error: 'Unsupported engine method' });
  assert.deepEqual(await result(bridge, '3'), { ok: false, error: 'Engine arguments must be an array' });
});

test('native bridge reports results that cannot be serialized', async () => {
  const circular = {};
  circular.self = circular;
  const bridge = createNativeEngineBridge({ state: () => circular });
  bridge.start('1', 'state', []);
  const response = await result(bridge, '1');
  assert.equal(response.ok, false);
  assert.match(response.error, /circular/i);
});

test('native bridge rejects duplicate IDs and ignores cancelled requests', async () => {
  let resolve;
  const bridge = createNativeEngineBridge({ state: () => new Promise((r) => { resolve = r; }) });
  bridge.start('1', 'state', []);
  assert.throws(() => bridge.start('1', 'state', []), /duplicate/);
  await new Promise((r) => setImmediate(r));
  bridge.cancel('1');
  resolve({ items: [] });
  await new Promise((r) => setImmediate(r));
  assert.equal(bridge.take('1'), null);
});

test('native monitor operations add and remove only the selected link and persist', async () => {
  const { createEngine } = require('../src/web/engine');
  const { WebStore } = require('../src/web/webStore');
  const values = new Map();
  const backend = {
    getItem: (key) => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
  const engine = createEngine({ store: new WebStore({ backend }), http: async () => ({ ok: false, status: 404 }) });
  const bridge = createNativeEngineBridge(engine);
  let changes = 0;
  engine.on('settings:changed', () => changes++);
  try {
    bridge.start('add', 'monitorAdd', ['https://www.twitch.tv/test_new_channel']);
    const added = (await result(bridge, 'add')).value;
    assert.equal(added.error, undefined);
    assert.ok(added.row);
    bridge.start('duplicate', 'monitorAdd', ['https://www.twitch.tv/test_new_channel']);
    assert.match((await result(bridge, 'duplicate')).value.error, /已在监控名单/);
    bridge.start('remove', 'monitorRemove', ['https://twitter.com/yahchan88']);
    const removed = (await result(bridge, 'remove')).value;
    assert.equal(removed.error, undefined);
    assert.equal(removed.entry.link, 'https://x.com/yahchan88');
    bridge.start('missing', 'monitorRemove', ['twitter:nonexistent']);
    assert.ok((await result(bridge, 'missing')).value.error);
    bridge.start('list', 'monitors', []);
    const list = (await result(bridge, 'list')).value;
    assert.ok(list.some((entry) => entry.link === 'https://www.twitch.tv/test_new_channel'));
    assert.ok(!list.some((entry) => entry.link === 'https://x.com/yahchan88'));
    assert.ok(list.some((entry) => entry.link === 'https://x.com/yaaahchan888'));
    assert.equal(changes, 2);
  } finally {
    engine.stop();
  }
  const restored = createEngine({ store: new WebStore({ backend }), http: async () => ({ ok: false, status: 404 }) });
  try {
    assert.ok(!restored.monitors().some((entry) => entry.link === 'https://x.com/yahchan88'));
    assert.ok(restored.monitors().some((entry) => entry.link === 'https://www.twitch.tv/test_new_channel'));
  } finally {
    restored.stop();
  }
});

test('native Telegram settings preserve a saved token when editing chat settings', async () => {
  const { createEngine } = require('../src/web/engine');
  const { WebStore } = require('../src/web/webStore');
  const engine = createEngine({ store: new WebStore(), http: async () => ({ ok: false, status: 404 }) });
  const bridge = createNativeEngineBridge(engine);
  try {
    bridge.start('set-token', 'setSettings', [{ forward: { telegramToken: 'test-secret', telegramChat: '123' }, telegram: { commands: false } }]);
    const first = (await result(bridge, 'set-token')).value;
    assert.equal(first.forward.telegramToken, '__SET__');
    bridge.start('set-chat', 'setSettings', [{ forward: { telegramChat: '456' } }]);
    const edited = (await result(bridge, 'set-chat')).value;
    assert.equal(edited.forward.telegramToken, '__SET__');
    assert.equal(edited.forward.telegramChat, '456');
    assert.equal(engine.manager.settings.forward.telegramToken, 'test-secret');
  } finally {
    engine.stop();
  }
});

test('native forwarding edits preserve and clear secrets and use saved settings for test delivery', async () => {
  const { createEngine } = require('../src/web/engine');
  const { WebStore } = require('../src/web/webStore');
  const requests = [];
  const engine = createEngine({
    store: new WebStore(),
    http: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, status: 200, text: '{}' };
    },
  });
  const bridge = createNativeEngineBridge(engine);
  try {
    bridge.start('configure', 'setSettings', [{ forward: {
      enabled: true, provider: 'ntfy', server: 'https://ntfy.example',
      topic: 'alerts', ntfyToken: 'test-secret', telegramToken: 'bot-secret',
    } }]);
    const configured = (await result(bridge, 'configure')).value.forward;
    assert.equal(configured.ntfyToken, '__SET__');
    assert.equal(configured.telegramToken, '__SET__');
    bridge.start('edit', 'setSettings', [{ forward: { topic: 'updated' } }]);
    assert.equal((await result(bridge, 'edit')).value.forward.ntfyToken, '__SET__');
    bridge.start('test', 'testForward', []);
    assert.equal((await result(bridge, 'test')).value.ok, true);
    assert.equal(requests.at(-1).url, 'https://ntfy.example/updated');
    assert.equal(requests.at(-1).options.headers.authorization, 'Bearer test-secret');
    bridge.start('clear', 'setSettings', [{ forward: { ntfyToken: '' } }]);
    const cleared = (await result(bridge, 'clear')).value.forward;
    assert.equal(cleared.ntfyToken, '');
    assert.equal(cleared.telegramToken, '__SET__');
  } finally {
    engine.stop();
  }
});

test('native person rename preserves monitored accounts and survives reload', async () => {
  const { createEngine } = require('../src/web/engine');
  const { WebStore } = require('../src/web/webStore');
  const values = new Map();
  const backend = {
    getItem: (key) => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
  const makeEngine = () => createEngine({ store: new WebStore({ backend }), http: async () => ({ ok: false, status: 404 }) });
  const engine = makeEngine();
  try {
    const bridge = createNativeEngineBridge(engine);
    const before = engine.manager.settings.talents.find((person) => person.key === 'yahchan');
    const handles = [...before.xHandles];
    bridge.start('rename', 'setSettings', [{ talents: [{ key: 'yahchan', name: 'Renamed' }] }]);
    const people = (await result(bridge, 'rename')).value.talents;
    const renamed = people.find((person) => person.key === 'yahchan');
    assert.equal(renamed.name, 'Renamed');
    assert.deepEqual(renamed.xHandles, handles);
    assert.equal(renamed.biliUid, before.biliUid);
    assert.equal(renamed.enabled, before.enabled);
    assert.equal(people.find((person) => person.key === 'kanoa').name, '卡诺娅Kanoa');
    assert.match(engine.manager.settings.twitter.accounts.find((account) => account.username === handles[0]).label, /^Renamed/);
  } finally {
    engine.stop();
  }
  const restored = makeEngine();
  try {
    assert.equal(restored.manager.settings.talents.find((person) => person.key === 'yahchan').name, 'Renamed');
  } finally {
    restored.stop();
  }
});
