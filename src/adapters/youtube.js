'use strict';
/**
 * YouTube monitor for https://www.youtube.com/@Ya-chan
 *  - uploads come from the channel Atom feed (no API key)
 *  - player metadata distinguishes upcoming, active and archived broadcasts
 *  - /live candidates are checked against the channel feed or player ownership
 */
const { xmlItems, xmlTag, xmlAttr, htmlToText } = require('../core/util');
const { makeItem } = require('../core/item');
const { parseRelative } = require('../core/history');

const SOURCE = 'youtube';
const UA_JSON = { 'content-type': 'application/json' };
const INNERTUBE_CTX = {
  context: { client: { clientName: 'WEB', clientVersion: '2.20241120.01.00', hl: 'ja', gl: 'JP' } },
};

async function resolveChannel(http, handle) {
  const res = await http(`https://www.youtube.com/${handle}`, { headers: { 'accept-language': 'ja' } });
  const m =
    (res.text || '').match(/"externalId":"(UC[\w-]{22})"/) ||
    (res.text || '').match(/"channelId":"(UC[\w-]{22})"/) ||
    (res.text || '').match(/channel_id=(UC[\w-]{22})/);
  return m ? m[1] : null;
}

async function rssFetch(http, channelId) {
  const res = await http(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`, {
    headers: { 'accept-language': 'ja' },
  });
  if (!res.ok) {
    const err = new Error(res.error || `rss http ${res.status}`);
    err.status = res.status;
    throw err;
  }
  if (!res.text.includes('<feed') && !res.text.includes('<entry')) {
    // 200 + non-feed body (consent page, block page) really is unavailable
    const err = new Error('rss 返回的不是订阅源');
    err.status = res.status;
    throw err;
  }
  // A valid feed with no <entry> means the channel has no public videos - that is a
  // legitimate state, reported as empty rather than as a fetch failure.
  const out = [];
  let skipped = 0;
  for (const block of xmlItems(res.text)) {
    const vid = xmlTag(block, 'yt:videoId') || (xmlTag(block, 'id').match(/yt:video:([\w-]{11})/) || [])[1] || '';
    if (!vid) {
      skipped++;
      continue; // a malformed entry must not kill the whole feed
    }
    out.push({
      vid,
      title: xmlTag(block, 'media:title', 'title'),
      published: xmlTag(block, 'published'),
      updated: xmlTag(block, 'updated'),
      desc: xmlTag(block, 'media:description'),
      thumb: xmlAttr(block, 'media:thumbnail', 'url'),
      views: Number(xmlAttr(block, 'media:statistics', 'views')) || 0,
    });
  }
  if (skipped && !out.length) {
    const e = new Error('feed parsed but no video ids found');
    e.skipped = skipped;
    throw e;
  }
  return out;
}

function broadcastInfo(data, videoId, now = Date.now()) {
  const details = data?.videoDetails;
  const ps = data?.playabilityStatus || {};
  const live = data?.microformat?.playerMicroformatRenderer?.liveBroadcastDetails || ps.liveBroadcastDetails || {};
  const slate = ps.liveStreamability?.liveStreamabilityRenderer?.offlineSlate?.liveStreamOfflineSlateRenderer || {};
  if (details?.videoId && details.videoId !== videoId) throw new Error('Player response belongs to a different video.');
  if (!details && !Object.keys(live).length && !slate.scheduledStartTime) throw new Error('Player response has no video broadcast metadata.');
  const scheduledStartTs = Number(slate.scheduledStartTime) * 1000 || Date.parse(live.startTimestamp || '') || 0;
  const upcoming = !live.endTimestamp && live.isLiveNow !== true && details?.isLiveContent !== false &&
    (details?.isUpcoming === true || !!slate.scheduledStartTime || scheduledStartTs > now);
  const status = upcoming ? 'upcoming' : live.isLiveNow === true || ps.status === 'LIVE' || details?.isLive === true
    ? 'live' : live.endTimestamp ? 'ended' : 'video';
  return {
    status,
    scheduledStartTs: upcoming ? scheduledStartTs : 0,
    title: details?.title || '',
    channelId: details?.channelId || data?.microformat?.playerMicroformatRenderer?.externalChannelId || '',
  };
}

async function videoBroadcasts(ctx, videos, prune = true) {
  const cache = ctx.state.videoBroadcasts = ctx.state.videoBroadcasts || {};
  const now = Date.now();
  const ids = new Set(videos.map((video) => video.vid));
  if (prune) for (const id of Object.keys(cache)) if (!ids.has(id)) delete cache[id];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(3, videos.length) }, async () => {
    while (next < videos.length) {
      const video = videos[next++];
      const previous = cache[video.vid];
      if (previous && (['video', 'ended'].includes(previous.status) || (previous.error && now - previous.checkedAt < 300000))) continue;
      try {
        const response = await ctx.http('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
          method: 'POST', headers: UA_JSON,
          body: JSON.stringify({ ...INNERTUBE_CTX, videoId: video.vid }),
          retries: 0, timeoutMs: 12000,
        });
        if (!response.ok) throw new Error(response.error || `Player HTTP ${response.status}`);
        cache[video.vid] = { ...broadcastInfo(response.json, video.vid), checkedAt: now };
      } catch (e) {
        ctx.log && ctx.log(`youtube video ${video.vid}: broadcast metadata unavailable (${e.message})`);
        cache[video.vid] = { ...previous, status: previous?.status || 'unknown', checkedAt: now, error: e.message };
      }
    }
  }));
  return cache;
}

async function probeLive(http, channelId, handle, videos, broadcastsP) {
  const probes = [];
  let manifestLive = false;
  // 1) classic live_stream endpoint: 200 + m3u8 while broadcasting
  try {
    const r = await http(`https://www.youtube.com/live_stream?channel=${channelId}&hl=ja`, { retries: 0, timeoutMs: 12000 });
    const live = r.ok && /\.m3u8|index\.m3u8/.test(r.text || '') ;
    probes.push({ name: 'live_stream', ok: true, live });
    manifestLive = !!live;
  } catch (e) {
    probes.push({ name: 'live_stream', ok: false, error: e.message });
  }
  // 2) innertube player on the /live target
  try {
    const liveVid = await liveVideoId(http, handle || `channel/${channelId}`, probes);
    if (liveVid) {
      let info = (await broadcastsP)?.[liveVid];
      if (!info) {
        const r = await http('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
          method: 'POST',
          headers: UA_JSON,
          body: JSON.stringify({ ...INNERTUBE_CTX, videoId: liveVid }),
          retries: 0,
          timeoutMs: 15000,
        });
        if (!r.ok) throw new Error(r.error || `Player HTTP ${r.status}`);
        info = broadcastInfo(r.json, liveVid);
      }
      if (info.error || info.status === 'unknown') throw new Error(info.error || 'Broadcast metadata unavailable.');
      if (info.channelId && info.channelId !== channelId) {
        probes.push({ name: 'innertube', ok: false, error: 'Live page video belongs to a different channel.' });
        return { live: false, uncertain: true, rejectedVideoId: liveVid, probes };
      }
      if (!info.channelId && !videos.some((video) => video.vid === liveVid)) {
        throw new Error('Live page video channel ownership could not be verified.');
      }
      const live = info.status === 'live';
      probes.push({ name: 'innertube', ok: !info.error, live, status: info.status, error: info.error });
      return { live, via: 'innertube', videoId: liveVid, title: info.title, probes };
    }
  } catch (e) {
    probes.push({ name: 'innertube', ok: false, error: e.message });
    return { live: false, uncertain: true, probes };
  }
  return { live: false, uncertain: manifestLive, probes };
}

