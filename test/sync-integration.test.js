'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Manager } = require('../src/core/manager');
const { WebStore } = require('../src/web/webStore');
const { LanSyncServer } = require('../src/main/lanSyncServer');
const { exchangeWithDesktop } = require('../src/core/lanSyncClient');
const { newPairingCode } = require('../src/core/syncCrypto');
const { settingsValues } = require('../src/core/syncSettings');

test('paired peers preserve local credentials and merge offline edits across reconnects', async () => {
  const code = newPairingCode();
  const desktop = new Manager({ store: new WebStore() });
  const phone = new Manager({ store: new WebStore() });
  desktop.saveSettings({ forward: { telegramToken: 'desktop-secret' } });
  phone.saveSettings({ forward: { telegramToken: 'phone-secret' } });
  desktop.configureLocalSync('desktop', code, newPairingCode());
  phone.configureLocalSync('phone', code, newPairingCode());
  const server = new LanSyncServer({
    code,
    exchange: async (payload) => {
      if (payload.paired) desktop.applyLocalSyncRecords(payload.records);
      return { records: desktop.settings.localSync.records };
    },
  });
  const transport = {
    discover: async () => ({ peers: [{ host: '192.168.1.2', port: 8791 }] }),
    exchange: async ({ envelope }) => ({ envelope: await server.process(envelope) }),
  };
  const sync = async () => {
    const local = phone.settings.localSync;
    const response = await exchangeWithDesktop(transport, code, { paired: local.paired, records: local.records });
    phone.applyLocalSyncRecords(response.records);
  };
  try {
    await sync();
    phone.saveSettings({ talents: [{ key: 'yahchan', name: 'Updated name' }] });
    desktop.saveSettings({ general: { sound: false } });
    await sync();
    await sync();
    assert.equal(phone.settings.general.sound, false);
    assert.equal(desktop.settings.talents.find((p) => p.key === 'yahchan').name, 'Updated name');
    assert.equal(desktop.settings.forward.telegramToken, 'desktop-secret');
    assert.equal(phone.settings.forward.telegramToken, 'phone-secret');
    assert.deepEqual(settingsValues(phone.settings), settingsValues(desktop.settings));
  } finally {
    desktop.stop();
    phone.stop();
  }
});
