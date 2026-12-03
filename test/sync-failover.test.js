'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Manager, ADAPTERS } = require('../src/core/manager');
const { WebStore } = require('../src/web/webStore');

test('desktop takeover discards late checks even if the phone resumes first', async (t) => {
  const events = [];
  const manager = new Manager({ store: new WebStore(), onEvent: (kind, item) => events.push({ kind, item }) });
  for (const adapter of ADAPTERS) manager.settings[adapter.source].enabled = adapter.source === 'twitter';
  manager.settings.twitter.accounts = [{ key: 'example', username: 'example', enabled: true }];
  const adapter = manager.adapter('twitter');
  let release;
  t.mock.method(adapter, 'check', async (ctx) => {
    await new Promise((resolve) => { release = resolve; });
    ctx.state.sinceId = 'late';
    return { ok: true, items: [{ id: 'twitter:example:1', source: 'twitter', accountId: 'example', nativeId: '1', ts: Date.now() }] };
  });
  const pending = manager.check('twitter');
  assert.equal(typeof release, 'function');
  manager.setSyncSuspended(true);
  assert.equal((await manager.check('twitter')).skipped, 'desktop monitoring');
  assert.equal(manager.ingest({ text: 'message' }).reason, 'desktop monitoring');
  manager.settings.twitter.enabled = false;
  manager.setSyncSuspended(false);
  release();
  await pending;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(manager.items.length, 0);
  assert.equal(manager.stateFor('twitter', 'example').sinceId, undefined);
  assert.equal(events.filter((event) => event.kind === 'item:new').length, 0);
  manager.stop();
});

test('desktop takeover prevents an in-flight forced sync from raising a live alert', async (t) => {
  const events = [];
  const manager = new Manager({ store: new WebStore(), onEvent: (kind, item) => events.push({ kind, item }) });
  for (const adapter of ADAPTERS) manager.settings[adapter.source].enabled = adapter.source === 'twitch';
  manager.settings.twitch.accounts = [{ key: 'example', username: 'example', enabled: true }];
  const adapter = manager.adapter('twitch');
  let release;
  t.mock.method(adapter, 'check', async () => {
    await new Promise((resolve) => { release = resolve; });
    const item = { id: 'twitch:example:1', source: 'twitch', accountId: 'example', nativeId: '1', ts: Date.now(), kind: 'live_start', live: true };
    return { ok: true, items: [item], liveStartItem: item };
  });
  const pending = manager.resync('twitch');
  assert.equal(typeof release, 'function');
  manager.setSyncSuspended(true);
  manager.settings.twitch.enabled = false;
  manager.setSyncSuspended(false);
  release();
  await pending;
  assert.equal(manager.items.length, 0);
  assert.equal(events.filter((event) => event.kind === 'item:new').length, 0);
  manager.stop();
});
