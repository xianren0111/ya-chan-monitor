'use strict';
/**
 * Bilibili space dynamics (https://space.bilibili.com/1377545740/dynamic)
 *
 * Strategy 1 (api): signed web API /x/polymer/web-dynamic/v1/feed/space
 *                   -> WBI signature + anonymous buvid3 cookie.
 * Strategy 2 (browser): scrape the hydrated page through the app's hidden
 *                   Chromium session. Needed because Bilibili answers
 *                   anonymous / datacenter traffic with 412 "request was banned",
 *                   and because a logged-in cookie lifts most limits.
 */
const { makeItem, mentionsLive } = require('../core/item');
const { biliData } = require('../core/util');
const { toTs, parseCNDate } = require('../core/timefmt');
const wbi = require('../core/wbi');

const SOURCE = 'bilibiliDynamic';

async function apiFetch(ctx, mid) {
  const { http, state } = ctx;
  const key = state.wbiKey || (state.wbiKey = await wbi.getKeys(http));
  const newCookie =
    ctx.bilibiliCookies || state.buvid || (state.buvid = await wbi.getBuvid(http));
  const cookie = newCookie;
  // A poll must read the NEWEST page. The cursor used to live in state.offset/state.page
  // and was advanced here, so after one poll (or one 载入更早, which writes the same keys)
  // every later poll requested an ever older page and fresh 动态 never arrived at all.
  const params = {
    host_mid: mid,
    offset: '',
    features: 'itemOpusStyle',
    timezone_offset: -480,
    page: 1,
    pub_view: 3,
    gather_day: 31,
    screen_id: 0,
    subject_type: 1,
    type: 'ALL',
    wts: Math.floor(Date.now() / 1000),
  };
  const FEED = 'https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space';
  const headers = { referer: `https://space.bilibili.com/${mid}/dynamic`, origin: 'https://www.bilibili.com', cookie };
  const { query } = wbi.sign(params, key);
  // must be `let`: the risk-control retry below replaces the response, and a const
  // here throws "Assignment to constant variable" at runtime (esbuild catches it,
  // `node --check` does not) - i.e. exactly the -352 case this is meant to handle
  let res = await http(`${FEED}?${query}`, { headers });
  let data = biliData(res);
  if (!data && isRisk(res)) {
    // -352/-412 come back as HTTP 200 with a business code. The fingerprint (wbi key +
    // buvid3) goes stale, so refresh both and re-sign once before declaring failure -
    // this is the difference between "login works" and "the user sees nothing but 正常".
    delete state.wbiKey;
    state.buvid = await wbi.getBuvid(http);
    const fresh = await wbi.getKeys(http);
    const again = wbi.sign({ ...params, wts: Math.floor(Date.now() / 1000) }, fresh);
    res = await http(`${FEED}?${again.query}`, { headers });
    data = biliData(res);
  }
  if (!data) {
    const code = res.json?.code ?? res.status;
    const err = new Error(res.json?.message || res.error || `接口返回 code ${code}`);
    err.code = res.json?.code;
    err.status = res.status;
    err.empty = false;
    err.risk = isRisk(res);
    throw err;
  }
  // remember ONLY the head continuation token, and never a page counter: loadOlder starts
  // from here so backfill continues right after the newest page instead of re-reading it
  state.latestOffset = data.offset || '';
  state.feedHasMore = !!data.has_more;
  return data.items || [];
}

/** Backfill cursor: separate keys so 载入更早 cannot move where a poll starts reading. */
function historyCursor(state) {
  return {
    offset: state.historyOffset != null ? state.historyOffset : state.latestOffset || '',
    page: Number(state.historyPage) || 1,
  };
}

/** Bilibili risk-control payloads arrive with HTTP 200, so look at the business code */
function isRisk(res) {
  const c = res && res.json && res.json.code;
  const m = String((res && res.json && res.json.message) || '');
  return c === -352 || c === -412 || c === 412 || c === -799 || /风控|校验失败|访问边界/i.test(m);
}