async function liveVideoId(http, handle, probes) {
  const res = await http(`https://www.youtube.com/${handle}/live`, {
    headers: { 'accept-language': 'ja' },
    retries: 0,
    timeoutMs: 15000,
  });
  if (!res.ok) throw new Error(res.error || `Live page HTTP ${res.status}`);
  const html = res.text || '';
  const vid = (html.match(/<link itemprop="url" content="https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})"/) || [])[1] ||
    (html.match(/"videoId":"([\w-]{11})"/) || [])[1];
  const isLive = /"isLive":true|"isLiveNow":true|"liveBroadcastDetails":\{[^}]*"isLiveNow":true/.test(html);
  probes.push({ name: 'html', ok: res.ok, live: isLive, videoId: vid });
  return vid || null;
}

const BROWSE = 'https://www.youtube.com/youtubei/v1/browse?prettyPrint=false';

/**
 * Which channel does THIS account mean?
 *
 * deriveAccounts() gives every monitored person their own youtube account
 * ({ key, handle, channelId, label }), but the polling code used the source-level
 * `cfg.handle` - so with several people in the list, all of them polled the SAME
 * channel and the person-specific ones silently produced nothing new (their rows were
 * deduped against the first channel's). The account now wins; cfg is only the fallback
 * for a source that was configured without the talent table.
 */
const handleKeyOf = (h) => String(h || '').trim().toLowerCase();

