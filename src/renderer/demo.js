'use strict';
/* Browser-preview stand-in for the Electron preload (npm run webdev).
   It replays a realistic state snapshot so the UI can be inspected in a plain
   browser; inside the desktop app this file is inert because window.yw exists. */
(function () {
  if (window.yw) return;

  const now = Date.now();
  const mk = (o) => ({
    read: false, kind: 'post', live: false, metrics: {}, images: [], extra: {}, author: '',
    avatar: '', title: '', text: '', ts: now, ...o,
  });

  const items = [
    mk({
      id: 'youtube:UC5k7@Ya-chan:M2sBNNSkl80', source: 'youtube', accountId: 'UC5k7bnDqybM_etGKfVMXWvQ',
      accountLabel: 'やーちゃん /Ya-chan', kind: 'video',
      title: '【アズールプロミリア】本日リリース！完全初見でプロミリアの世界へ冒険に行くぞ～！【アズプロ／Vtuber／やーちゃん】',
      text: '✨みんなへお願い✨\n🌺高評価 🌺配信中のコメント 🌺共有ボタンでどれかサイトに共有\n\n▼YouTubeとbilibili同時配信中です！\nhttps://live.bilibili.com/25760587\n\nうちなー沖縄県民VTuberのやーと申します(*´ω｀*)',
      url: 'https://www.youtube.com/watch?v=M2sBNNSkl80', ts: now - 42 * 60000,
      images: ['https://i2.ytimg.com/vi/M2sBNNSkl80/hqdefault.jpg'], metrics: { views: 3527 },
      extra: { channelId: 'UC5k7bnDqybM_etGKfVMXWvQ' },
    }),
    mk({
      id: 'twitter:yahchan88:1861200100', source: 'twitter', accountId: 'yahchan88',
      accountLabel: 'やーちゃん (@yahchan88)', author: '@yahchan88',
      text: '今日は21:00から青い星原の配信やります〜！\nYouTubeとbilibili同時に配信するで～🌺\nはいさーい٩(🌺・ω・)ﾉ',
      title: '', url: 'https://x.com/yahchan88/status/1861200100', ts: now - 96 * 60000,
      images: ['https://pbs.twimg.com/media/GDl9xTxaAAE0g2Q?format=jpg&name=medium'],
      metrics: { likes: 812, reposts: 44, comments: 61, views: 41200 },
    }),
    mk({ talent: 'yahchan', id: 'bilibiliDynamic:1377545740:1234567890', source: 'bilibiliDynamic', accountId: '1377545740',
      accountLabel: 'やーちゃん 空间动态', author: 'やーちゃんOfficial', kind: 'post',
      title: '图文动态', text: '蓝色星原今日上线！晚上9点直播间见～ YouTube 同发\n#蓝色星原# #虚拟主播#',
      url: 'https://t.bilibili.com/1234567890', ts: now - 132 * 60000,
      images: ['https://i0.hdslb.com/bfs/new_dyn/coverexamplename.jpg'],
      metrics: { likes: 356, comments: 88 }, extra: { via: 'api', topics: '#蓝色星原# #虚拟主播#' },
    }),
    mk({
      talent: 'yahchan',
      id: 'bilibiliLive:25760587:start', source: 'bilibiliLive', accountId: '25760587',
      accountLabel: 'B站直播间 25760587', kind: 'live_start', live: true,
      title: '🔴 B站开播了！', text: '【Ya酱/蓝色星原】探索未知的大美少女和大奇波～',
      url: 'https://live.bilibili.com/25760587', ts: now - 3 * 3600000 + 9 * 60000,
      images: ['https://i0.hdslb.com/bfs/live/new_room_cover/d54e9d20283f258ddd18ecdb63cdb6a442f45ee8.jpg'],
      metrics: { online: 2140, followers: 183707 }, extra: { area: '蓝色星原：旅谣' },
    }),
    mk({
      talent: 'yahchan',
      id: 'qq:channelA:9911', source: 'qq', accountId: 'qq-main', accountLabel: 'QQ 频道', kind: 'post',
      author: '小助手', title: '开播通知 bot', text: 'やーちゃん 现在正在直播，快来评论区！',
      url: '', ts: now - 3 * 3600000 + 4 * 60000,
      metrics: {}, extra: { via: 'bridge', channel: 'channelA' },
    }),
    mk({
      talent: 'yahchan',
      id: 'bilibiliLive:25760587:end', source: 'bilibiliLive', accountId: '25760587',
      accountLabel: 'B站直播间 25760587', kind: 'live_end',
      title: '⏹ B站直播结束', text: '【Ya酱/蓝色星原】探索未知的大美少女和大奇波～',
      url: 'https://live.bilibili.com/25760587', ts: now - 2 * 3600000,
      metrics: {}, extra: { durationMin: 174 },
    }),
    mk({
      id: 'twitter:yaaahchan888:1861188800', source: 'twitter', accountId: 'yaaahchan888',
      accountLabel: 'やーちゃん (sub) (@yaaahchan888)', author: '@yaaahchan888',
      text: '沖縄そば食べた🌺 今日もお仕事でした〜', ts: now - 6 * 3600000,
      url: 'https://x.com/yaaahchan888/status/1861188800',
      images: ['https://pbs.twimg.com/media/GDm0Aaaa.jpg'], metrics: { likes: 233, views: 9800 },
    }),
  ];

  const statuses = [
    { source: 'twitter', label: 'X (Twitter)', ok: false, detail: '失败: HTTP 429 | syndication:HTTP 429', hint: 'X 匿名抓取常返回 429。建议设置 API Bearer / Cookie，或用内置浏览器登录一次。', ts: now - 120000, next: now + 60000, strategy: 'auto' },
    { source: 'bilibiliDynamic', label: 'Bilibili 动态', ok: true, detail: '2 人共 12 条动态 · api', hint: '', ts: now - 45000, next: now + 140000, strategy: 'api' },
    { source: 'bilibiliLive', label: 'Bilibili 直播', ok: true, detail: '1 LIVE ·【Ya酱/蓝色星原】', hint: '', ts: now - 20000, next: now + 25000, live: false, strategy: 'api' },
    { source: 'youtube', label: 'YouTube', ok: true, detail: '最新：【アズールプロミリア】本日リリース！', hint: '', ts: now - 88000, next: now + 40000, live: false, strategy: 'rss+live_stream' },
    { source: 'qq', label: 'QQ 频道', ok: true, detail: '监听中 127.0.0.1:8789', hint: '', ts: now - 5000, next: 0, strategy: 'bridge' },
  ];

  const settings = {
    talents: [
      { key: 'yahchan', name: 'やーちゃん', enabled: true, biliUid: 1377545740, biliRoom: 25760587, xHandles: ['yahchan88', 'yaaahchan888'], youtubeHandle: '@Ya-chan', youtubeChannelId: 'UC5k7bnDqybM_etGKfVMXWvQ', qqChannel: '' },
      { key: 'kanoa', name: '卡诺娅Kanoa', enabled: true, biliUid: 688053738, biliRoom: 22529843, xHandles: [], youtubeHandle: '', youtubeChannelId: '', qqChannel: '' },
    ],
    general: {
      notifications: true, sound: true, notifyOnPosts: true, notifyOnUpload: true, notifyOnLive: true,
      quietHours: { enabled: true, from: '23:30', to: '07:00' },
      keywordAlerts: ['配信', '直播', 'LIVE', 'ガチャ', '緊急'], minimizeToTray: true, startHidden: false,
      autostart: false, maxItems: 600,
    },
    browser: { enabled: true, bilibiliCookies: '__SET__:abcd' },
    twitter: {
      enabled: true, intervalMs: 120000, strategy: 'auto', rssUrl: '',
      authCookie: '__SET__:9f2c', ct0: '', bearer: '',
      accounts: [
        { key: 'yahchan88', username: 'yahchan88', label: 'やーちゃん (@yahchan88)', enabled: true },
        { key: 'yaaahchan888', username: 'yaaahchan888', label: 'やーちゃん sub (@yaaahchan888)', enabled: true },
      ],
    },
    bilibiliDynamic: { enabled: true, intervalMs: 180000, strategy: 'auto', accounts: [{ key: '1377545740', mid: 1377545740, label: 'やーちゃん · B站动态', talent: 'yahchan', enabled: true }, { key: '688053738', mid: 688053738, label: '卡诺娅Kanoa · B站动态', talent: 'kanoa', enabled: true }] },
    bilibiliLive: { enabled: true, intervalMs: 45000, accounts: [{ key: '25760587', roomId: 25760587, label: 'やーちゃん · 直播 25760587', talent: 'yahchan', enabled: true }, { key: '22529843', roomId: 22529843, label: '卡诺娅Kanoa · 直播 22529843', talent: 'kanoa', enabled: true }], rooms: [{ key: '25760587', roomId: 25760587, label: 'B站直播间 25760587', enabled: true }] },
    youtube: { enabled: true, intervalMs: 120000, channelId: 'UC5k7bnDqybM_etGKfVMXWvQ', handle: '@Ya-chan', notifyUploads: true, accounts: [{ key: 'UC5k7bnDqybM_etGKfVMXWvQ', handle: '@Ya-chan', label: 'やーちゃん (@Ya-chan)', talent: 'yahchan', enabled: true }] },
    twitch: { enabled: true, intervalMs: 120000, accounts: [] },
    qq: { enabled: true, mode: 'bridge', bridgePort: 8789, bridgeToken: '', botAppId: '', botSecret: '', channelIds: [], accounts: [{ key: 'qq-yahchan', label: 'やーちゃん · QQ 频道', talent: 'yahchan', enabled: true }, { key: 'qq-kanoa', label: '卡诺娅Kanoa · QQ 频道', talent: 'kanoa', enabled: true }] },
  };

  const live = [
    { source: 'bilibiliLive', label: 'やーちゃん · 直播 25760587', talent: 'yahchan', live: false, startedAt: null, title: '【Ya酱/蓝色星原】探索未知的大美少女和大奇波～', detail: '手游 · 蓝色星原：旅谣', online: 0, url: 'https://live.bilibili.com/25760587' },
    { source: 'bilibiliLive', label: '卡诺娅Kanoa · 直播 22529843', talent: 'kanoa', live: true, startedAt: Date.now() - 31 * 60000, title: '天命人酸败修仙大乱斗！', detail: '游戏之星', online: 3412, url: 'https://live.bilibili.com/22529843' },
    { source: 'youtube', label: 'やーちゃん (@Ya-chan)', live: false, startedAt: null, title: '【アズールプロミリア】本日リリース！', detail: '最新投稿 42 分前', online: 0, url: 'https://www.youtube.com/@Ya-chan' },
  ];

  const logs = [
    { ts: now - 90000, level: 'info', msg: '监视启动 · 来源：twitter, bilibiliDynamic, bilibiliLive, youtube, qq' },
    { ts: now - 80000, level: 'info', msg: '[bilibiliLive/25760587] ok · live_status=0' },
    { ts: now - 60000, level: 'error', msg: '[twitter] syndication http 429 → 切换到 browser 策略' },
    { ts: now - 40000, level: 'info', msg: '[youtube] channelId resolved: UC5k7bnDqybM_etGKfVMXWvQ' },
    { ts: now - 30000, level: 'info', msg: '通知：🔴 开播 · B站直播间 25760587' },
  ];

  let historyStub = 0;
  let history = {
    bilibiliDynamic: { supported: true, oldest: Date.now() - 7 * 864e5, how: 'offset 游标翻页', accounts: [{ key: '1377545740', coveredFromTs: Date.now() - 7 * 864e5, hasMore: true }] },
    youtube: { supported: true, oldest: Date.now() - 7 * 864e5, how: 'innertube continuation', accounts: [{ key: 'UC5k7bnDqybM_etGKfVMXWvQ', coveredFromTs: Date.now() - 7 * 864e5, hasMore: true }] },
    twitter: { supported: true, oldest: 0, how: 'API v2 next_token / GraphQL cursor', accounts: [{ key: 'yahchan88', coveredFromTs: 0, hasMore: true }] },
    bilibiliLive: { supported: false, how: '直播间无公开历史接口，往期开播记录请用 B站动态回溯', accounts: [] },
    qq: { supported: true, how: '仅 REST 模式可翻页；推送模式只有实时消息', accounts: [] },
  };
  window.__DEMO_API__ = {
    demo: true,
    async state() {
      return {
        settings, statuses, items, live, unread: items.filter((i) => !i.read).length, paused: false,
        bridge: { port: 8789, running: true, stats: { received: 1 } },
        app: { version: '1.0.0', dataDir: '~/.config/yachan-watch', electron: '33.2 (preview mode)', chrome: '130' },
      };
    },
    async feed() { return items; },
    async markRead(ids) { const set = new Set(ids); items.forEach((i) => { if (!set.size || set.has(i.id)) i.read = true; }); return ids ? ids.length : items.length; },
    async clearFeed() { items.length = 0; return 0; },
    async setSettings(p) { return p; },
    async removeTalent() { return { ok: false, error: '预览模式不可用' }; },
    async check(s) { return { status: statuses.find((x) => x.source === s) }; },
    // 回溯 stub: adds a batch of older items so the control can be reviewed
    async loadOlder(source) {
      historyStub = (historyStub || 0) + 1;
      const base = Date.now() - (7 + historyStub * 7) * 864e5;
      const mkOld = (i) => ({
        id: source + ':hist:' + historyStub + ':' + i,
        source,
        accountId: 'demo',
        accountLabel: (source === 'youtube' ? 'やーちゃん (@Ya-chan)' : source === 'twitter' ? 'やーちゃん (@yahchan88)' : '卡诺娅Kanoa · B站动态'),
        talent: source === 'twitter' ? 'yahchan' : i % 2 ? 'kanoa' : 'yahchan',
        kind: source === 'youtube' ? 'video' : 'post',
        live: false,
        read: true,
        title: source === 'youtube' ? '【回溯】' + (historyStub * 10 + i) + ' 天前的配信アーカイブ' : '',
        text: '这是第 ' + historyStub + ' 次「载入更早」拿到的历史内容（' + (i + 1) + '）',
        url: 'https://example.com/' + i,
        ts: base - i * 3600000,
        images: [],
        metrics: { views: 1200 + i },
        extra: { via: 'history' },
      });
      const batch = Array.from({ length: 12 }, (_, i) => mkOld(i));
      items.unshift(...batch);
      if (!history) history = {};
      history[source] = { supported: true, oldest: base - 11 * 3600000, how: 'demo', accounts: [{ key: 'demo', coveredFromTs: base - 11 * 3600000, hasMore: historyStub < 4 }] };
      return { ok: true, source, results: [{ account: 'demo', ok: true, addedNow: batch.length, hasMore: historyStub < 4, oldestTs: base - 11 * 3600000 }] };
    },
    history: () => history,
    async loginBrowser(k) { return { ok: true, partition: k }; },
    async browserStatus() { return {}; },
    async exportJson() { return '~/Documents/yachan-watch-demo.json'; },
    async testNotify() { window.__DEMO_API__.pushTest(); return true; },
    async openExternal(u) { if (!location.href.startsWith('file:')) window.open(u, '_blank', 'noopener'); },
    async autostart() { return false; },
    async quit() {},
    async logTail() { return logs; },
    async inspectTalent(row) {
      const faces = { kanoa: 'https://i0.hdslb.com/bfs/face/0d9fd8d9efd739c5090ebcf730f0f001f1de7bf4.jpg', yahchan: '' };
      return { key: row.key, ok: true, uid: Number(row.biliUid) || 1, roomUid: Number(row.biliUid) || 1, roomMatchesUid: true, uname: row.name, face: faces[row.key] || '', roomTitle: '天命人酸败修仙大乱斗！', liveStatus: row.key === 'kanoa' ? 1 : 0, followers: row.key === 'kanoa' ? 83390 : 183707 };
    },
    on(ch, fn) {
      const key = ch === 'feed' ? '__feed__' : ch === 'status' ? '__status__' : ch === 'sound' ? '__sound__' : ch;
      (window.__DEMO_HANDLERS__ = window.__DEMO_HANDLERS__ || {})[key] = (window.__DEMO_HANDLERS__[key] || []).concat(fn);
      return () => { window.__DEMO_HANDLERS__[key] = window.__DEMO_HANDLERS__[key].filter((f) => f !== fn); };
    },
    pushTest() {
      const it = mk({
        id: 'test:' + Date.now(), source: 'bilibiliLive', accountId: '25760587',
        accountLabel: 'B站直播间 25760587', kind: 'live_start', live: true,
        title: '🔴 B站开播了！', text: '（这是一条演示通知）やーちゃん 開始配信！',
        url: 'https://live.bilibili.com/25760587', ts: Date.now(),
      });
      const h = (window.__DEMO_HANDLERS__ || {}).__feed__ || [];
      h.forEach((f) => f({ item: it, notify: true, urgent: true }));
    },
  };

  // a slow drip of "new" events makes the preview feel alive
  let ticked = 0;
  setInterval(() => {
    if (ticked++ % 3) return;
    const it = mk({
      id: 'qq:demo:' + Date.now(), source: 'qq', accountId: 'qq-main', accountLabel: 'QQ 频道',
      author: 'やーちゃん', text: '刚刚在频道里说：もう少しで配信始めるでー🌺', ts: Date.now() - 2000,
    });
    const h = (window.__DEMO_HANDLERS__ || {}).__feed__ || [];
    h.forEach((f) => f({ item: it, notify: true, urgent: false }));
  }, 20000);
})();
