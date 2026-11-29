'use strict';
/**
 * Offline fixtures so the WebView build can be demoed and CI-verified without
 * network (Bilibili/X block browser origins via CORS anyway). Activate with
 * ?offline=1 — the desktop app never uses this file.
 */
const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <title>やーちゃん /Ya-chan</title>
 <entry>
  <id>yt:video:OFFLINE0001</id><yt:videoId>OFFLINE0001</yt:videoId><yt:channelId>UC5k7bnDqybM_etGKfVMXWvQ</yt:channelId>
  <title>【オフライン】デモ用の配信アーカイブ</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=OFFLINE0001"/>
  <published>2026-11-27T09:00:00+00:00</published><updated>2026-11-27T09:30:00+00:00</updated>
  <media:group><media:title>【オフライン】デモ用の配信アーカイブ</media:title>
   <media:thumbnail url="https://i.ytimg.com/vi/OFFLINE0001/hqdefault.jpg"/>
   <media:description>offline demo description</media:description><media:statistics views="1234"/></media:group>
 </entry>
</feed>`;

const ROOMS = {
  25760587: { uid: 1377545740, live_status: 1, title: '【Ya酱/蓝色星原】デモ配信', user_cover: '', online: 1200, attention: 183707, live_time: '2026-11-27 21:00:00', area_name: '蓝色星原：旅谣' },
  22529843: { uid: 688053738, live_status: 0, title: '天命人酸败修仙大乱斗！', user_cover: '', online: 0, attention: 83390, live_time: '0000-00-00 00:00:00', area_name: '游戏之星' },
};

const NAMES = { 1377545740: 'やーちゃん_Ya酱', 688053738: '卡诺娅Kanoa' };

const TWEETS = {
  yahchan88: [
    { id_str: 'OFF1', full_text: '今夜21:00から配信やります～！YouTubeとbilibili同時🌺', created_at: 'Fri Nov 27 12:30:00 +0000 2026', favorite_count: 412, retweet_count: 33, views: { count: '20000' }, entities: { media: [{ media_url_https: 'https://pbs.twimg.com/media/OFFLINE1.jpg' }] } },
    { id_str: 'OFF2', full_text: '沖縄そば食べた', created_at: 'Thu Nov 26 10:00:00 +0000 2026', favorite_count: 120 },
  ],
  yaaahchan888: [{ id_str: 'OFF3', full_text: 'サブ垢です〜', created_at: 'Wed Nov 25 10:00:00 +0000 2026', favorite_count: 60 }],
};

const DYNAMICS = {
  1377545740: [
    { id: 900000001, type: 'DYNAMIC_TYPE_DRAW', modules: { module_author: { name: 'やーちゃんOfficial', mid: 1377545740, pub_time: 1764259200, face: '' }, module_dynamic: { desc: { type: 'DYNAMIC_TYPE_DRAW', text: '今日は21:00から配信です🌺' }, major: { draw: { pics: [{ img_url: 'https://i0.hdslb.com/bfs/demo.jpg' }] } }, interaction: { like: { count: 88 } } } } },
    { id: 900000002, type: 'DYNAMIC_TYPE_LIVE_RCMD', modules: { module_author: { name: 'やーちゃんOfficial', mid: 1377545740, pub_time: 1764259500 }, module_dynamic: { desc: { type: 'DYNAMIC_TYPE_LIVE_RCMD' }, major: { live: { title: '开播啦', room_id: 25760587, cover: 'https://i0.hdslb.com/bfs/live.jpg' } } } } },
  ],
  688053738: [
    { id: 900000011, type: 'DYNAMIC_TYPE_WORD', modules: { module_author: { name: '卡诺娅Kanoa', mid: 688053738, pub_time: 1764258000 }, module_dynamic: { desc: { type: 'DYNAMIC_TYPE_WORD', text: '今晚打游戏，直播间见～ #星塔旅人#' } } } },
  ],
};

/** an http(url, opts) -> core/util-shaped responses, plus a sent-message log */
function makeOfflineHttp() {
  const sent = [];
  const json = (obj) => ({ ok: true, status: 200, text: JSON.stringify(obj), json: obj, headers: {} });
  return Object.assign(
    async (url) => {
      if (url.includes('/x/frontend/finger/spi')) return json({ code: 0, data: { b_3: 'OFFLINEBUVID', b_4: 'B4' } });
      if (url.includes('web-interface/nav')) return json({ code: 0, data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' } } });
      if (url.includes('feed/space')) {
        const mid = Number((url.match(/host_mid=(\d+)/) || [])[1]);
        return json({ code: 0, data: { items: DYNAMICS[mid] || [], offset: 'off', has_more: false } });
      }
      if (url.includes('Room/get_info')) return json({ code: 0, data: ROOMS[Number((url.match(/room_id=(\d+)/) || [])[1])] || { live_status: 0, title: '', uid: 0 } });
      if (url.includes('Master/info')) {
        const uid = Number((url.match(/uid=(\d+)/) || [])[1]);
        return json({ code: 0, data: { info: { uid, uname: NAMES[uid] || 'unknown', face: 'https://i0.hdslb.com/bfs/face/demo.jpg', official_verify: { desc: 'bilibili直播高能主播' } } } });
      }
      if (url.includes('/feeds/videos.xml')) return { ok: true, status: 200, text: RSS, json: null, headers: {} };
      if (url.includes('live_stream') || url.includes('/youtubei/')) return { ok: false, status: 404, text: '', json: null, headers: {} };
      if (url.includes('watch?v=')) return { ok: true, status: 200, text: RSS, json: null, headers: {} };
      if (url.includes('users/by/username')) {
        const u = (url.match(/username\/(\w+)/) || [])[1];
        return json({ data: { id: u === 'yahchan88' ? '111' : '222', username: u } });
      }
      if (url.includes('/2/users/') && url.includes('/tweets')) {
        const uid = (url.match(/users\/(\d+)\/tweets/) || [])[1];
        const list = uid === '111' ? TWEETS.yahchan88 : TWEETS.yaaahchan888;
        return json({
          data: list.map((t) => ({ id: t.id_str, text: t.full_text, created_at: new Date(t.created_at).toISOString(), public_metrics: { like_count: t.favorite_count, retweet_count: t.retweet_count, reply_count: 4, impression_count: Number(t.views && t.views.count) || 0 }, attachments: t.entities ? { photos: (t.entities.media || []).map((m) => ({ url: m.media_url_https })) } : undefined })),
        });
      }
      if (url.includes('ntfy.sh') || url.includes('/notify')) {
        sent.push({ url, at: Date.now() });
        return json({ ok: true });
      }
      return { ok: false, status: 404, text: 'offline: unmapped ' + url, json: null, headers: {} };
    },
    { sent, offline: true }
  );
}

module.exports = { makeOfflineHttp, RSS, ROOMS, TWEETS, DYNAMICS };