function acctTarget(ctx) {
  const a = (ctx && ctx.account) || {};
  const cfg = (ctx && ctx.cfg) || {};
  const key = String(a.key || '');
  const looksChannel = /^UC[\w-]{22}$/.test(key);
  // cfg.handle is the legacy single-channel setting: it may only speak for an account that
  // has no identity of its own, otherwise every account inherits the first handle and the
  // per-channel split silently collapses again.
  const own = String(a.channelId || (looksChannel ? key : '') || '').trim();
  const ownKey = !looksChannel && (key.startsWith('@') || key.startsWith('http')) ? key : '';
  const handle = String(a.handle || ownKey || (own || (looksChannel ? key : '') ? '' : cfg.handle) || '').trim();
  // The account's OWN identity comes first. The resolved id is merely a cache, and an
  // older build wrote the first account's UC value into every account's state - trusting
  // the cache ahead of the account made all channels poll the same feed, which is the
  // reported "same video shown for people who are not streaming".
  const cached = String((ctx.state && ctx.state.channelId) || '').trim();
  const cachedFor = String((ctx.state && ctx.state.channelHandle) || '').trim();
  // cache is untrustworthy if it belongs to another account id, or was resolved for a
  // different handle than this account now uses (renaming a channel must not keep
  // serving the previous owner's feed)
  const staleCache = !!(cached && ((own && cached !== own) || (handle && cachedFor && cachedFor !== handle)));
  const channelId = own || cached || String(cfg.channelId || '').trim();
  const label = String(a.label || handle || (looksChannel ? key : '') || cfg.handle || 'YouTube').trim();
  return { handle, channelId, label, key: key || channelId || handle, staleCache };
}
const VIDEOS_PARAMS = 'EgZ2aWRlb3PyBgQKAjoA'; // 视频标签页
// 社区帖子标签页（channel tab 名 = "posts"）。同一串 params 对任何频道都通用，
// 实测有帖子的频道能拿到 postRenderer，没帖子的频道返回 channelOwnerEmptyStateRenderer。
const POSTS_PARAMS = 'EgZwb3N0cyIKAgquwA4=';
const CTX = { client: { clientName: 'WEB', clientVersion: '2.20241120.01.00', hl: 'ja', gl: 'JP' } };

/**
 * Pull videos out of an innertube tree. Handles YouTube's current
 * `lockupViewModel` shape (what the channel Videos tab returns today) and the
 * older `videoRenderer` / `gridVideoRenderer` / `reelItemRenderer` ones.
 */
const txt = (n) => {
  if (!n) return '';
  if (typeof n === 'string') return n;
  return String(n.content || n.simpleText || (n.runs && n.runs[0] && n.runs[0].text) || '');
};
/** "1.3万回視聴" / "7261回視聴" / "12K views" -> number */
function parseViews(t) {
  const m = String(t || '').match(/([\d.,]+)\s*(万|k|m|億)?/i);
  if (!m) return 0;
  const n = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(n)) return 0;
  const u = (m[2] || '').toLowerCase();
  return Math.round(n * (u === '万' ? 1e4 : u === '億' ? 1e8 : u === 'k' ? 1e3 : u === 'm' ? 1e6 : 1));
}
const thumbOf = (vm) => {
  const src = (((vm.contentImage || {}).thumbnailViewModel || {}).image || {}).sources || [];
  const big = src.slice(-1)[0] || {};
  if (big.url) return big.url;
  return (((vm.contentImage || {}).backfillImageViewModel || {}).image || {}).sources?.slice(-1)[0]?.url || '';
};
const badgeText = (vm) => {
  const overlays = (((vm.contentImage || {}).thumbnailViewModel || {}).overlays) || [];
  for (const o of overlays) {
    const b = (o.thumbnailBottomOverlayViewModel || {}).badges;
    if (b && b.length) {
      const t = txt((b[0] || {}).thumbnailBadgeViewModel || b[0]);
      if (t) return t;
    }
  }
  return '';
};

function walkVideos(node, out = [], depth = 0) {
  if (!node || depth > 26) return out;
  if (Array.isArray(node)) {
    for (const v of node) walkVideos(v, out, depth + 1);
    return out;
  }
  if (typeof node !== 'object') return out;
  for (const key of Object.keys(node)) {
    const v = node[key];
    if (key === 'lockupViewModel' && v && v.contentId) {
      const md = ((v.metadata || {}).lockupMetadataViewModel) || {};
      const rows = ((((md.metadata || {}).contentMetadataViewModel) || {}).metadataRows) || [];
      const parts = (rows[0] || {}).metadataParts || [];
      out.push({
        id: String(v.contentId),
        title: txt(md.title),
        rel: txt(parts[1] && parts[1].text) || txt(parts[0] && parts[0].text),
        views: parseViews(txt(parts[0] && parts[0].text) || txt(parts[1] && parts[1].text)),
        len: badgeText(v),
        thumb: thumbOf(v),
        ...(/^(UPCOMING|ライブ配信予定|配信予定|即将开始|直播预告)$/i.test(badgeText(v)) ? { upcoming: true } : {}),
      });
      continue;
    }
    if (key === 'videoRenderer' || key === 'gridVideoRenderer' || key === 'reelItemRenderer') {
      const vr = v || {};
      if (vr.videoId) {
        out.push({
          id: String(vr.videoId),
          title: txt(vr.title),
          rel: txt(vr.publishedTimeText) || txt(vr.shortDescriptionText),
          views: parseViews(txt(vr.viewCountText)),
          len: txt(vr.lengthText),
          thumb: ((vr.thumbnail || {}).thumbnails || []).slice(-1)[0]?.url || '',
          ...(vr.upcomingEventData ? { upcoming: true } : {}),
        });
      }
      continue;
    }
    if (key === 'richItemRenderer' || key === 'playlistVideoRenderer') {
      walkVideos(v && v.content ? v.content : v, out, depth + 1);
      continue;
    }
    walkVideos(v, out, depth + 1);
  }
  return out;
}
/**
 * Community posts (帖子) live in `postRenderer` blocks. YouTube only ever gives a
 * relative label ("3 天前" / "1 年前（編集済み）"), so times are approximated and
 * flagged, and "（編集済み）" means the label is the *edit* time, not the post time.
 */
