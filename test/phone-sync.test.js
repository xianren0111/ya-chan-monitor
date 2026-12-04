'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Manager } = require('../src/core/manager');
const { WebStore } = require('../src/web/webStore');
const { newPairingCode } = require('../src/core/syncCrypto');
const { LanSyncServer } = require('../src/main/lanSyncServer');
const { exchangeDesktop, recordAlert } = require('../src/core/syncExchange');
const { PhoneSync } = require('../src/web/phoneSync');
const { createEngine } = require('../src/web/engine');

test('phone synchronizes settings, history and alerts across disconnect and reconnect', async () => {
  const code = newPairingCode();
  const desktop = new Manager({ store: new WebStore() });
  const phone = new Manager({ store: new WebStore() });
  desktop.configureLocalSync('desktop', code, newPairingCode());
  phone.configureLocalSync('phone', code, newPairingCode());
  const server = new LanSyncServer({
    code,
    claimRequest: (...args) => desktop.claimLocalSyncRequest(...args),
    exchange: async (payload) => exchangeDesktop(desktop, payload),
  });

  let online = true;
  const transport = {
    discover: async () => ({ peers: online ? [{ host: '192.168.1.1', port: 8791 }] : [] }),
    exchange: async ({ envelope }) => ({ envelope: await server.process(envelope) }),
  };
  let connected = 0;
  let disconnected = 0;
  const alerts = [];
  const sync = new PhoneSync({ manager: phone, transport,
    connected: () => connected++, disconnected: () => disconnected++,
    alert: async (item) => alerts.push(item.id), changed: () => {}, log: () => {},
  });

  try {
    await sync.start();
    assert.equal(phone.settings.localSync.paired, true);
    assert.equal(connected, 1);
    const item = { id: 'twitter:user:1', source: 'twitter', accountId: 'user', nativeId: '1', ts: Date.now(), kind: 'post', text: 'hello' };
    recordAlert(desktop, item);
    await sync.exchange(sync.generation);
    await sync.exchange(sync.generation);
    assert.deepEqual(alerts, [item.id]);
    assert.equal(phone.items.find((row) => row.id === item.id).read, true);
    online = false;
    await sync.exchange(sync.generation);
    assert.equal(disconnected, 1);
    phone.saveSettings({ general: { sound: false } });
    online = true;
    await sync.exchange(sync.generation);
    assert.equal(desktop.settings.general.sound, false);
    assert.equal(sync.status.connected, true);
    assert.deepEqual(alerts, [item.id]);
  } finally {
    sync.stop();
    desktop.stop();
    phone.stop();
  }
});

test('Android engine pairing pauses monitoring, receives a notification and resumes offline', async (t) => {
  const code = newPairingCode();
  const desktop = new Manager({ store: new WebStore() });
  for (const source of ['twitter', 'bilibiliDynamic', 'bilibiliLive', 'youtube', 'twitch', 'qq', 'missevan']) desktop.settings[source].enabled = false;
  desktop.configureLocalSync('desktop', code, newPairingCode());
  const server = new LanSyncServer({ code, exchange: async (payload) => exchangeDesktop(desktop, payload) });
  let online = true;
  const scheduled = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { Capacitor: {
    isPluginAvailable: (name) => name === 'LanSync',
    Plugins: {
      LanSync: {
        discover: async () => ({ peers: online ? [{ host: '192.168.1.1', port: 8791 }] : [] }),
        exchange: async ({ envelope }) => ({ envelope: await server.process(envelope) }),
      },
      LocalNotifications: {
        checkPermissions: async () => ({ display: 'granted' }),
        schedule: async (args) => { scheduled.push(args); },
      },
    },
  } } });
  t.after(() => previous ? Object.defineProperty(globalThis, 'window', previous) : delete globalThis.window);
  const store = new WebStore();
  const settings = structuredClone(desktop.settings);
  delete settings.localSync;
  store.replaceSettings(settings);
  const engine = createEngine({ store });
  try {
    await engine.start();
    const paired = await engine.localSyncPair(code);
    assert.equal(paired.connected, true);
    assert.equal(engine.manager.syncSuspended, true);
    const item = { id: 'twitter:user:42', source: 'twitter', accountId: 'user', nativeId: '42', ts: Date.now(), kind: 'post', text: 'notification' };
    recordAlert(desktop, item);
    await engine.localSyncNow();
    assert.equal(scheduled.length, 1);
    assert.equal(engine.manager.items[0].id, item.id);
    online = false;
    await engine.localSyncNow();
    assert.equal(engine.manager.syncSuspended, false);
    assert.equal((await engine.localSyncStatus()).connected, false);
  } finally {
    engine.stop();
    desktop.stop();
  }
});

