'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('yw', {
  state: () => ipcRenderer.invoke('state:get'),
  feed: (f) => ipcRenderer.invoke('feed:get', f),
  markRead: (ids) => ipcRenderer.invoke('feed:read', ids),
  clearFeed: (s) => ipcRenderer.invoke('feed:clear', s),
  housekeepQQ: (options) => ipcRenderer.invoke('qq:housekeep', options),
  setSettings: (p) => ipcRenderer.invoke('settings:set', p),
  check: (s) => ipcRenderer.invoke('source:check', s),
  netTest: () => ipcRenderer.invoke('net:test'),
  selfCopied: (text) => ipcRenderer.invoke('clip:self', text),
  loadOlder: (source, accountKey) => ipcRenderer.invoke('history:load', { source, accountKey }),
  historyCoverage: () => ipcRenderer.invoke('history:coverage'),
  resync: (source, days) => ipcRenderer.invoke('engine:resync', { source, days }),
  integrity: () => ipcRenderer.invoke('app:integrity'),
  tgStatus: () => ipcRenderer.invoke('tg:status'),
  tgTest: () => ipcRenderer.invoke('tg:test'),
  tgSend: (text) => ipcRenderer.invoke('tg:send', text),
  tgSetChat: (chatId) => ipcRenderer.invoke('tg:setchat', chatId),
  tgStart: () => ipcRenderer.invoke('tg:start'),
  tgStop: () => ipcRenderer.invoke('tg:stop'),
  loginBrowser: (k) => ipcRenderer.invoke('browser:login', k),
  browserStatus: () => ipcRenderer.invoke('browser:status'),
  exportJson: () => ipcRenderer.invoke('export:json'),
  testNotify: () => ipcRenderer.invoke('notify:test'),
  openExternal: (u) => ipcRenderer.invoke('open:external', u),
  autostart: (on) => ipcRenderer.invoke('app:autostart', on),
  quit: () => ipcRenderer.invoke('app:quit'),
  pause: (on) => ipcRenderer.invoke('engine:pause', on),
  logTail: () => ipcRenderer.invoke('log:tail'),
  inspectTalent: (row) => ipcRenderer.invoke('talent:inspect', row),
  addTalent: (text) => ipcRenderer.invoke('talent:add', text),
  removeTalent: (key) => ipcRenderer.invoke('talent:remove', key),
  hydrateTalent: (row) => ipcRenderer.invoke('talent:hydrate', row),
  testForward: () => ipcRenderer.invoke('forward:test'),
  qqClipTest: (text) => ipcRenderer.invoke('qq:clip-test', text),
  qqClipStatus: () => ipcRenderer.invoke('qq:clip-status'),
  helperPaths: () => ipcRenderer.invoke('helperPaths'),
  clipCandidates: () => ipcRenderer.invoke('clip:candidates'),
  adoptCandidate: (index, talentKey) => ipcRenderer.invoke('clip:adopt', { index, talentKey }),
  forwardStats: () => ipcRenderer.invoke('forward:stats'),
  mobileStatus: () => ipcRenderer.invoke('mobile:status'),
  localSyncStatus: () => ipcRenderer.invoke('local-sync:status'),
  localSyncStart: () => ipcRenderer.invoke('local-sync:start'),
  localSyncStop: () => ipcRenderer.invoke('local-sync:stop'),
  qqGateway: () => ipcRenderer.invoke('qq:gateway-test'),
  on: (channel, fn) => {
    const map = { feed: 'feed:new', status: 'engine:status', sound: 'play:sound', paused: 'engine:paused' };
    const ch = map[channel] || channel;
    const listener = (_e, data) => fn(data);
    ipcRenderer.on(ch, listener);
    return () => ipcRenderer.removeListener(ch, listener);
  },
});