function walkPosts(node, out = [], depth = 0) {
  if (!node || typeof node !== 'object' || depth > 30) return out;
  for (const k of Object.keys(node)) {
    if (k === 'postRenderer') {
      const p = node[k];
      const c = p.contentText || {};
      const text = c.simpleText || (c.runs || []).map((r) => r.text).join('');
      const timeRun = ((p.publishedTimeText || {}).runs || [])[0] || {};
      const imgs = [];
      const att = p.backstageAttachment || {};
      const grab = (n) => {
        if (!n || typeof n !== 'object') return;
        if (typeof n.url === 'string' && /^https/.test(n.url)) imgs.push(n.url);
        for (const key of Object.keys(n)) grab(n[key]);
      };
      if (att.backstageImageRenderer) grab(att.backstageImageRenderer);
      if (att.sharedPostThumbnailSetRenderer) grab(att.sharedPostThumbnailSetRenderer);
      const poll = att.pollRenderer ? (att.pollRenderer.choices || []).map((x) => (x.pollOptionRenderer || {}).text && ((x.pollOptionRenderer || {}).text.simpleText || ((x.pollOptionRenderer || {}).text.runs || []).map(r => r.text).join(''))) : null;
      const pid = p.postId || ((timeRun.navigationEndpoint || {}).browseEndpoint || {}).canonicalBaseUrl || '';
      const authorChannelId = p.authorEndpoint?.browseEndpoint?.browseId ||
        p.authorText?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId || '';
      const thumbnails = Array.isArray(p.authorThumbnail?.thumbnails) ? p.authorThumbnail.thumbnails : [];
      const avatar = [...thumbnails].reverse().find((thumbnail) => /^https?:\/\//i.test(String(thumbnail?.url || '')))?.url || '';
      out.push({
        id: String(pid).replace(/^\/(post\/)?/, ''),
        text,
        rel: timeRun.text || '',
        edited: /編集|edited|已编辑/i.test(timeRun.text || ''),
        images: [...new Set(imgs)].slice(0, 6),
        isPoll: !!att.pollRenderer,
        choices: poll || [],
        votes: parseNum((p.voteCount || {}).content || (p.voteCount || '').simpleText || ''),
        videoId: ((att.videoRenderer || {}).videoId) || '',
        url: p.postId ? `https://www.youtube.com/post/${p.postId}` : '',
        authorChannelId, avatar,
      });
    } else {
      walkPosts(node[k], out, depth + 1);
    }
  }
  return out;
}

function parseNum(x) {
  const m = String(x == null ? '' : x).replace(/[,\s]/g, '').match(/^(\d+(?:\.\d+)?)([KMB万亿千百]?)/i);
  if (!m) return 0;
  const mult = { k: 1e3, m: 1e6, b: 1e9, 万: 1e4, 億: 1e8, 千: 1e3, 百: 100 }[(m[2] || '').toLowerCase()] || 1;
  return Math.round(Number(m[1]) * mult);
}

function walkContinuations(node, acc = [], depth = 0) {
  if (!node || depth > 24) return acc;
  if (Array.isArray(node)) { for (const v of node) walkContinuations(v, acc, depth + 1); return acc; }
  if (typeof node !== 'object') return acc;
  for (const k of Object.keys(node)) {
    if (k === 'continuationCommand' && node[k].token) acc.push(node[k].token);
    else walkContinuations(node[k], acc, depth + 1);
  }
  return acc;
}

/**
 * 回溯：频道「视频」标签页的 innertube 分页。相比 RSS（只有最新 15 条），
 * 这里能一直翻到很旧的归档；日期只有「2天前 / 3か月前」这种相对文本，
 * 用 core/history 的 parseRelative 近似，足够分块与排序用。
 */
async function loadOlder(ctx) {
  const { http, account, cfg, state, log } = ctx;
  const win = ctx.win || { from: Date.now() - 7 * 864e5, to: Date.now(), days: 7 };
  const t = acctTarget(ctx);
  const channelId = t.channelId || state.channelId || cfg.channelId || account.key;
  if (!channelId || !channelId.startsWith('UC')) return { items: [], hasMore: false, unsupported: '未解析到频道 ID（先让 YouTube 完成一次检查）' };
  const acc = account || { key: channelId, label: cfg.handle || 'YouTube' };
  const seen = new Set(state.historySeen || []);
  let token = state.historyToken || null;
  const out = [];
  let hasMore = false;
  let guard = 0;
  const first = async () => {
    const res = await http(BROWSE, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-language': 'ja' },
      body: JSON.stringify({ context: CTX, browseId: channelId, params: VIDEOS_PARAMS }),
      retries: 1,
    });
    return res.json;
  };
  let data = token ? null : await first();
  if (!token && !data) throw new Error('browse 无响应');
  while (data || token) {
    if (!data) {
      const res = await http(BROWSE, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept-language': 'ja' },
        body: JSON.stringify({ context: CTX, continuation: token }),
        retries: 1,
      });
      data = res.json;
      if (!data) throw new Error('continuation 无响应');
    }
    const vids = walkVideos(data.contents || data);
    const upcomingCandidates = vids.filter((video) => video.upcoming).map((video) => ({ vid: video.id }));
    if (upcomingCandidates.length) await videoBroadcasts(ctx, upcomingCandidates, false);
    let oldest = Date.now();
    for (const v of vids) {
      seen.add(v.id);
      const rel0 = parseRelative(v.rel);
      // YouTube's browse tab only gives coarse labels ("4 年前"): flag those so
      // the UI says ≈ instead of pretending we know the minute, and so ordering
      // inside one coarse bucket keeps the API's own (newest-first) order.
      const ts = rel0 || Date.now();
      const coarse = /年前|个月前|years?|months?|年|月/.test(String(v.rel || ''));
      if (ts < oldest) oldest = ts;
      const tooNew = ts > win.to + 6 * 3600000;
      if (tooNew) continue;
      const broadcast = state.videoBroadcasts?.[v.id];
      const upcoming = broadcast?.status === 'upcoming';
      out.push(
        makeItem({
          source: SOURCE,
          accountId: acc.key,
          accountLabel: acc.label || (cfg.handle || 'YouTube'),
          talent: acc.talent || null,
          nativeId: v.id,
          id: `${SOURCE}:${acc.key}:${v.id}`,
          kind: upcoming ? 'live_upcoming' : 'video',
          title: v.title,
          text: upcoming ? '' : v.len ? `时长 ${v.len}${v.rel ? ` · ${v.rel}` : ''}` : v.rel || '',
          url: `https://www.youtube.com/watch?v=${v.id}`,
          ts,
          images: [v.thumb],
          metrics: { views: v.views || 0 },
          extra: {
            via: 'history', relative: v.rel, channelId, tsApprox: coarse, timeUnknown: !rel0,
            ...(broadcast ? { broadcastStatus: broadcast.status, scheduledStartTs: broadcast.scheduledStartTs } : {}),
          },
        })
      );
    }
    const conts = walkContinuations(data);
    token = conts[conts.length - 1] || null;
    hasMore = !!token;
    if (out.length && oldest < win.from) {
      // we have walked past the requested window: report that more exists, and
      // let the manager drop the overshoot rather than dumping years of videos
      hasMore = !!token;
      break;
    }
    if (++guard >= 8 || out.length >= 300) break;
    data = null;
  }
  // the same pull also walks the Posts tab: 回溯 has to cover 帖子, not only videos
  let postsMore = false;
  let postCount = 0;
  if (cfg.includePosts !== false) {
    try {
      const pr = await fetchPosts(ctx, channelId, win.from);
      postsMore = !!pr.hasMore;
      const known = new Set(state.postsSeen || []);
      for (const it of postItems(ctx, channelId, pr.posts)) {
        if (known.has(it.nativeId)) continue;
        known.add(it.nativeId);
        if (Number(it.ts) > win.to + 6 * 3600000) continue; // already covered
        out.push(it);
        postCount++;
      }
      state.postsSeen = [...known].slice(-600);
    } catch (e) {
      log && log(`${SOURCE} posts history failed: ${e.message}`);
    }
  }
  state.historyToken = token;
  state.historySeen = [...seen].slice(-600);
  state.coveredFromTs = Math.min(state.coveredFromTs || Date.now(), ...out.map((i) => Number(i.ts) || Date.now()));
  log && log(`${SOURCE} history: +${out.length} items`);
  return { items: out, hasMore: !!token || postsMore, mode: 'innertube-browse', postCount };
}

