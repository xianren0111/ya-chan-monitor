'use strict';

const { normalize } = require('./config');

const SOURCES = ['twitter', 'bilibiliDynamic', 'bilibiliLive', 'youtube', 'twitch', 'qq', 'missevan'];
const PERSON = ['key', 'name', 'enabled', 'biliUid', 'biliRoom', 'xHandles', 'youtubeHandle',
  'youtubeChannelId', 'twitchHandle', 'missEvanId', 'missEvanRoom', 'qqChannel', 'qqGroups', 'face'];
const ACCOUNT = ['key', 'label', 'labelCustom', 'talent', 'talentName', 'enabled', 'mid', 'roomId',
  'username', 'handle', 'channelId', 'missEvanId', 'missevanId', 'uid', 'live', 'match'];
const PREFERENCES = {
  general: ['notifications', 'sound', 'notifyOnPosts', 'notifyOnLive', 'notifyOnUpload',
    'notifyOnLiveStart', 'notifyOnLiveEnd', 'liveEndSilent', 'liveEndQuietHours',
    'quietHours', 'keywordAlerts', 'onlyMentions'],
  telegram: ['alerts', 'urgentOnly', 'silent', 'preview'],
  forward: ['sendLive', 'sendPosts', 'sendVideos', 'telegramPhoto', 'telegramPreview', 'telegramLink'],
};

function pick(value, fields) {
  const out = {};
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(value, field) && value[field] !== undefined) {
      out[field] = structuredClone(value[field]);
    }
  }
  return out;
}

function keyPart(value) {
  if (typeof value !== 'string' || !value || value.length > 512) throw new Error('Invalid sync identity');
  return encodeURIComponent(value);
}

function settingsValues(settings) {
  const values = [];
  values.push({ key: 'order:people', value: { keys: (settings.talents || []).map((person) => String(person.key)) } });
  for (const person of settings.talents || []) {
    values.push({ key: `person:${keyPart(person.key)}`, value: pick(person, PERSON) });
  }
  for (const source of SOURCES) {
    const config = settings[source] || {};
    values.push({ key: `source:${source}`, value: { enabled: !!config.enabled } });
    values.push({ key: `order:${source}`, value: { keys: (config.accounts || []).map((account) => String(account.key)) } });
    for (const account of config.accounts || []) {
      values.push({ key: `account:${source}:${keyPart(String(account.key || ''))}`, value: pick(account, ACCOUNT) });
    }
  }
  for (const [group, fields] of Object.entries(PREFERENCES)) {
    for (const field of fields) {
      if (settings[group] && settings[group][field] !== undefined) {
        values.push({ key: `preference:${group}:${field}`, value: { value: structuredClone(settings[group][field]) } });
      }
    }
  }
  return values;
}

function validField(field, value) {
  if (['enabled', 'labelCustom', 'live'].includes(field)) return typeof value === 'boolean';
  if (['xHandles', 'qqGroups', 'match'].includes(field)) {
    return Array.isArray(value) && value.length <= 100 && value.every((item) => typeof item === 'string' && item.length <= 4096);
  }
  return (typeof value === 'string' && value.length <= 4096) ||
    (typeof value === 'number' && Number.isFinite(value)) || value === null;
}

function validateFields(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid sync setting');
  for (const [field, item] of Object.entries(value)) {
    if (!fields.includes(field) || !validField(field, item)) throw new Error(`Invalid sync field: ${field}`);
  }
}

function validPreference(group, field, value) {
  if (group === 'general' && field === 'quietHours') {
    return value && typeof value === 'object' && !Array.isArray(value) &&
      Object.keys(value).every((key) => ['enabled', 'from', 'to'].includes(key)) &&
      typeof value.enabled === 'boolean' && typeof value.from === 'string' && typeof value.to === 'string' &&
      /^\d{2}:\d{2}$/.test(value.from) && /^\d{2}:\d{2}$/.test(value.to);
  }
  if (group === 'general' && field === 'keywordAlerts') {
    return Array.isArray(value) && value.length <= 1000 && value.every((item) => typeof item === 'string' && item.length <= 4096);
  }
  return typeof value === 'boolean';
}

