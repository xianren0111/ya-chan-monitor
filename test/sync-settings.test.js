'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalize } = require('../src/core/config');
const { recordChanges, mergeRecords } = require('../src/core/syncRecords');
const { settingsValues, applySettingsRecords } = require('../src/core/syncSettings');
const { Manager } = require('../src/core/manager');
const { WebStore } = require('../src/web/webStore');
const { newPairingCode } = require('../src/core/syncCrypto');
const { redact } = require('../src/core/config');

test('sync settings omit credentials and retain local secrets when applied', () => {
  const desktop = normalize({ forward: { telegramToken: 'desktop-secret' }, twitter: { bearer: 'desktop-bearer' } });
  const phone = normalize({ forward: { telegramToken: 'phone-secret' }, twitter: { bearer: 'phone-bearer' } });
  const records = recordChanges([], settingsValues(desktop), 'desktop', 100);
  const serialized = JSON.stringify(records);
  assert.doesNotMatch(serialized, /desktop-secret|desktop-bearer/);
  const result = applySettingsRecords(phone, records);
  assert.equal(result.forward.telegramToken, 'phone-secret');
  assert.equal(result.twitter.bearer, 'phone-bearer');
  assert.deepEqual(result.talents, desktop.talents);
});

test('sync settings merge offline edits, deletion and extra account overrides', () => {
  const desktop = normalize({});
  desktop.talentsComplete = true;
  desktop.twitter.accounts.push({ key: 'extra', username: 'extra', label: 'extra' });
  const base = recordChanges([], settingsValues(desktop), 'desktop', 100);
  const phone = structuredClone(desktop);
  phone.talents[0].name = 'New name';
  const phoneRecords = recordChanges(base, settingsValues(phone), 'phone', 200);
  desktop.talents = desktop.talents.slice(0, 1);
  desktop.twitter.accounts = desktop.twitter.accounts.filter((account) => account.talent !== 'kanoa' && account.key !== 'extra');
  const desktopRecords = recordChanges(base, settingsValues(desktop), 'desktop', 300);
  const merged = applySettingsRecords(phone, mergeRecords(phoneRecords, desktopRecords));
  assert.deepEqual(merged.talents.map((person) => person.key), [desktop.talents[0].key]);
  assert.equal(merged.talents[0].name, 'New name');
  assert.equal(merged.twitter.accounts.some((account) => account.key === 'extra'), false);
});

test('sync settings reject unexpected and malformed values', () => {
  const local = normalize({});
  assert.throws(() => applySettingsRecords(local, [{ key: 'preference:twitter:bearer', value: { value: 'secret' } }]), /Unknown sync/);
  assert.throws(() => applySettingsRecords(local, [{ key: 'person:a', value: { key: 'a', name: 'A', token: 'secret' } }]), /Invalid sync field/);
  assert.throws(() => applySettingsRecords(local, [{ key: 'preference:general:notifications', value: { value: 'yes' } }]), /Invalid sync preference/);
  assert.throws(() => applySettingsRecords(local, []), /Incomplete sync settings snapshot/);
});

test('paired changes persist with their versions and first phone sync adopts desktop settings', () => {
  const code = newPairingCode();
  const desktopStore = new WebStore();
  const desktop = new Manager({ store: desktopStore });
  desktop.configureLocalSync('desktop', code, newPairingCode());
  desktop.saveSettings({ general: { sound: false } });
  const restarted = new Manager({ store: desktopStore });
  assert.equal(restarted.settings.localSync.records.find((r) => r.key === 'preference:general:sound').value.value, false);
  assert.equal(redact(restarted.settings).localSync.code, '__SET__');
  assert.equal(redact(restarted.settings).localSync.records, undefined);
  const phone = new Manager({ store: new WebStore() });
  phone.saveSettings({ forward: { telegramToken: 'phone-secret' } });
  phone.configureLocalSync('phone', code, newPairingCode());
  phone.applyLocalSyncRecords(restarted.settings.localSync.records);
  assert.equal(phone.settings.general.sound, false);
  assert.equal(phone.settings.forward.telegramToken, 'phone-secret');
  assert.equal(phone.settings.localSync.paired, true);
  desktop.stop();
  phone.stop();
});

test('failed sync settings persistence does not commit the edit or version', () => {
  const store = new WebStore();
  const manager = new Manager({ store });
  manager.configureLocalSync('desktop', newPairingCode(), newPairingCode());
  const before = structuredClone(manager.settings);
  store.replaceSettings = () => { throw new Error('quota exceeded'); };
  assert.throws(() => manager.saveSettings({ general: { sound: false } }), /quota exceeded/);
  assert.deepEqual(manager.settings, before);
  manager.stop();
});

test('unchanged exchanges do not keep resetting monitoring timers', (t) => {
  const manager = new Manager({ store: new WebStore() });
  manager.configureLocalSync('desktop', newPairingCode(), newPairingCode());
  const reschedule = t.mock.method(manager, 'reschedule');
  manager.applyLocalSyncRecords(structuredClone(manager.settings.localSync.records));
  assert.equal(reschedule.mock.callCount(), 0);
  manager.stop();
});