/**
 * 频道「帖子」标签页：RSS 和 browse 的视频页都不含社区帖子，必须单独取。
 * 只有相对时间（"3 天前"），所以标 tsApprox；解析不出来就标 timeUnknown，
 * 由 UI 显示「时间未知」而不是编一个日期。
 */
const clampDays2 = (v) => Math.max(1, Math.min(365, Math.round(Number(v) || 7)));

async function fetchPosts(ctx, channelId, floorTs) {
  const { http, state, log } = ctx;
  let token = state.postsToken || null;
  let guard = 0;
  const raw = [];
  let stoppedAtFloor = false;
  while (guard++ < 4) {
    const body = token
      ? { context: CTX, continuation: token }
      : { context: CTX, browseId: channelId, params: POSTS_PARAMS };
    const res = await http(BROWSE, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-language': 'ja' },
      body: JSON.stringify(body),
      retries: 1,
    });
    const data = res.json;
    if (!data) break;
    raw.push(...walkPosts(data.contents || data));
    const oldest = Math.min(
      ...raw.map((p) => parseRelative(p.rel)).filter((t) => t > 0),
      Number.MAX_SAFE_INTEGER
    );
    const conts = walkContinuations(data);
    token = conts[conts.length - 1] || null;
    if (oldest < Number.MAX_SAFE_INTEGER && oldest <= floorTs) {
      stoppedAtFloor = true;
      break; // walked past the window, no need for more posts pages
    }
    if (!token) break;
  }
  // remember where to resume; if we hit the floor the next fill starts from here
  state.postsToken = token || null;
  log && log(`youtube posts: ${raw.length} items (${stoppedAtFloor ? 'window start reached' : token ? 'older posts available' : 'end reached'})`);
  return { posts: raw, hasMore: !!token, stoppedAtFloor };
}

