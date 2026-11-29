'use strict';
// Seeds a profile with representative rows so the M3 layout can be screenshotted/audited.
const fs = require('fs');
const path = require('path');

const dir = process.argv[2];
const layout = process.argv[3] || 'list';
fs.mkdirSync(dir, { recursive: true });
const now = Date.now();
const mk = (over) => ({
  read: false,
  star: false,
  extra: {},
  metrics: {},
  images: [],
  live: false,
  kind: 'post',
  ...over,
});
const items = [
  mk({ id: 'bilibiliDynamic:1:A', source: 'bilibiliDynamic', accountId: '1377545740', accountLabel: 'やーちゃん · B站动态', talent: 'yahchan', kind: 'post', title: '图片动态', text: '11月28日（周六）中国时间21：00 ~ START!\n今天蓝色星原旅谣一周年，一起来庆祝吧~！\n晚上还有猫耳限定YASMR哟～ ♡ 记得提前蹲守！', url: 'https://t.bilibili.com/1', ts: now - 40 * 60000, images: ['https://i0.hdslb.com/1.jpg', 'https://i0.hdslb.com/2.jpg', 'https://i0.hdslb.com/3.jpg'], extra: { timeUnknown: false } }),
  mk({ id: 'youtube:UC:B', source: 'youtube', accountId: 'UC1', accountLabel: 'やーちゃん (@Ya-chan)', talent: 'yahchan', kind: 'video', title: '【ゼンゼロ】はじめてのゼンレスゾーンゼロ！エージェント紹介をチェック', text: '真実を、天より高く！新エージェントの紹介動画を見て実況します。', url: 'https://www.youtube.com/watch?v=B', ts: now - 3 * 3600000, images: ['https://i.ytimg.com/B/hq720.jpg'], metrics: { views: 15200 } }),
  mk({ id: 'twitter:C', source: 'twitter', accountId: 'yaaahchan888', accountLabel: 'やーちゃん (@yaaahchan888)', talent: 'yahchan', kind: 'post', title: '', text: 'まさかのセシリア先生！？😲✨今天一定要试试新角色！', url: 'https://x.com/yaaahchan888/status/1', ts: now - 26 * 3600000 }),
  mk({ id: 'bilibiliLive:D', source: 'bilibiliLive', accountId: '25760587', accountLabel: 'やーちゃん · 直播 25760587', talent: 'yahchan', kind: 'live_start', title: '🔴 开播 · 探索未知的大美少女', text: '正在直播', url: 'https://live.bilibili.com/25760587', ts: now - 52 * 3600000, live: true, metrics: { online: 2100 } }),
  mk({ id: 'bilibiliDynamic:E', source: 'bilibiliDynamic', accountId: '688053738', accountLabel: '卡诺娅Kanoa · B站动态', talent: 'kanoa', kind: 'post', title: '转发', text: '这根本不是捉宠游戏！因缘精灵三测体验杂谈\n我玩下来感觉捉宠和自走棋的真的占比不是很高啊！大家在评论区聊一聊自己的游玩体验~~~\n原动态：卡诺娅Kanoa 的原动态', url: 'https://t.bilibili.com/2', ts: now - 2 * 86400000, images: ['https://i0.hdslb.com/E.jpg'] }),
  mk({ id: 'missevan:F', source: 'missevan', accountId: '37680929', accountLabel: 'やーちゃん · 猫耳FM', talent: 'yahchan', kind: 'post', title: '声音', text: '【#999】やーちゃんの雑談配信 2026.11.27', url: 'https://www.missevan.com/sound/1', ts: now - 46 * 3600000, images: ['https://fm.sheila.sbs/x.jpg'] }),
  mk({ id: 'bilibiliDynamic:NOTAG', source: 'bilibiliDynamic', accountId: '999000111', accountLabel: '', talent: '', kind: 'post', title: '转发 · 原动态', text: '一条没有人员标记的旧条目', url: 'https://t.bilibili.com/999', ts: now - 20 * 60000 }),
  mk({ id: 'bilibiliDynamic:G', source: 'bilibiliDynamic', accountId: '1377545740', accountLabel: 'やーちゃん · B站动态', talent: 'yahchan', kind: 'post', title: '图文', text: '一条很长用来验证折叠的正文。'.repeat(14), url: 'https://www.bilibili.com/opus/9', ts: now - 5 * 86400000, images: ['https://i0.hdslb.com/G.jpg'] }),
];
const settings = {
  version: 2,
  general: { backfillDays: 30, maxItems: 600, theme: 'light', fontScale: 115, density: 'comfortable', layout, notifications: true, sound: true, keywordAlerts: ['直播'] },
  talents: [
    { key: 'yahchan', name: 'やーちゃん', enabled: true, biliUid: '1377545740', biliRoom: '25760587', xHandles: ['yahchan88', 'yaaahchan888'], youtubeHandle: '@Ya-chan', missEvanId: 37680929, missEvanRoom: 869215180 },
  ],
  twitter: { enabled: false, accounts: [] },
  bilibiliDynamic: { enabled: false, accounts: [] },
  bilibiliLive: { enabled: false, accounts: [] },
  youtube: { enabled: false, accounts: [] },
  qq: { enabled: false, mode: 'clipboard', accounts: [] },
  missevan: { enabled: false, accounts: [] },
  browser: { enabled: true },
  forward: { enabled: false, provider: 'ntfy' },
};
fs.writeFileSync(path.join(dir, 'items.json'), JSON.stringify(items));
fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings));
fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ seen: {} }));
console.log('seeded', dir, 'layout=', layout, 'rows=', items.length);
