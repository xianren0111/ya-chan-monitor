'use strict';
/**
 * MissEvan / 猫耳FM monitor (e.g. https://www.missevan.com/37680929/ = Ya酱's page).
 *
 * Endpoints discovered from the site's own JS bundles and verified live:
 *   GET /person/getusersound?user_id=&page_size=   声音(单集)
 *   GET /person/getuseralbum?user_id=&page_size=   音单/专辑
 *   GET /person/getuserimage?user_id=&page_size=   图片动态
 *   GET /dramaapi/getuserdramas?user_id=&page_size= 剧集
 *   GET /dramaapi/getdramaepisodes?drama_id=&page_size= 某剧最新集
 * All answer anonymously with {success, info:{Datas, pagination|hasMore}} and use
 * `user_id` + `page_size` (a wrong param silently returns an empty list — that is
 * why the status line reports the counts it saw).
 *
 * Second strategy (`browser`): the profile page renders its tabs through XHR, so a
 * logged-in in-app session can also scrape them; some accounts hide their sound
 * list from anonymous callers, and 更新提醒 then only works after login.
 */
const { makeItem } = require('../core/item');
const { http: defaultHttp } = require('../core/util');
const { toTs, normTs } = require('../core/timefmt');

const SOURCE = 'missevan';
const BASE = 'https://www.missevan.com';
const LIVE_RE = /开播|開播|直播|预告|预约|直播间|now live/i;

const FEEDS = [
  { key: 'sound', path: '/person/getusersound', label: '声音', kind: 'audio' },
  { key: 'drama', path: '/dramaapi/getuserdramas', label: '剧集', kind: 'drama' },
  { key: 'album', path: '/person/getuseralbum', label: '音单', kind: 'album' },
];