function postItems(ctx, channelId, posts) {
  const { account, cfg } = ctx;
  const out = [];
  for (const p of posts) {
    if (!p.id) continue;
    const rel0 = parseRelative(p.rel);
    const first = String(p.text || '').split(/\r?\n/)[0].trim();
    out.push(
      makeItem({
        source: SOURCE,
        accountId: account.key,
        accountLabel: account.label || target.label,
        kind: 'post',
        title: (first || 'YouTube 社区帖子').slice(0, 72),
        text: String(p.text || '').slice(0, 1200) + (p.isPoll && (p.choices || []).length ? `\n投票：${p.choices.join(' / ')}` : ''),
        url: p.url || `https://www.youtube.com/post/${p.id}`,
        nativeId: `post:${p.id}`,
        id: `${SOURCE}:${account.key}:post:${p.id}`,
        ts: rel0 || Date.now(),
        avatar: p.authorChannelId === channelId ? p.avatar : '',
        images: p.images || [],
        metrics: { votes: p.votes || 0 },
        extra: {
          via: 'posts',
          channelId,
          relative: p.rel,
          tsApprox: !!rel0,
          timeUnknown: !rel0,
          edited: !!p.edited,
          poll: p.isPoll ? p.choices : null,
        },
      })
    );
  }
  return out;
}