function applySettingsRecords(settings, records) {
  if (!Array.isArray(records) || records.length > 20000) throw new Error('Invalid sync settings records');
  const next = structuredClone(settings);
  const people = [];
  const accounts = Object.fromEntries(SOURCES.map((source) => [source, []]));
  const orders = {};
  const keys = new Set();
  for (const record of records) {
    if (!record || typeof record.key !== 'string' || keys.has(record.key)) throw new Error('Invalid sync setting key');
    keys.add(record.key);
    const parts = record.key.split(':');
    if (parts[0] === 'person' && parts.length === 2) {
      if (record.value === null) continue;
      validateFields(record.value, PERSON);
      if (keyPart(record.value.key) !== parts[1] || typeof record.value.name !== 'string') throw new Error('Invalid sync person');
      const local = (settings.talents || []).find((person) => person.key === record.value.key) || {};
      const retained = Object.fromEntries(Object.entries(local).filter(([field]) => !PERSON.includes(field)));
      people.push({ ...retained, ...structuredClone(record.value) });
    } else if (parts[0] === 'account' && parts.length === 3 && SOURCES.includes(parts[1])) {
      if (record.value === null) continue;
      validateFields(record.value, ACCOUNT);
      if (keyPart(String(record.value.key || '')) !== parts[2]) throw new Error('Invalid sync account');
      const local = (settings[parts[1]].accounts || []).find((account) => String(account.key) === String(record.value.key)) || {};
      const retained = Object.fromEntries(Object.entries(local).filter(([field]) => !ACCOUNT.includes(field)));
      accounts[parts[1]].push({ ...retained, ...structuredClone(record.value) });
    } else if (parts[0] === 'order' && parts.length === 2 && (parts[1] === 'people' || SOURCES.includes(parts[1]))) {
      const value = record.value;
      if (!value || Object.keys(value).length !== 1 || !Array.isArray(value.keys) ||
          value.keys.length > 5000 || value.keys.some((key) => typeof key !== 'string' || !key || key.length > 512) ||
          new Set(value.keys).size !== value.keys.length) throw new Error('Invalid sync order');
      orders[parts[1]] = value.keys;
    } else if (parts[0] === 'source' && parts.length === 2 && SOURCES.includes(parts[1])) {
      if (!record.value || Object.keys(record.value).length !== 1 || typeof record.value.enabled !== 'boolean') throw new Error('Invalid sync source');
      next[parts[1]].enabled = record.value.enabled;
    } else if (parts[0] === 'preference' && parts.length === 3 &&
        PREFERENCES[parts[1]] && PREFERENCES[parts[1]].includes(parts[2])) {
      if (record.value === null) continue;
      if (!record.value || Object.keys(record.value).length !== 1 ||
          !validPreference(parts[1], parts[2], record.value.value)) throw new Error('Invalid sync preference');
      next[parts[1]][parts[2]] = structuredClone(record.value.value);
    } else {
      throw new Error('Unknown sync setting key');
    }
  }
  if (!keys.has('order:people') || SOURCES.some((source) => !keys.has(`source:${source}`) || !keys.has(`order:${source}`))) {
    throw new Error('Incomplete sync settings snapshot');
  }
  const orderRows = (rows, order) => {
    const index = new Map((order || []).map((key, position) => [key, position]));
    return rows.sort((a, b) => (index.get(String(a.key)) ?? Number.MAX_SAFE_INTEGER) - (index.get(String(b.key)) ?? Number.MAX_SAFE_INTEGER));
  };
  next.talents = orderRows(people, orders.people);
  next.talentsComplete = true;
  for (const source of SOURCES) next[source].accounts = orderRows(accounts[source], orders[source]);
  next.bilibiliLive.rooms = accounts.bilibiliLive;
  return normalize(next);
}

module.exports = { settingsValues, applySettingsRecords };