const TYPE_LABEL = {
  DYNAMIC_TYPE_DRAW: '图片动态',
  DYNAMIC_TYPE_WORD: '动态',
  DYNAMIC_TYPE_FORWARD: '转发',
  DYNAMIC_TYPE_VIDEO: '视频',
  DYNAMIC_TYPE_ARTICLE: '专栏',
  DYNAMIC_TYPE_LIVE_RCMD: '开播提醒',
  DYNAMIC_TYPE_PGC: '番剧',
  DYNAMIC_TYPE_OPUS: '图文',
};

const upscale = (u) => (u ? String(u).replace(/^(?:http:)?\/\//, 'https://').replace(/@.*$/, '') : u);

/**
 * Bilibili has moved this field more than once (`id` -> `id_str`, and the opus feed
 * nests content under `card`/`content`). Dropping an item because one spelling is
 * missing is how 「抓到 13 条但解析出 0 条」 happens in production, so every known
 * spelling is accepted before an item is thrown away.
 */
function dynId(raw) {
  if (!raw || typeof raw !== 'object') return '';
  const direct = raw.id_str || raw.id || raw.dynamic_id || raw.dynamic_id_str || (raw.id_modules && raw.id_modules.id_str) || '';
  if (direct) return String(direct);
  for (const k of ['content', 'card', 'origin', 'opus', 'modules']) {
    const box = raw[k];
    if (box && typeof box === 'object') {
      const inner = box.id_str || box.dynamic_id_str || box.id || box.dynamic_id || (box.module_dynamic && (box.module_dynamic.id_str || (box.module_dynamic.opus || {}).id)) || '';
      if (inner) return String(inner);
    }
  }
  const md = (raw.modules || {}).module_dynamic || {};
  const fromOpus = (md.opus || {}).id || (md.major && md.major.opus && md.major.opus.id) || '';
  if (fromOpus) return String(fromOpus);
  return '';
}

/** Where the visible text actually lives in the current + older envelopes. */
function dynText(raw) {
  const md = (raw && raw.modules && raw.modules.module_dynamic) || {};
  const desc = md.desc || {};
  const opus = md.opus || {};
  const summary = opus.summary || (md.major && md.major.opus && md.major.opus.summary) || {};
  const parts = [
    desc.text,
    typeof summary === 'string' ? summary : summary.text,
    Array.isArray(summary.rich_text_nodes) ? summary.rich_text_nodes.map((n) => n.text || '').join('') : '',
    opus.title && (opus.title.text || opus.title),
    md.reserve && md.reserve.desc_json && md.reserve.desc_json.text,
  ];
  const uniq = [];
  for (const x of parts) {
    const v = typeof x === 'string' ? x.trim() : '';
    // the opus payload exposes the same paragraph as BOTH summary.text and
    // rich_text_nodes, which rendered the body twice in the card
    if (v && !uniq.some((u) => u === v || u.includes(v) || v.includes(u))) uniq.push(v);
  }
  return uniq.join('\n').trim();
}

/**
 * Attached bodies that B站 hangs off a dynamic. Confirmed working in this app already:
 * `major.archive` (视频 / 直播回放), `major.draw` (图片), `major.opus`, `major.live`.
 *
 * The following are added from the documented feed envelope and are NOT yet confirmed
 * against a real payload (this sandbox gets HTTP 412 from api.bilibili.com), so the
 * parser is written defensively: unknown keys simply yield an empty label and can never
 * crash a poll or fabricate text. Verify with scripts/probe-bili-shape.js on a machine
 * that can reach Bilibili.
 */
function attachments(raw, md) {
  const out = [];
  const src = raw || {};
  const dyn = md || {};

  // 转发 quoted original: the polymer feed nests it under `orig`
  const og = src.orig;
  if (og && typeof og === 'object') {
    const ogd = ((og.modules || {}).module_dynamic || {}).desc || og.desc || {};
    const ogm = ((og.modules || {}).module_dynamic || {}).major || og.major || {};
    const txt =
      ogd.text ||
      (ogm.opus && (ogm.opus.title || (ogm.opus.summary || {}).content)) ||
      (ogm.archive && ogm.archive.title) ||
      '';
    out.push({
      type: 'origin',
      label: '原动态',
      title: ((og.user && og.user.name) || '') + ' 的原动态',
      text: typeof txt === 'string' ? txt : '',
      images: ((((ogm.draw || {}).items) || ((ogm.draw || {}).pics) || [])).map((x) => x.src || x.img_url || x.url).filter(Boolean).slice(0, 4),
      author: (og.user && og.user.name) || '',
      // id_str first: these ids exceed Number.MAX_SAFE_INTEGER and a numeric
      // `id` silently rounds (…009 became …000), which would break dedupe
      refId: String(og.id_str || og.dynamic_id_str || og.id || ''),
    });
  }

  // 直播预约 / 活动预约 widget
  const rs = dyn.reserve || src.reserve || dyn.reserve_new || src.reserve_new;
  if (rs && typeof rs === 'object') {
    const hint = String(rs.reserve_type || rs.title_concat || rs.button || '') + JSON.stringify(rs).slice(0, 160);
    const isLive = /直播|live/i.test(hint);
    const dn = rs.desc_json || {};
    out.push({
      type: isLive ? 'reserve_live' : 'reserve',
      label: isLive ? '直播预约' : '预约',
      title: rs.title || dn.text || '',
      text: [rs.desc1, rs.desc2, typeof dn === 'string' ? dn : ''].filter((x) => x && typeof x === 'string').join(' · '),
      roomId: String(rs.live_room_id || rs.room_id || rs.rid || ''),
      startAt: Number(rs.live_publish_time || rs.up_publish_time || rs.publish_time || rs.start_time) || 0,
    });
  }

  // generic attachment card
  const add = dyn.additional || src.additional;
  if (add && typeof add === 'object') {
    const v = add.video || add.reserve || add.pgc || {};
    out.push({
      type: 'additional',
      label: add.type === 'additional_up_reserve' ? '直播预约' : add.type === 'additional_video' ? '视频' : '附件',
      title: v.title || add.title || '',
      text: v.desc || v.summary || (typeof add.desc === 'string' ? add.desc : ''),
      refId: String(v.bvid || v.bvid_str || v.id || ''),
    });
  }
  return out.filter((a) => a.title || a.text || a.refId);
}

/** Parse one API feed item into the normalized shape. */
function cleanUrl(u) {
  const v = String(u || '');
  return /undefined|null|NaN/.test(v) ? '' : v;
}

function fromApi(raw, account) {
  const md = raw.modules?.module_dynamic || {};
  const desc = md.desc || {};
  const author = raw.modules?.module_author || {};
  const major = md.major || {};
  // B站 gives the real publish instant as `pub_ts` (unix seconds) and only a *relative*
  // label ("2天前") in `pub_time`; reading pub_time alone made every post fall through to
  // `Date.now()`, i.e. the pull time, which the UI then printed as if it were the date.
  const opusBox = major.opus || md.opus || {};
  const timeSrc = [
    author.pub_ts,
    raw.pub_time,
    (raw.detail || {}).publish_time,
    opusBox.publish_time,
    opusBox.mtime,
    author.pub_time,
    raw.__timeText,
  ];
  let realTs = 0;
  let approxTs = false;
  for (const cand of timeSrc) {
    const ms = Number(cand) > 1e9 && Number(cand) < 2e9 ? Number(cand) * 1000 : toTs(cand);
    if (ms) {
      realTs = ms;
      // a relative label is accurate to the hour/day only, so flag it as ≈
      approxTs = /前|just now|小时前|分钟前|天前|天前/.test(String(cand));
      break;
    }
  }
  const unknownTs = !realTs;
  const tsFinal = realTs || Date.now();
  let text = desc.text || dynText(raw) || '';
  let title = '';
  let kind = 'post';
  let images = Array.isArray(raw.images) ? raw.images.filter(Boolean).map(upscale) : [];
  const __dynId = dynId(raw);
  // `raw.id` is absent in the current envelope (only id_str), so the old template
  // produced https://www.bilibili.com/opus/undefined in the user's feed
  let url = __dynId ? `https://t.bilibili.com/${__dynId}` : '';
  let live = false;

  if (opusBox.summary || opusBox.pics) {
    // the title gets its own line in the card, so it must NOT also be glued onto the
    // front of the body - that is what made the body appear twice
    title = typeof opusBox.title === 'string' ? opusBox.title : (opusBox.title || {}).content || (opusBox.title || {}).text || '';
    const body = opusBox.summary?.content || dynText(raw) || '';
    text = body && !String(body).includes(title) ? body : body || text;
    const pics = [...(opusBox.pics || []), ...(opusBox.summary?.pics || [])];
    const urls = pics.map((p) => p.url || p.src || p.img_url).filter(Boolean).map(upscale);
    if (urls.length) images = [...new Set(urls)].slice(0, 4);
    const opusId = opusBox.id || opusBox.opus_id || __dynId;
    url = opusId ? `https://www.bilibili.com/opus/${opusId}` : url;
    kind = 'post';
  } else if (major.draw?.pics || major.draw?.items) {
    const pics = major.draw.pics || major.draw.items || [];
    images = pics.map((p) => p.img_url || p.src || p.url).filter(Boolean).slice(0, 4).map(upscale);
    kind = 'post';
  }
  if (major.archive) {
    kind = 'video';
    title = major.archive.title || '';
    images = [major.archive.cover || major.archive.pic].filter(Boolean).map(upscale);
    url = `https://www.bilibili.com/video/${major.archive.bvid || major.archive.id}`;
  } else if (major.live) {
    kind = 'live_start';
    live = true;
    title = major.live.title || '';
    images = [major.live.cover].filter(Boolean).map(upscale);
    // room_id is absent on some live cards, which used to yield
    // https://live.bilibili.com/undefined in the 「打开」 link
    url = cleanUrl(major.live.jump_url || '') || (major.live.room_id ? `https://live.bilibili.com/${major.live.room_id}` : url);
  }
  if (raw.type === 'DYNAMIC_TYPE_LIVE_RCMD') {
    live = true;
    kind = mentionsLive(`${title} ${text}`) || true ? 'live_start' : kind;
    text = text || title || '开播提醒';
  }
  const atts = attachments(raw, md);
  for (const at of atts) {
    // attachment cards are content, not decoration: 直播预约 and 转发原文 have to be
    // readable in the feed and searchable, not only visible on the B站 page
    const line = [at.label, at.title, at.text].filter(Boolean).join('：');
    if (line && !text.includes(line)) text = [text, line].filter(Boolean).join('\n');
    if (at.images && at.images.length && !images.length) images = at.images.map(upscale);
    if (at.type === 'origin' && at.refId && !title) title = `转发 · ${at.author || '原动态'}`;
  }
  const nodes = Array.isArray(desc.rich_text_nodes) ? desc.rich_text_nodes : [];
  const originDynamic = raw.orig?.modules?.module_dynamic || {};
  const originOpus = originDynamic.opus || originDynamic.major?.opus || {};
  const emojiNodes = [nodes, opusBox.summary?.rich_text_nodes,
    originDynamic.desc?.rich_text_nodes || raw.orig?.desc?.rich_text_nodes,
    originOpus.summary?.rich_text_nodes].flatMap((value) => Array.isArray(value) ? value : []);
  const emojis = emojiNodes
    .filter((n) => n.type === 'RICH_TEXT_NODE_TYPE_EMOJI' && n.emoji?.icon_url)
    .map((n) => ({ text: n.orig_text || n.text || n.emoji.text || '', url: upscale(n.emoji.icon_url) }))
    .filter((emoji) => emoji.text && /^https:\/\//.test(emoji.url));
  const topics = nodes.filter((n) => n.type === 'WEB_AT' || n.type === 'WEB_TOPIC').map((n) => n.text);
  if (!text && topics.length) text = topics.join(' ');
  if (!text && raw.type === 'DYNAMIC_TYPE_FORWARD' && md.reserve?.desc_json?.text) {
    text = md.reserve.desc_json.text;
  }

  return makeItem({
    source: SOURCE,
    accountId: String(account.key || author.mid || ''),
    accountLabel: account.label || author.name || 'Bilibili',
    // talent has to ride on the item: the card header (and the person filter)
    // resolves the display name from it, and backfill rows were arriving nameless
    talent: account.talent || null,
    nativeId: dynId(raw),
    id: `${SOURCE}:${account.key}:${dynId(raw) || url}`,
    kind,
    // a real headline stays; if it merely repeats the body, show the type label instead
    title: title && String(title).trim() !== String(text).trim() ? title : (raw.type === 'DYNAMIC_TYPE_DRAW' && !images.length ? '动态' : TYPE_LABEL[desc.type] || TYPE_LABEL[raw.type] || (raw.type === 'DYNAMIC_TYPE_FORWARD' ? '转发' : '动态')),
    text: text || TYPE_LABEL[desc.type] || '',
    url: raw.__href || url || `https://space.bilibili.com/${account.mid || account.key || ''}/dynamic`,
    author: author.name || account.label || '',
    avatar: author.face || '',
    images,
    // 只用可信时间：pub_time → detail.publish_time → 抓取到的可见文本。
    // 以前用「动态 ID × 1000」兜底，会把 8.8 亿的 ID 变成 1998 年 —— 宁可显示「时间未知」。
    ts: tsFinal,
    timeUnknown: unknownTs,
    live,
    attachments: atts.length ? atts : undefined,
    metrics: {
      likes: Number(md.interaction?.like?.count) || 0,
      comments: Number(md.interaction?.comment?.count) || 0,
      shares: Number(md.interaction?.share?.count) || 0,
    },
    extra: {
      apiType: desc.type || raw.type,
      bvid: major.archive && major.archive.bvid || '',
      topics: topics.join(' '),
      timeLabel: author.pub_time || raw.__timeText || '',
      timeUnknown: unknownTs,
      tsApprox: approxTs,
      emojis,
    },
  });
}

/**
 * 回溯：用 feed/space 的 offset 游标向更早翻页，直到跨过窗口起点或没有更多。
 * 与 check() 共用签名与解析逻辑，因此不会引入第二种数据形状。
 */
async function loadOlder(ctx) {
  if (ctx.cfg.strategy === 'browser') {
    return { unsupported: '仅网页模式不调用历史 API；只能同步网页当前显示的动态，不能保证覆盖完整时间窗口。' };
  }
  const { account, state, http, log, win } = ctx;
  const mid = Number(account.mid || account.key);
  if (!mid) return { items: [], hasMore: false, error: 'missing mid' };
  const key = state.wbiKey || (state.wbiKey = await wbi.getKeys(http));
  const cookie = ctx.bilibiliCookies || state.buvid || (state.buvid = await wbi.getBuvid(http));
  const cur = historyCursor(state);
  let offset = cur.offset;
  let page = cur.page;
  const out = [];
  let hasMore = false;
  let guard = 0;
  while (guard++ < 8) {
    const params = {
      host_mid: mid,
      offset,
      features: 'itemOpusStyle',
      timezone_offset: -480,
      page,
      pub_view: 3,
      gather_day: Math.max(31, (win && win.days) || 7),
      screen_id: 0,
      subject_type: 1,
      type: 'ALL',
      wts: Math.floor(Date.now() / 1000),
    };
    const { query } = wbi.sign(params, key);
    const res = await http(`https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space?${query}`, {
      headers: { referer: `https://space.bilibili.com/${mid}/dynamic`, origin: 'https://www.bilibili.com', cookie },
    });
    const data = biliData(res);
    if (!data) {
      const err = new Error(res.json?.message || res.error || `api code ${res.json?.code}`);
      err.code = res.json?.code;
      throw err;
    }
    const raws = data.items || [];
    if (!raws.length) {
      hasMore = !!data.has_more;
      break;
    }
    const items = raws.map((r) => fromApi(r, account)).filter((i) => i && i.nativeId && cleanUrl(i.url));
    out.push(...items);
    offset = data.offset || offset;
    page += 1;
    hasMore = !!data.has_more;
    const oldest = Math.min(...items.map((i) => Number(i.ts) || Date.now()));
    if (win && win.from && oldest < win.from) break;
    if (!hasMore) break;
  }
  state.historyOffset = offset;
  state.historyPage = page;
  state.coveredFromTs = Math.min(state.coveredFromTs || Date.now(), ...out.map((i) => Number(i.ts) || Date.now()));
  log && log(`${SOURCE} history: +${out.length} items, covered through ${new Date(state.coveredFromTs).toISOString()}`);
  return { items: out, hasMore, cursor: { offset, page } };
}

/**
 * Browser-session scrape: read the hydrated dynamic list DOM from a hidden
 * Chromium window that shares the app's persistent Bilibili session.
 */
async function browserFetch(ctx, mid) {
  const script = `(() => {
    const out = globalThis.__yachanDynamicRows || (globalThis.__yachanDynamicRows = []);
    const validId = (value) => typeof value === 'string' && /^\\d{5,}$/.test(value);
    const nodes = document.querySelectorAll('.bili-dyn-item, .feed-list > div, [id^="live_"]');
    nodes.forEach((el, i) => {
      const q = (sel) => { const n = el.querySelector(sel); return n ? n.innerText.trim() : ''; };
      // Current cards can navigate on click without an anchor carrying the ID.
      const states = [el.__vue__ && el.__vue__.$props, el.__vue__ && el.__vue__.$data,
        el.__vueParentComponent && el.__vueParentComponent.props];
      const raw = states.flatMap((state) => state && typeof state === 'object' ? Object.values(state) : [])
        .find((value) => value && validId(value.id_str) && value.modules && value.modules.module_dynamic &&
          (!value.modules.module_author || !value.modules.module_author.mid ||
            String(value.modules.module_author.mid) === ${JSON.stringify(String(mid))}));
      const attributeId = el.getAttribute ? ['data-did', 'data-dynamic-id']
        .map((name) => el.getAttribute(name)).find(validId) : '';
      const a = el.querySelector('a[href*="t.bilibili.com"], a[href*="/opus/"]');
      const linkId = a ? ((a.href.match(/(?:t\\.bilibili\\.com\\/|\\/opus\\/)(\\d{5,})(?:[/?#]|$)/) || [])[1] || '') : '';
      const id = raw ? raw.id_str : attributeId || linkId;
      const images = [...el.querySelectorAll('.bili-dyn-content img')]
        .filter((img) => !img.closest('.bili-rich-text, .bili-dyn-content__orig__desc, [class*="emoji"]'))
        .map((img) => img.currentSrc || img.src)
        .filter((url) => /^https?:\\/\\//.test(url) && !/\\/bfs\\/emote\\//.test(url))
        .slice(0, 4);
      let text = q('.bili-dyn-content__orig__desc') || q('.bili-dyn-content') || q('.dynamic-content') || q('.text');
      const emojis = [];
      const body = el.querySelector('.bili-dyn-content__orig__desc') || el.querySelector('.bili-dyn-content') ||
        el.querySelector('.dynamic-content') || el.querySelector('.text');
      if (!raw && body && body.cloneNode && body.querySelectorAll) {
        const clone = body.cloneNode(true);
        for (const img of clone.querySelectorAll('img')) {
          const url = img.currentSrc || img.src || '';
          const code = img.getAttribute('alt') || img.getAttribute('title') || '';
          if (!code || !/^https:\\/\\//.test(url) ||
              (!/\\/bfs\\/emote\\//.test(url) && !img.closest('[class*="emoji"]'))) continue;
          emojis.push({ text: code, url });
          img.replaceWith(document.createTextNode(code));
        }
        if (emojis.length) {
          for (const br of clone.querySelectorAll('br')) br.replaceWith(document.createTextNode('\\n'));
          text = (clone.textContent || text).trim();
        }
      }
      if (!text && !a && !raw && !id) return;
      const item = {
        id,
        href: raw || attributeId ? 'https://t.bilibili.com/' + id : a ? a.href : '',
        raw: raw ? { id_str: raw.id_str, type: raw.type, modules: raw.modules, orig: raw.orig } : null,
        text: (text || '').slice(0, 1200),
        time: q('.bili-dyn-time') || q('.time'),
        images,
        emojis,
        index: i,
      };
      const existing = item.id ? out.findIndex((row) => row.id === item.id) : -1;
      if (existing >= 0) out[existing] = item;
      else out.push(item);
    });
    return JSON.stringify({ out, title: document.title, logged: /会员|大会员|我的粉丝/.test(document.body.innerText.slice(0, 3000)) });
  })()`;

  const res = await ctx.browser.read(`https://space.bilibili.com/${mid}/dynamic`, {
    waitSelector: '.bili-dyn-item, .feed-list > div, [id^="live_"]',
    script,
    scroll: 2,
    captureEachScroll: true,
    scrollViewport: true,
  });
  if (!res || res.error) throw new Error((res && res.error) || 'browser scrape failed');
  if (!Array.isArray(res.out)) throw new Error('Bilibili dynamic page structure unavailable');
  if (!res.logged && !ctx.bilibiliCookies) ctx.note = '未登录 B 站，可能只显示部分动态';
  return (res.out || []).map((o) => o.raw ? {
    ...o.raw,
    __timeText: o.time || '',
  } : ({
    id_str: String(o.id || ''),
    __timeText: o.time || '',
    __href: o.href,
    type: /live\.bilibili/.test(o.href || '') ? 'DYNAMIC_TYPE_LIVE_RCMD' : 'DYNAMIC_TYPE_WORD',
    modules: {
      module_dynamic: { desc: { text: o.text, type: 'DYNAMIC_TYPE_WORD',
        rich_text_nodes: (o.emojis || []).map((emoji) => ({ type: 'RICH_TEXT_NODE_TYPE_EMOJI', orig_text: emoji.text, emoji: { icon_url: emoji.url } })) } },
      module_author: { name: ctx.account.label, mid: Number(mid), pub_time: 0 },
    },
    images: o.images || (o.img ? [o.img] : []),
  }));
}

module.exports = {
  _internal: { dynId, dynText, fromApi, attachments, cleanUrl, apiFetch, historyCursor },
  source: SOURCE,
  label: 'Bilibili 动态',
  kind: 'posts',
  icon: '📝',
  history: true,
  historyHow: '用 B站动态流的 offset 游标向更早翻页（每次「载入更早」再前进同样的天数）',
  loadOlder,
  async check(ctx) {
    const { account, browser, log } = ctx;
    const mid = Number(account.mid || account.key);
    if (!mid) throw new Error('missing mid');
    let raws = [];
    let strategy = ctx.cfg.strategy || 'auto';
    let error = null;
    if (strategy === 'browser' && !(browser && browser.available)) {
      const err = new Error('Bilibili browser-only mode requires the desktop browser session');
      err.hint = '请启用桌面版的内置浏览器会话，并登录 Bilibili。网页版、安卓和无界面模式暂不支持此策略；不会自动改用 API。';
      throw err;
    }

    let apiFailed = false;
    if (strategy !== 'browser') {
      try {
        raws = await apiFetch(ctx, mid);
        apiFailed = false;
      } catch (e) {
        error = e;
        apiFailed = true;
        log && log(`${SOURCE} api failed: ${e.message}${e.code ? ` (code ${e.code})` : ''}`);
      }
      if (!error) strategy = raws.length ? 'api' : ctx.cfg.strategy || 'auto';
    }
    // An "OK but empty" API answer is NOT success: Bilibili returns an empty item list
    // for a stale fingerprint/anonymised session even while the same account shows
    // dynamics in a browser. Falling through to the logged-in session is what makes
    // 「我已经登录了」 actually work (raws.length===0 used to skip this branch).
    if (!raws.length && browser && browser.available && (apiFailed || !raws.length) && (ctx.cfg.strategy || 'auto') !== 'api') {
      try {
        raws = await browserFetch(ctx, mid);
        strategy = 'browser';
        error = null;
      } catch (e) {
        error = error || e;
        log && log(`${SOURCE} browser scrape failed: ${e.message}`);
      }
    }
    const items = raws.map((r) => fromApi(r, account)).filter((i) => i && i.nativeId);
    if (ctx.state.browserVideoIds) {
      const identities = ctx.state.browserVideoIds;
      for (const item of items) {
        const bvid = item.extra && item.extra.bvid;
        const nativeId = bvid && identities[bvid];
        if (!nativeId) continue;
        // Preserve identities assigned by the former upload-page reader.
        item.nativeId = nativeId;
        item.id = `${SOURCE}:${account.key}:${nativeId}`;
      }
    }
    const blocked = (!!error || !raws.length) && !items.length;
    // raws>0 but items===0 means Bilibili changed the response shape: that is our bug,
    // and silently reporting「0 条动态 · 正常」would hide it for weeks
    const shapeChange = raws.length > 0 && items.length === 0;
    if (shapeChange) {
      // log the actual key paths: this is the only way to adapt the parser when the
      // sandbox IP is blocked by Bilibili risk control (412) and cannot see the payload
      try {
        const sample = raws[0] || {};
        const shape = Object.keys(sample).join(',') + ' | modules:' + Object.keys(sample.modules || {}).join(',') +
          ' | module_dynamic:' + Object.keys(((sample.modules || {}).module_dynamic) || {}).join(',');
        log && log(`${SOURCE} payload shape sample id=${dynId(sample) || 'NONE'} ${shape}`);
        ctx.shapeSample = { keys: Object.keys(sample).slice(0, 20), modules: Object.keys(sample.modules || {}), id: dynId(sample) || '' };
      } catch {
        /* diagnostics must never break the poll */
      }
    }
    let detail;
    if (shapeChange) detail = `${strategy === 'browser' ? '网页' : '接口'}结构变化：抓到 ${raws.length} 条但解析出 0 条`;
    else if (blocked) detail = error ? `失败: ${error.message}` : '未抓到动态（接口与浏览器会话都返回空）';
    else detail = `${items.length} 条动态 · ${strategy}`;
    let hint = '';
    if (shapeChange) hint = '这是本程序的解析问题（读取到条目但缺少可解析的编号），不是你的登录问题：请复制「诊断 → 事件日志」反馈。';
    else if (error && error.risk) hint = `B站风控（code ${error.code || '-352'}）：已自动更换签名重试仍失败。请在「设置 → 浏览器会话」打开 Bilibili 并登录，或粘贴含 SESSDATA 的 Cookie。`;
    else if (blocked && ctx.cfg.strategy === 'browser') {
      hint = '网页读取失败或没有可解析的动态；请在内置浏览器中确认页面可用并登录。仅网页模式不会自动调用 API。';
    } else if (blocked) {
      hint = ctx.bilibiliHasAuth
        ? '已带登录 Cookie 仍拿不到内容：请核对 UID（要 space 页面地址里的数字 UID），或该账号动态是否被可见性限制。'
        : '未检测到 B 站登录 Cookie（SESSDATA）。请在「设置 → 浏览器会话」打开 Bilibili 并登录，或把浏览器 Cookie 粘贴到「Bilibili Cookie」里。';
    }
    return {
      items,
      // an empty result is only "healthy" when the account genuinely has nothing new;
      // risk control / parse failure must show as an error row, not 正常
      ok: !error && !blocked && !shapeChange,
      strategy,
      live: items.some((i) => i.live) || undefined,
      detail,
      hint: hint || ctx.note || '',
      shapeChange,
      shapeSample: ctx.shapeSample || null,
      risk: !!(error && error.risk),
      resyncNote: error || blocked || shapeChange ? detail : '',
    };
  },
};