module.exports = {
  internal: { walkPosts, walkVideos, parseNum, fetchPosts, POSTS_PARAMS, VIDEOS_PARAMS, acctTarget, broadcastInfo },
  source: SOURCE,
  label: 'YouTube',
  kind: 'both',
  icon: '▶️',
  history: true,
  historyHow: '用频道“视频”页的 innertube continuation 翻页（RSS 只有最新 15 条）',
  loadOlder,
  async check(ctx) {
    const { account, state, http, cfg, log } = ctx;
    const target = acctTarget(ctx);
    account.key = target.key;
    account.label = account.label || target.label;
    // resolution is cached in per-account state so a wrong setting never sticks
    let channelId = target.channelId;
    // A mis-typed Channel ID that is not 24 chars, or an id that does not belong to this
    // account's handle, must not silently poll another person's feed.
    if (channelId && !/^UC[\w-]{22}$/.test(channelId)) {
      log && log(`youtube ${account.key}: ignored invalid channel ID ${channelId}; resolving by handle`);
      channelId = '';
    }
    const cacheId = () => {
      state.channelId = channelId;
      state.channelHandle = target.handle || '';
    };
    // A cache that cannot be matched to this account's handle is verified once: resolving
    // the handle is one cheap request, while silently polling the wrong channel duplicated
    // one person's videos across everybody (the reported bug).
    if (channelId && target.handle && ctx.state.channelChecked !== handleKeyOf(target.handle)) {
      ctx.state.channelChecked = handleKeyOf(target.handle);
      try {
        const viaHandle = await resolveChannel(http, target.handle);
        if (viaHandle && viaHandle !== channelId) {
          log && log(`youtube ${account.key}: cached channel ${channelId} did not match handle ${target.handle}; corrected to ${viaHandle}`);
          channelId = viaHandle;
        }
      } catch (e) {
        // verification must never break polling - keep the cached channel and retry next time
        ctx.state.channelChecked = '';
        log && log(`youtube ${account.key}: channel verification failed (${e.message}); temporarily using cached ID ${channelId}`);
      }
    }
    if (target.staleCache) {
      log && log(`youtube ${account.key}: discarded stale channel cache ${state.channelId} -> ${target.channelId || 'resolve for this account'}`);
      delete state.channelId;
    }
    if (!channelId.startsWith('UC')) {
      if (!target.handle) throw new Error('缺少 YouTube handle / Channel ID（在监控名单里填写该人员的频道）');
      const found = await resolveChannel(http, target.handle);
      if (!found) throw new Error(`channel id not resolved for ${target.handle}`);
      channelId = found;
      cacheId();
      log && log(`youtube channelId resolved: ${channelId} (${target.handle})`);
    } else {
      cacheId();
    }

    // community posts are a separate tab: kick the request off now so it overlaps
    // with the RSS/live probes instead of adding latency
    const postsWanted = cfg.includePosts !== false;
    const postsP = postsWanted
      ? fetchPosts(ctx, channelId, Date.now() - clampDays2(cfg.postsWindowDays || (ctx.win && ctx.win.days) || 7) * 864e5).catch((e) => {
          log && log(`youtube posts failed: ${e.message}`);
          return { posts: [], hasMore: false, error: e.message };
        })
      : null;
    let entries = [];
    let rssErr = null;
    try {
      entries = await rssFetch(http, channelId);
    } catch (err) {
      rssErr = err;
      log && log(`youtube rss failed for ${channelId}: ${err.message}`);
    }
    const emptyChannel = !rssErr && !entries.length;
    const first = !state.seeded;
    const thumb = entries[0];

    // live-state machine
    const videos = entries.slice(0, 12);
    const broadcastsP = videoBroadcasts(ctx, videos, !rssErr);
    const [liveProbe, broadcasts] = await Promise.all([
      probeLive(http, channelId, target.handle, videos, broadcastsP),
      broadcastsP,
    ]);
    const broadcasting = videos.find((video) => {
      const info = broadcasts[video.vid];
      return info?.status === 'live' && !info.error && (!info.channelId || info.channelId === channelId);
    });
    const probe = broadcasting
      ? { live: true, via: 'player', videoId: broadcasting.vid, title: broadcasts[broadcasting.vid].title || broadcasting.title }
      : liveProbe;
    const liveThumb = videos.find((video) => video.vid === probe.videoId);
    if (probe.rejectedVideoId && state.liveVideoId === probe.rejectedVideoId) {
      log && log(`youtube ${account.key}: discarded live state for video owned by another channel (${probe.rejectedVideoId})`);
      state.live = false;
      state.liveVideoId = null;
      state.startedAt = null;
      state.lastLiveTitle = '';
      state.liveCover = '';
      state.lastThumb = '';
      state.lastSeenLiveAt = null;
    }
    const wasLive = !!state.live;
    const previousBroadcast = broadcasts[state.liveVideoId];
    const uncertain = !!probe.uncertain && !(previousBroadcast && !previousBroadcast.error &&
      ['ended', 'video'].includes(previousBroadcast.status));
    const items = [];

    if (probe.live && (!wasLive || state.liveVideoId !== probe.videoId)) {
      items.push(
        makeItem({
          source: SOURCE,
          accountId: account.key,
          accountLabel: account.label || target.label,
          kind: 'live_start',
          title: '🔴 YouTube 开播了！',
          text: probe.title || liveThumb?.title || '正在直播',
          url: `https://www.youtube.com/watch?v=${probe.videoId}`,
          nativeId: probe.videoId,
          ts: Date.now(),
          live: true,
          images: liveThumb ? [liveThumb.thumb] : [],
          extra: { via: probe.via, channelId, startTs: Date.now(), startSource: 'observed', broadcastStatus: 'live' },
        })
      );
      state.live = true;
      state.liveVideoId = probe.videoId;
      state.startedAt = Date.now();
      state.lastLiveTitle = probe.title || liveThumb?.title || '';
      state.lastThumb = '';
      state.liveCover = '';
      if (liveThumb && liveThumb.thumb) {
        state.lastThumb = liveThumb.thumb;
        state.liveCover = liveThumb.thumb;
      }
      state.lastSeenLiveAt = Date.now();
    } else if (!probe.live && !uncertain && wasLive) {
      items.push(
        makeItem({
          source: SOURCE,
          accountId: account.key,
          accountLabel: account.label || (ctx.account && ctx.account.label) || 'YouTube',
          kind: 'live_end',
          title: '⏹ YouTube 直播结束',
          text: state.lastLiveTitle || '',
          url: `https://www.youtube.com/watch?v=${state.liveVideoId || ''}`,
          nativeId: `end-${state.liveVideoId || Date.now()}`,
          ts: Date.now(),
          live: false,
          // the end alert keeps a thumbnail so the card is not text-only
          images: [state.liveCover || state.lastThumb].filter(Boolean),
          extra: {
            durationMin: state.startedAt ? Math.max(1, Math.round(((state.lastSeenLiveAt || Date.now()) - state.startedAt) / 60000)) : null,
            startTs: state.startedAt || null,
            endUnknown: !state.lastSeenLiveAt,
            endApprox: !!state.lastSeenLiveAt && Date.now() - state.lastSeenLiveAt > 5 * 60000,
            endTs: Date.now(),
            startSource: 'observed',
          },
        })
      );
      state.live = false;
      state.liveVideoId = null;
      state.startedAt = null;
    }
    if (probe.live && state.liveVideoId) {
      state.lastLiveTitle = probe.title || state.lastLiveTitle;
      state.lastSeenLiveAt = Date.now();
    }

    // new videos / streams from the feed
    state.seen = state.seen || {};
    for (const e of videos) {
      state.seen[e.vid] = 1;
      // the engine silences history on the very first run, so we can always return it
      if (items.some((i) => i.nativeId === e.vid)) continue;
      const isLiveEntry = !!probe.live && e.vid === (probe.videoId || state.liveVideoId);
      const broadcast = broadcasts[e.vid];
      const upcoming = !isLiveEntry && broadcast?.status === 'upcoming';
      items.push(
        makeItem({
          source: SOURCE,
          accountId: account.key,
          accountLabel: account.label || (ctx.account && ctx.account.label) || 'YouTube',
          kind: isLiveEntry ? 'live_start' : upcoming ? 'live_upcoming' : 'video',
          title: e.title,
          text: '',
          url: `https://www.youtube.com/watch?v=${e.vid}`,
          nativeId: e.vid,
          id: `${SOURCE}:${account.key}:${e.vid}`,
          ts: e.published || Date.now(),
          live: isLiveEntry,
          images: [e.thumb],
          metrics: { views: e.views },
          extra: {
            updated: e.updated, channelId, tsApprox: false, timeUnknown: !e.published,
            broadcastStatus: broadcast?.status || 'unknown',
            scheduledStartTs: upcoming ? broadcast.scheduledStartTs : 0,
          },
        })
      );
    }
    const postsRes = postsP ? await postsP : { posts: [], hasMore: false };
    const ownAvatar = (postsRes.posts || []).find((post) => post.authorChannelId === channelId && post.avatar);
    if (ownAvatar) state.channelAvatar = { channelId, url: ownAvatar.avatar };
    const avatar = state.channelAvatar?.channelId === channelId ? state.channelAvatar.url : '';
    if (avatar) for (const item of items) if (!item.avatar) item.avatar = avatar;
    if (postsRes.posts && postsRes.posts.length) items.push(...postItems(ctx, channelId, postsRes.posts));
    if (first) state.seeded = true;
    state.snapshot = {
      live: !!state.live,
      latest: thumb ? { title: thumb.title, url: `https://www.youtube.com/watch?v=${thumb.vid}`, ts: thumb.published, views: thumb.views } : null,
      probes: probe.probes || [],
    };
    return {
      items,
      live: !!state.live,
      ok: !rssErr && !uncertain,
      channelId,
      detail: rssErr
        ? `订阅源失败：${String(rssErr.message).slice(0, 40)}`
        : uncertain
        ? '直播状态无法核实'
        : probe.live
        ? 'LIVE 正在直播'
        : emptyChannel && !items.length
        ? '该频道没有公开视频'
        : `最新：${(thumb && thumb.title || '').slice(0, 28)}`,
      posts: postsRes.posts ? postsRes.posts.length : 0,
      postsHasMore: !!postsRes.hasMore,
      hint:
        (rssErr
          ? `订阅源不可用（${String(rssErr.message).slice(0, 50)}）：请核对监控名单里的 YouTube handle / Channel ID`
          : emptyChannel && !items.length
          ? '频道存在但没有公开视频（或全部为成员专享），因此没有新内容可提醒'
          : '') ||
        (uncertain ? '直播页面的视频归属或状态无法核实，保留上次直播状态；请稍后重试。' : '') ||
        (!probe.live && probe.probes && probe.probes.every((p) => p.ok === false) ? 'YouTube 检测接口受限，仅用 RSS 判断新视频' : '') ||
        (Object.values(broadcasts).some((video) => video.error) ? '部分视频的直播或预约状态未能核实，将在后续检查中重试' : '') ||
        (postsWanted && postsRes.error ? `社区帖子获取失败：${postsRes.error}` : ''),
    };
  },
};