function pick(obj, keys) {
  for (const k of keys) {
    const v = obj && obj[k];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return '';
}
function imgOf(d) {
  const raw = pick(d, ['cover', 'cover_url', 'image', 'img', 'thumbnail', 'pic', 'cover_url_small']);
  const s = String(raw || '');
  if (!s) return '';
  if (s.startsWith('http')) return s.replace(/\?.*$/, '');
  return s.startsWith('//') ? 'https:' + s : `https://cover.misscdn.cn${s.startsWith('/') ? '' : '/'}${s}`.replace(/([a-z0-9!]{20,})_?.*$/, '$1');
}
const DATE_KEYS = ['created_at', 'created_time', 'ctime', 'last_update', 'last_updated', 'updated_at', 'time', 'pub_time', 'date'];
/**
 * MissEvan is stingy with dates: drama rows expose none at all and episode rows
 * return create_time/modified_time/date = 0 (verified live). So the item keeps
 * timeUnknown and a season/episode label instead of a fabricated timestamp.
 */
function tsOf(d) {
  for (const k of DATE_KEYS) {
    const v = d && d[k];
    if (!v || v === 0 || v === '0') continue;
    const n = normTs(v);
    if (n) return n;
    const t = toTs(String(v));
    if (t) return t;
  }
  return 0;
}
function urlOf(kind, d) {
  const id = pick(d, ['id', 'sound_id', 'drama_id', 'album_id', 'aud_id']);
  if (!id) return '';
  if (kind === 'drama') return `${BASE}/drama/${id}`;
  if (kind === 'album') return `${BASE}/album/${id}`;
  return `${BASE}/sound/${id}`;
}

/** one Datas row -> feed item */
function fromRow(row, feedKind, account) {
  const title = String(pick(row, ['title', 'name', 'sound_title', 'drama_title', 'album_title']) || '').trim();
  if (!title) return null;
  const intro = String(pick(row, ['intro', 'description', 'desc', 'content', 'summary']) || '').trim();
  const cnt = Number(pick(row, ['view_count', 'views', 'play_count', 'plays', 'listen_count'])) || 0;
  const newest = String(pick(row, ['newest', 'last_episode', 'episode_newest']) || '').trim();
  const eps = Number(pick(row, ['sound_count', 'episode_count', 'count', 'size'])) || 0;
  const ts = tsOf(row);
  const id = pick(row, ['id', 'sound_id', 'drama_id', 'album_id', 'aud_id']) || title;
  return makeItem({
    source: SOURCE,
    accountId: String(account.key),
    accountLabel: account.label || 'MissEvan',
    talent: account.talent || null,
    nativeId: String(id),
    id: `${SOURCE}:${account.key}:${id}`,
    kind: 'post',
    title,
    text: [intro && intro !== title ? intro.slice(0, 400) : '', eps ? `${eps} 集` : '', newest ? `更新至 ${newest} 集` : ''].filter(Boolean).join(' · '),
    url: urlOf(feedKind, row),
    author: account.label || 'MissEvan',
    ts: ts || Date.now(),
    images: [imgOf(row)].filter(Boolean),
    metrics: { views: cnt },
    live: LIVE_RE.test(title + intro),
    extra: {
      feed: feedKind,
      via: 'api',
      timeUnknown: !ts,
      newest,
      serialize: !!pick(row, ['serialize']),
      typeName: String(pick(row, ['type_name']) || ''),
    },
  });
}

async function fetchFeed(ctx, feed, uid, page = 1) {
  const { http, cfg } = ctx;
  const size = Math.min(50, Number(cfg.pageSize) || 30);
  const res = await http(`${BASE}${feed.path}?user_id=${uid}&page_size=${size}&page=${page}`, {
    headers: { referer: `${BASE}/${uid}/`, accept: 'application/json', cookie: ctx.missevanCookies || '' },
    retries: 1,
  });
  const info = res.json && res.json.info;
  if (!res.json || res.json.success === false) {
    const err = new Error((res.json && (res.json.info || res.json.msg)) || `http ${res.status}`);
    err.code = res.json && res.json.code;
    throw err;
  }
  const rows = (info && (info.Datas || info.dramas || info.sounds)) || [];
  const items = rows.map((r) => fromRow(r, feed.key, ctx.account)).filter(Boolean);
  const pg = (info && info.pagination) || {};
  const more = pg.hasMore !== undefined ? pg.hasMore : pg.has_more !== undefined ? pg.has_more : (pg.p || 1) < (pg.maxpage || 1) || rows.length >= size;
  return { items, hasMore: !!more };
}

/**
 * Browser-session fallback: read the hydrated profile tabs. Selectors are
 * deliberately several-way and the DOM sample is returned on failure, because
 * MissEvan's markup is not a documented interface.
 */
const SCRAPE = `(() => {
  const out = [];
  const SELS = ['[data-audio-id]', '.audio-list li', '.sound-list li', 'li[data-id]', '.list_item', '[class*="sound"] li', '.album_list li', '.drama-item'];
  const seen = new Set();
  for (const sel of SELS) {
    document.querySelectorAll(sel).forEach((el) => {
      if (seen.has(el) || !el.innerText) return;
      seen.add(el);
      const t = (el.querySelector('.title, [class*="title"], a[title]') || {}).innerText || (el.querySelector('a') || {}).innerText || '';
      const d = (el.querySelector('[class*="time"], [class*="date"], .c9, .gray') || {}).innerText || '';
      const img = (el.querySelector('img') || {}).src || '';
      const a = el.querySelector('a[href*="/sound/"], a[href*="/drama/"], a[href*="/album/"]');
      const txt = (t || el.innerText || '').trim().slice(0, 400);
      if (!txt) return;
      out.push({ id: (a && (a.href.match(/\\/(sound|drama|album)\\/(\\d+)/) || [])[2]) || el.getAttribute('data-audio-id') || '', href: a ? a.href : '', text: txt, time: (d || '').trim().slice(0, 40), img });
    });
    if (out.length >= 8) break;
  }
  return JSON.stringify({ out, title: document.title, url: location.href, login: /登录\\/注册|扫码登录/.test(document.body.innerText.slice(0, 600)) && !/退出/.test(document.body.innerText.slice(0, 900)), sample: [...document.querySelectorAll('[class]')].map((e) => String(e.className)).filter((c) => /sound|album|drama|audio|list/i.test(c)).slice(0, 12) });
})()`;

async function browserFetch(ctx, uid) {
  if (!ctx.browser || !ctx.browser.available) throw new Error('内置浏览器会话不可用');
  const res = await ctx.browser.read(`${BASE}/${uid}/`, {
    waitSelector: '[data-audio-id], li[data-id], .audio-list, .sound-list, [class*="sound"]',
    script: SCRAPE,
    partition: 'persist:missevan',
    scroll: 2,
    timeoutMs: 40000,
  });
  if (!res || res.error) throw new Error((res && res.error) || '页面读取失败');
  if (!res.out || !res.out.length) {
    const e = new Error('页面已加载但没抓到列表');
    e.sample = { title: res.title, url: res.url, classes: res.sample, login: res.login };
    throw e;
  }
  return res.out.map((o) =>
    makeItem({
      source: SOURCE,
      accountId: String(ctx.account.key),
      accountLabel: ctx.account.label || 'MissEvan',
      talent: ctx.account.talent || null,
      nativeId: String(o.id || o.href || o.text.slice(0, 32)),
      kind: 'post',
      title: (o.text || '').split('\n')[0].slice(0, 120),
      text: (o.text || '').split('\n').slice(1).join(' ').slice(0, 400),
      url: o.href || `${BASE}/sound/${o.id}`,
      ts: toTs(o.time) || Date.now(),
      images: [o.img].filter(Boolean),
      extra: { via: 'browser', timeUnknown: !toTs(o.time), page: res.url },
    })
  );
}


/**
 * The person id for an account. Note the historical typo: deriveAccounts writes
 * `missEvanId`, while this adapter used to read `missevanId` (always undefined) and
 * silently survived only because of the `account.key` fallback. A room-only row uses
 * `key: "room-<id>"`, which would become NaN, so digits-only keys are required here.
 */
function uidOf(account) {
  const a = account || {};
  const direct = a.missEvanId || a.missevanId || a.uid || 0;
  if (Number(direct) > 0) return Number(direct);
  return /^\d{3,}$/.test(String(a.key || '')) ? Number(a.key) : 0;
}

/* ----------------------------- 直播间 (streaming room) ----------------------------- */

const FM = 'https://fm.missevan.com';
const LIVE_TTL = 60000; // a live room is re-checked no sooner than this

/**
 * Room state for one 直播间 id. Verified contract:
 *   GET https://fm.missevan.com/api/v2/live/<roomId>
 *     -> { code:0, info:{ room:{ room_id, name, cover_url, creator_id,
 *          status:{ open, broadcasting, open_time, close_time },
 *          statistics:{ online, attention_count, revenue } }, creator:{ user_id } } }
 * `open` is 1 while streaming; a finished stream keeps open_time/close_time, which is
 * how 下播 duration is measured.
 */
async function fetchRoom(ctx, roomId) {
  const { http, log } = ctx;
  const res = await http(`${FM}/api/v2/live/${roomId}`, {
    headers: { referer: `${FM}/live/${roomId}`, 'accept-language': 'zh-CN,zh' },
    retries: 1,
    timeoutMs: 15000,
  });
  const info = res && res.json && res.json.code === 0 ? res.json.info : null;
  if (!info || !info.room) {
    // `info` is a string for some errors but an object for list-shaped payloads, and
    // feeding an object to Error() rendered as "[object Object]" in the UI
    const raw = res && res.json ? res.json.message ?? res.json.info : '';
    const why = typeof raw === 'string' && raw ? raw : `直播间接口无房间数据（code ${res && res.json ? res.json.code : '?'}）`;
    const e = new Error(why);
    e.notFound = /不存在|404|无效/.test(why);
    throw e;
  }
  const r = info.room;
  const st = r.status || {};
  return {
    roomId: String(r.room_id || roomId),
    title: r.name || '',
    announcement: r.announcement || '',
    cover: r.cover_url || '',
    creatorId: r.creator_id || (info.creator && info.creator.user_id) || 0,
    creatorName: r.creator_username || (info.creator && info.creator.username) || '',
    open: Number(st.open) === 1 || !!st.broadcasting,
    openTime: Number(st.open_time) || 0,
    closeTime: Number(st.close_time) || 0,
    online: Number((r.statistics || {}).online) || 0,
    viewers: Number((r.statistics || {}).accumulation) || 0,
    fans: Number((r.statistics || {}).attention_count) || 0,
    url: `${FM}/live/${r.room_id || roomId}`,
  };
}

/**
 * Discovery fallback: MissEvan has no user_id -> room_id endpoint (verified: every
 * variant 404s), but the "currently live" list carries creator_id, so the room id can
 * be learned the first time she actually streams.
 */
async function discoverRoom(ctx, userId) {
  const { http, log } = ctx;
  for (let p = 1; p <= 6; p++) {
    let res;
    try {
      res = await http(`${FM}/api/v2/chatroom/open/list?p=${p}&page_size=100`, {
        headers: { referer: `${FM}/live/`, 'accept-language': 'zh-CN,zh' },
        retries: 1,
        timeoutMs: 15000,
      });
    } catch (e) {
      log && log(`${SOURCE} room discovery failed: ${e.message}`);
      return '';
    }
    const datas = (res.json && res.json.info && res.json.info.Datas) || [];
    if (!datas.length) return '';
    for (const d of datas) {
      if (Number(d.creator_id) === Number(userId)) return String(d.room_id || '');
    }
  }
  return '';
}

/** 开播/下播 items, mirroring bilibiliLive's state machine */
function roomItems(ctx, room, state) {
  const { account } = ctx;
  const was = !!state.live;
  const out = [];
  if (room.open) {
    state.live = true;
    state.liveSince = room.openTime || Date.now();
    state.lastSeenLiveAt = Date.now();
    if (room.cover) state.lastCover = room.cover; // bounding the real end time when we are not watching
    if (!was || state.liveRoom !== room.roomId) {
      out.push(
        makeItem({
          source: SOURCE,
          accountId: String(account.key),
          accountLabel: account.label || 'MissEvan',
          talent: account.talent || null,
          nativeId: `live-${room.roomId}-${state.liveSince}`,
          kind: 'live_start',
          title: `🔴 猫耳开播 · ${room.title || room.roomId}`,
          text: room.announcement && room.announcement !== room.title ? room.announcement.slice(0, 300) : `直播间 ${room.roomId}`,
          url: room.url,
          ts: state.liveSince || Date.now(),
          live: true,
          images: [room.cover].filter(Boolean),
          metrics: { online: room.online, viewers: room.viewers, fans: room.fans },
          extra: { roomId: room.roomId, creatorId: room.creatorId, via: 'live-probe', startTs: room.openTime || Date.now(), startSource: room.openTime ? 'platform' : 'observed' },
        })
      );
    } else {
      // still streaming: refresh the watchlist numbers without spamming a new item
      state.liveViewers = room.viewers;
      state.liveOnline = room.online;
    }
    state.liveRoom = room.roomId;
  } else if (was) {
    const started = state.liveSince || room.openTime;
    const mins = started ? Math.max(1, Math.round(((room.closeTime || Date.now()) - started) / 60000)) : 0;
    out.push(
      makeItem({
        source: SOURCE,
        accountId: String(account.key),
        accountLabel: account.label || 'MissEvan',
        talent: account.talent || null,
        nativeId: `live-end-${room.roomId}-${room.closeTime || Date.now()}`,
        kind: 'live_end',
        title: `⏹ 猫耳下播 · ${room.title || room.roomId}`,
        text: mins ? `本次直播约 ${mins} 分钟` : '直播已结束',
        url: room.url,
        ts: room.closeTime || Date.now(),
        live: false,
        images: [room.cover].filter(Boolean),
        metrics: { minutes: mins, viewers: room.viewers },
        extra: {
        roomId: room.roomId,
        via: 'live-probe',
        startTs: room.openTime || state.liveSince || null,
        endTs: room.closeTime || state.lastSeenLiveAt || Date.now(),
        endUnknown: !room.closeTime && !state.lastSeenLiveAt,
        endApprox: !room.closeTime && !!state.lastSeenLiveAt && Date.now() - state.lastSeenLiveAt > 5 * 60000,
        startSource: room.openTime ? 'platform' : 'observed',
      },
      })
    );
    state.live = false;
    state.liveSince = 0;
  }
  return out;
}

/** live check, throttled so a fast interval does not hammer the room API */
async function liveCheck(ctx, state) {
  if (ctx.account.live === false) return { items: [], live: false, note: '该账号的直播监控已停用' };
  const uid = uidOf(ctx.account);
  let roomId = String(ctx.account.roomId || ctx.cfg.roomId || state.discoveredRoom || '');
  if (!roomId && uid && ctx.cfg.live !== false) {
    // no id configured: learn it from the live list (only while she is actually on air)
    const due = !state.roomSearchAt || Date.now() - state.roomSearchAt > 30 * 60000;
    if (due) {
      state.roomSearchAt = Date.now();
      const found = await discoverRoom(ctx, uid);
      if (found) {
        state.discoveredRoom = found;
        roomId = found;
        ctx.log && ctx.log(`${SOURCE} discovered live room ${found} (creator_id ${uid})`);
      }
    }
  }
  if (!roomId) return { items: [], live: false, note: '未填猫耳直播间 id' };
  if (state.liveNextAt && Date.now() < state.liveNextAt && state.live) {
    return { items: [], live: true, note: '直播中', roomId };
  }
  try {
    const room = await fetchRoom(ctx, roomId);
    state.liveNextAt = Date.now() + LIVE_TTL;
    state.roomTitle = room.title;
    return { items: roomItems(ctx, room, state), live: room.open, roomId: room.roomId, room };
  } catch (e) {
    state.liveNextAt = Date.now() + 5 * 60000;
    return { items: [], live: !!state.live, note: `直播间检查失败：${e.message}`.slice(0, 90), roomId };
  }
}


module.exports = {
  source: SOURCE,
  label: 'MissEvan 猫耳FM',
  kind: 'posts',
  icon: '🎧',
  history: true,
  historyHow: '各 feed 用 page 游标向更早翻页（声音/剧集/音单）',
  async check(ctx) {
    const state = ctx.state || {};
    const uid = uidOf(ctx.account);
    // a room id alone is a valid account (streaming-only monitoring)
    if (!uid && !ctx.account.roomId && !ctx.cfg.roomId && !state.discoveredRoom) throw new Error('缺少 MissEvan 用户 id 或直播间 id');
    const strategy = ctx.cfg.strategy || 'auto';
    const all = [];
    const seenFeed = [];
    // 直播间 first: an on-air stream outranks a list of drama updates
    const liv = uid || ctx.account.roomId || ctx.cfg.roomId || state.discoveredRoom ? await liveCheck(ctx, state) : { items: [], live: false };
    all.push(...liv.items);
    let apiErr = null;
    if (strategy !== 'browser' && uid) {
      for (const feed of FEEDS) {
        try {
          const r = await fetchFeed(ctx, feed, uid);
          seenFeed.push(`${feed.label}${r.items.length ? ':' + r.items.length : '·空'}`);
          all.push(...r.items);
        } catch (e) {
          apiErr = e;
          seenFeed.push(`${feed.label}✗`);
        }
      }
    }
    if (!all.length && !liv.live && ctx.browser && ctx.browser.available && strategy !== 'api' && uid) {
      try {
        const items = await browserFetch(ctx, uid);
        return { items, ok: true, strategy: 'browser', live: !!liv.live, roomId: liv.roomId || '', detail: liv.live ? `🔴 直播中 · ${String(liv.roomId).slice(0, 12)}` : `${items.length} 条 · 浏览器会话`, hint: '' };
      } catch (e) {
        apiErr = e;
      }
    }
    const empty = !all.length;
    return {
      items: all,
      ok: !empty,
      strategy: all.length ? 'api' : strategy,
      live: !!liv.live,
      roomId: liv.roomId || '',
      detail: liv.live
        ? `🔴 直播中 · ${String(liv.room && liv.room.title || liv.roomId).slice(0, 24)}`
        : empty && liv.note
        ? `无内容（${liv.note}）`
        : empty
        ? `无内容（${seenFeed.join(' ') || (apiErr && apiErr.message) || '—'}）`
        : `${all.length} 条 · ${seenFeed.join(' ')}`,
      hint: [
        empty
        ? apiErr && /不存在|需要登录|参数/.test(apiErr.message)
          ? 'MissEvan 返回「' + apiErr.message + '」：请确认链接里的主页 id（形如 /37680929/）'
          : '该主页对匿名请求返回空列表 —— 这是常见情况：点「登录 MissEvan」用内置浏览器扫码后改用网页会话抓取'
        : '',
      // the room probe may fail while the lists are perfectly fine: report both
      liv && /失败|不存在/.test(liv.note || '') ? liv.note : '',
    ]
      .filter(Boolean)
      .join('　·　'),
    };
  },
  async loadOlder(ctx) {
    const uid = uidOf(ctx.account);
    const out = [];
    let hasMore = false;
    for (const feed of FEEDS) {
      try {
        let page = (ctx.state.pageCursor && ctx.state.pageCursor[feed.key]) || 1;
        const r = await fetchFeed(ctx, feed, uid, page);
        out.push(...r.items);
        hasMore = hasMore || r.hasMore;
        ctx.state.pageCursor = { ...(ctx.state.pageCursor || {}), [feed.key]: page + 1 };
      } catch (e) {
        /* one feed failing must not stop the others */
      }
    }
    ctx.state.coveredFromTs = Math.min(ctx.state.coveredFromTs || Date.now(), ...out.map((i) => Number(i.ts) || Date.now()));
    return { items: out, hasMore };
  },
  _internal: { FEEDS, fromRow, tsOf, imgOf, urlOf, BASE, fetchRoom, discoverRoom, roomItems, liveCheck, uidOf, FM },
};