test('phone can independently monitor and forward while paired without forwarding the same synced alert twice', async (t) => {
  const code = newPairingCode();
  const desktop = new Manager({ store: new WebStore() });
  for (const source of ['twitter', 'bilibiliDynamic', 'bilibiliLive', 'youtube', 'twitch', 'qq', 'missevan']) desktop.settings[source].enabled = false;
  desktop.configureLocalSync('desktop', code, newPairingCode());
  const server = new LanSyncServer({ code, exchange: async (payload) => exchangeDesktop(desktop, payload) });
  let online = true;
  let notificationFails = false;
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { Capacitor: {
    isPluginAvailable: (name) => name === 'LanSync',
    Plugins: {
      LanSync: {
        discover: async () => ({ peers: online ? [{ host: '192.168.1.1', port: 8791 }] : [] }),
        exchange: async ({ envelope }) => ({ envelope: await server.process(envelope) }),
      },
      LocalNotifications: { checkPermissions: async () => ({ display: 'granted' }), schedule: async () => {
        if (notificationFails) throw new Error('notification unavailable');
      } },
    },
  } } });
  t.after(() => previous ? Object.defineProperty(globalThis, 'window', previous) : delete globalThis.window);
  const store = new WebStore();
  const settings = structuredClone(desktop.settings);
  delete settings.localSync;
  store.replaceSettings(settings);
  let engine = createEngine({ store });
  const sent = [];
  const attachForwarder = () => {
    engine.manager.forwarder = { enabled: true, send: async (item) => { sent.push(item.id); return { ok: true }; } };
  };
  attachForwarder();
  try {
    await engine.start();
    await engine.localSyncPair(code);
    assert.equal(engine.manager.syncSuspended, true);
    assert.equal((await engine.localSyncStatus()).independentForwarding, false);
    await assert.rejects(engine.localSyncSetIndependentForwarding('yes'), /Invalid/);
    await engine.localSyncSetIndependentForwarding(true);
    assert.equal(engine.manager.syncSuspended, false);
    assert.equal((await engine.tgStart()).ok, false);
    assert.equal(desktop.settings.phoneSync.independentForwarding, false);

    const synced = { id: 'twitter:user:101', source: 'twitter', accountId: 'user', nativeId: '101', ts: Date.now(), kind: 'post', text: 'synced first' };
    recordAlert(desktop, synced);
    await engine.localSyncNow();
    await engine.localSyncNow();
    assert.deepEqual(sent, [synced.id]);
    assert.equal(engine.manager.accept([synced], 'twitter', false).length, 0);

    const local = { ...synced, id: 'twitter:user:102', nativeId: '102', text: 'phone first' };
    engine.manager.publish(engine.manager.accept([local], 'twitter', false));
    recordAlert(desktop, local);
    await engine.localSyncNow();
    assert.deepEqual(sent, [synced.id, local.id]);

    const failedNotification = { ...synced, id: 'twitter:user:104', nativeId: '104' };
    notificationFails = true;
    recordAlert(desktop, failedNotification);
    await engine.localSyncNow();
    await engine.localSyncNow();
    assert.deepEqual(sent, [synced.id, local.id, failedNotification.id]);
    assert.match((await engine.localSyncStatus()).error, /notification unavailable/);
    notificationFails = false;
    await engine.localSyncNow();
    assert.deepEqual(sent, [synced.id, local.id, failedNotification.id]);

    engine.stop();
    engine = createEngine({ store });
    attachForwarder();
    await engine.start();
    assert.equal((await engine.localSyncStatus()).independentForwarding, true);
    assert.equal(engine.manager.syncSuspended, false);
    await engine.localSyncSetIndependentForwarding(false);
    assert.equal(engine.manager.syncSuspended, true);
    const disabled = { ...synced, id: 'twitter:user:103', nativeId: '103' };
    recordAlert(desktop, disabled);
    await engine.localSyncNow();
    assert.deepEqual(sent, [synced.id, local.id, failedNotification.id]);
    online = false;
    await engine.localSyncNow();
    assert.equal(engine.manager.syncSuspended, false);
    online = true;
    await engine.localSyncNow();
    assert.equal(engine.manager.syncSuspended, true);
  } finally {
    engine.stop();
    desktop.stop();
  }
});
