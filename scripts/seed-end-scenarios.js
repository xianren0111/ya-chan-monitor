'use strict';
// seeds end/start scenarios for a visual check of 下播 messaging
const fs = require('fs');
const path = require('path');
const d = process.argv[2] || '/tmp/seedend';
fs.mkdirSync(d, { recursive: true });
const now = Date.now();

const items = [
  {
    id: 'bilibiliLive:25760587:S',
    source: 'bilibiliLive',
    accountId: '25760587',
    accountLabel: 'やーちゃん · 直播 25760587',
    talent: 'yahchan',
    kind: 'live_start',
    title: '🔴 B站开播了！',
    text: '蓝色星原',
    url: 'https://live.bilibili.com/25760587',
    ts: now - 40 * 60000,
    images: [],
    live: true,
    metrics: { online: 8000 },
    extra: { startTs: now - 40 * 60000, startSource: 'platform', runningMin: 40, pollDelayMin: 1 },
    read: true,
  },
  {
    id: 'bilibiliLive:22529843:E',
    source: 'bilibiliLive',
    accountId: '22529843',
    accountLabel: '卡诺娅Kanoa · 直播 22529843',
    talent: 'kanoa',
    kind: 'live_end',
    title: '⏹ B站直播结束',
    text: '因缘精灵三测',
    url: 'https://live.bilibili.com/22529843',
    ts: now - 10 * 60000,
    images: [],
    live: false,
    metrics: {},
    extra: { startTs: now - 190 * 60000, endTs: now - 95 * 60000, durationMin: 95, endApprox: true, unwatchedMin: 95 },
    read: true,
  },
  {
    id: 'bilibiliLive:999:F',
    source: 'bilibiliLive',
    accountId: '999',
    accountLabel: '小小桃纸哟 · 直播 999',
    talent: 'taozi',
    kind: 'live_end',
    title: '⏹ B站直播结束',
    text: '崩铁3.4主线！！',
    url: 'https://live.bilibili.com/999',
    ts: now - 5 * 60000,
    images: [],
    live: false,
    metrics: {},
    extra: { startTs: now - 241 * 60000, endTs: now - 41 * 60000, durationMin: 200 },
    read: true,
  },
];
const settings = {
  version: 2,
  general: {
    backfillDays: 30,
    theme: 'dark',
    fontScale: 115,
    layout: 'list',
    notifications: true,
    sound: true,
    notifyOnLive: true,
    notifyOnLiveStart: true,
    notifyOnLiveEnd: true,
    liveEndSilent: true,
    liveEndQuietHours: true,
    quietHours: { enabled: false, from: '23:00', to: '07:00' },
    keywordAlerts: ['开播', '直播'],
  },
  talents: [
    { key: 'yahchan', name: 'やーちゃん', enabled: true, biliUid: '1377545740', biliRoom: '25760587', youtubeHandle: '@Ya-chan', missEvanId: 37680929, missEvanRoom: 869215180, xHandles: [] },
    { key: 'kanoa', name: '卡诺娅Kanoa', enabled: true, biliUid: '688053738', biliRoom: '22529843', youtubeHandle: '', missEvanId: 0, missEvanRoom: 0, xHandles: [] },
    { key: 'taozi', name: '小小桃纸哟', enabled: true, biliUid: '999000111', biliRoom: '999', youtubeHandle: '', missEvanId: 0, missEvanRoom: 0, xHandles: [] },
  ],
  bilibiliLive: { enabled: false }, bilibiliDynamic: { enabled: false }, twitter: { enabled: false }, youtube: { enabled: false }, qq: { enabled: false }, missevan: { enabled: false },
  browser: {}, forward: { enabled: false, provider: 'ntfy' }, telegram: {}, network: {},
};
fs.writeFileSync(path.join(d, 'items.json'), JSON.stringify(items));
fs.writeFileSync(path.join(d, 'settings.json'), JSON.stringify(settings));
fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify({ seen: {} }));
console.log('seeded', d, items.length, 'rows');
