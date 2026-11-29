'use strict';
/**
 * X / Twitter monitor for @yahchan88 and @yaaahchan888.
 * anonymous scraping is heavily rate limited, so this adapter tries, in order:
 *   api        official API v2 (needs a bearer token)         <- most reliable
 *   graphql    account cookies (auth_token + ct0)             <- personal use
 *   syndication embed-timeline endpoint (no credentials)       <- often 429
 *   rss        RSSHub / Nitter base url                        <- needs a host
 *   browser    scrape the profile in the app's hidden Chromium <- needs one login
 */
const { makeItem, mentionsLive } = require('../core/item');
const { htmlToText } = require('../core/util');
const { fmtCN } = require('../core/timefmt');

const SOURCE = 'twitter';
const ORDER = {
  // The logged-in browser session runs BEFORE the anonymous endpoints now: syndication is
  // rate limited (429) and the GraphQL query ids rotate, so an app whose x.com session is
  // visibly working in the embedded browser was still reporting "nothing at all".
  // api/graphql stay first because they are cheap, precise and carry paging cursors.
  auto: ['browser', 'graphql', 'api', 'syndication', 'rss'],
};

/* ---------------- strategy: official API v2 ---------------- */
async function byApi(ctx, username) {
  const { http, cfg, state } = ctx;
  if (!cfg.bearer) throw new Error('no bearer token configured');
  if (!state.userId) {
    const r = await http(`https://api.x.com/2/users/by/username/${username}?user.fields=description,public_metrics`, {
      headers: { authorization: `Bearer ${cfg.bearer}` },
    });
    if (!r.json?.data) throw new Error(r.text.slice(0, 120) || 'lookup failed');
    state.userId = r.json.data.id;
  }
  const q = new URLSearchParams({
    max_results: '20',
    'tweet.fields': 'created_at,public_metrics,attachments,lang,source',
    'exclude': 'retweets,replies',
  });
  if (state.sinceId) q.set('since_id', state.sinceId);
  const res = await http(`https://api.x.com/2/users/${state.userId}/tweets?${q}`, {
    headers: { authorization: `Bearer ${cfg.bearer}` },
  });
  if (!res.json) throw new Error(res.error || 'api error');
  if (res.json.errors && !res.json.data) throw new Error(res.json.errors[0]?.message || 'api error');
  const tweets = res.json.data || [];
  if (tweets.length) state.sinceId = tweets[0].id;
  return tweets.map((t) => apiItem(ctx, t, username));
}

function apiItem(ctx, t, username) {
  return makeItem({
    source: SOURCE,
    accountId: username,
    accountLabel: ctx.account.label || `@${username}`,
    nativeId: t.id,
    id: `${SOURCE}:${username}:${t.id}`,
    kind: 'post',
    title: '',
    text: t.text || '',
    url: `https://x.com/${username}/status/${t.id}`,
    author: `@${username}`,
    ts: t.created_at || Date.now(),
    images: (t.attachments?.photos || []).map((p) => p.url).slice(0, 4),
    metrics: {
      likes: t.public_metrics?.like_count || 0,
      reposts: t.public_metrics?.retweet_count || 0,
      comments: t.public_metrics?.reply_count || 0,
      views: t.public_metrics?.impression_count || 0,
    },
    extra: { lang: t.lang, via: 'api' },
  });
}

/* ---------------- strategy: graphql with account cookies ---------------- */

/** the rest_id lookup, shared by the poll and the backfill (which may run first) */
async function ensureRestId(ctx, username) {
  const { http, state } = ctx;
  if (state.restId) return state.restId;
  const u = await http(`https://api.x.com/graphql/G3KGOASz96M-Qu0nwmGXNg/UserByScreenName?variables=${encodeURIComponent(
    JSON.stringify({ screen_name: username, withSafetyModeUserFollowed: false })
  )}`, { headers: cookieHeaders(ctx), retries: 0 });
  const id = u.json?.data?.user?.result?.rest_id;
  if (!id) throw new Error(`userId not found for ${username} (${u.status})`);
  state.restId = id;
  return id;
}

/**
 * One instruction list -> items + the bottom cursor. There used to be two copies of this
 * walk (the poll had the modern one, loadOlder still looked for `content.tweet`), so history
 * silently parsed 0 tweets from a payload the poll parsed fine.
 */
function graphqlPageItems(ctx, username, json) {
  const uRes = json?.data?.user?.result || {};
  const instructions =
    uRes.timeline_v2?.timeline?.instructions ||
    uRes.timeline?.timeline?.instructions ||
    uRes.tweets?.timeline?.instructions ||
    uRes.timeline?.instructions ||
    json?.data?.user?.timeline_v2?.timeline?.instructions ||
    [];
  const items = [];
  let bottom = null;
  const eat = (e) => {
    const c = (e && e.content) || {};
    const eid = (e && (e.entryId || e.entry_id)) || '';
    if (eid.startsWith('cursor-bottom')) bottom = c.cursor?.value || c.value || bottom;
    if (eid.startsWith('cursor-top') && (c.cursor || {}).value) ctx.state.cursorTop = c.cursor.value;
    const res = c.itemContent?.tweet_results?.result || (c.itemContent && c.itemContent.tweet) || c.tweet ||
      c.items?.[0]?.item?.content?.itemContent?.tweet_results?.result || null;
    if (!res) return;
    if (res.__typename === 'TweetTombstone' || res.tombstone) return;
    if ((res.visibility_results?.type || '').includes('TweetTombstone')) return;
    const legacy = res.legacy;
    if (legacy) items.push(graphqlItem(ctx, res, legacy, username));
  };
  for (const i of instructions) {
    for (const e of i.entries || i.addEntries?.entries || []) eat(e);
    for (const it of i.moduleItems || i.items || []) eat(it.item || it);
  }
  return { items, bottom };
}

async function byGraphQL(ctx, username) {
  const { http, cfg, state } = ctx;
  if (!cfg.authCookie || !cfg.ct0) throw new Error('missing auth_token / ct0');
  await ensureRestId(ctx, username);
  const variables = {
    userId: state.restId,
    count: 20,
    includePromotedContent: false,
    withQuickPromoteEligibilityTweetFields: false,
    withVoice: false,
    withV2Timeline: true,
  };
  if (state.cursor) variables.cursor = state.cursor;
  const res = await http(
    `https://api.x.com/graphql/v1rqTNizb2Qc114Sv90BXQ/UserTweets?variables=${encodeURIComponent(
      JSON.stringify(variables)
    )}&features=${encodeURIComponent(commonFeatures())}`,
    { headers: cookieHeaders(ctx), retries: 0 }
  );
  if (!res.json) throw new Error(`graphql http ${res.status} ${res.error || ''}`);
  // X answers 200 with an `errors` array when the query id or feature flags are rejected
  // (e.g. [432] RouteNotFound). Swallowing that produced the useless label `graphql:empty`.
  const gerr = (res.json.errors && res.json.errors[0]) || (res.json.data && res.json.data.user && res.json.data.user.result && res.json.data.user.result.__typename === 'TimelineLogoutRequired' ? { message: '需要重新登录（logout required）' } : null);
  if (gerr) throw new Error(`graphql: ${gerr.message || gerr.code || JSON.stringify(gerr).slice(0, 80)}`);
  if (res.json.data && res.json.data.user && res.json.data.user.result == null) {
    throw new Error('graphql: 该账号不存在或受保护（user result 为空）');
  }
  const { items, bottom } = graphqlPageItems(ctx, username, res.json);
  if (bottom) state.cursor = bottom;
  return items;
}

/** pbs.twimg.com urls accept a trailing :large / :medium size hint */
function bigPhoto(m) {
  const u = m.media_url_https || m.url || '';
  if (!/^https:\/\/pbs\.twimg\.com/i.test(u)) return u;
  return /:\w+$|\/format=/.test(u) ? u : u + ':large';
}

function graphqlItem(ctx, tweet, legacy, username) {
  const photos = (legacy.extended_entities?.media || legacy.entities?.media || legacy.entity_metadata?.media_details?.details || [])
    .filter((m) => m.media_url_https || m.url)
    .map(bigPhoto)
    .slice(0, 4);
  return makeItem({
    source: SOURCE,
    accountId: username,
    accountLabel: ctx.account.label || `@${username}`,
    nativeId: legacy.id_str || tweet.rest_id,
    id: `${SOURCE}:${username}:${legacy.id_str || tweet.rest_id}`,
    kind: 'post',
    text: legacy.full_text || legacy.text || '',
    url: `https://x.com/${username}/status/${legacy.id_str}`,
    author: `@${username}`,
    ts: legacy.created_at ? Date.parse(legacy.created_at) : Date.now(),
    images: photos,
    metrics: {
      likes: Number(legacy.favorite_count) || 0,
      reposts: Number(legacy.retweet_count) || 0,
      comments: Number(legacy.reply_count) || 0,
      views: Number(legacy.views?.count) || 0,
    },
    live: mentionsLive(legacy.full_text || ''),
    extra: { via: 'graphql' },
  });
}

function cookieHeaders(ctx) {
  return {
    authorization: 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
    'x-csrf-token': ctx.cfg.ct0 || '',
    cookie: `auth_token=${ctx.cfg.authCookie}; ct0=${ctx.cfg.ct0}`,
    'x-twitter-active-user': 'yes',
    'x-twitter-auth-type': 'OAuth2Session',
    referer: 'https://x.com/',
  };
}

function commonFeatures() {
  return JSON.stringify({
    responsive_web_graphql_exclude_directive_enabled: true,
    verified_phone_label_enabled: false,
    creator_subscriptions_tweet_preview_api_enabled: true,
    responsive_web_graphql_timeline_navigation_enabled: true,
    responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
    c9s_tweet_anatomy_moderator_badge_enabled: true,
    tweetypie_unmention_optimization_enabled: true,
    responsive_web_edit_tweet_api_enabled: true,
    graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
    view_counts_everywhere_api_enabled: true,
    long_form_notecard_api_enabled: true,
    tweet_awards_web_tipping_enabled: false,
    FreedomOfSpeechNotEditable: true,
    responsive_web_twitter_article_tweet_consumption_enabled: true,
    tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
    rweb_video_timestamps_enabled: true,
    long_form_notecard_composition_enabled: true,
    responsive_web_graphql_user_context_autoplay_enabled: true,
  });
}

/* ---------------- strategy: syndication (no login) ---------------- */
async function bySyndication(ctx, username) {
  // anonymous syndication gets rate limited hard; respect a cooldown so a fast interval
  // does not extend the ban, and say so in the strategy list
  if (ctx.state.syndicateUntil && Date.now() < ctx.state.syndicateUntil) {
    const e = new Error('cooldown');
    e.cooldown = true;
    throw e;
  }
  const { http } = ctx;
  const res = await http(`https://syndication.twitter.com/srv/timeline-profile/screen-name/${username}`, {
    retries: 0,
    timeoutMs: 15000,
    headers: { 'accept-language': 'ja,en;q=0.8' },
  });
  const m = (res.text || '').match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!res.ok || !m) throw new Error(`syndication http ${res.status}`);
  let data;
  try {
    data = JSON.parse(m[1]);
  } catch {
    throw new Error('syndication payload unparsable');
  }
  const entries = data?.props?.pageProps?.timeline?.entries || [];
  return entries.map((e) => {
    const tl = e.content?.tweet || {};
    return makeItem({
      source: SOURCE,
      accountId: username,
      accountLabel: ctx.account.label || `@${username}`,
      nativeId: tl.id_str,
      id: `${SOURCE}:${username}:${tl.id_str}`,
      kind: 'post',
      text: tl.full_text || tl.text || '',
      url: `https://x.com/${username}/status/${tl.id_str}`,
      author: `@${username}`,
      ts: tl.created_at ? Date.parse(tl.created_at) : Date.now(),
      images: (tl.entities?.media || []).map((x) => x.media_url_https + ':small').slice(0, 4),
      metrics: { likes: tl.favorite_count || 0, reposts: tl.retweet_count || 0 },
      extra: { via: 'syndication' },
    });
  });
}

/* ---------------- strategy: RSS (RSSHub / Nitter) ---------------- */
async function byRss(ctx, username) {
  const { http } = ctx;
  const base = (ctx.cfg.rssUrl || '').trim();
  if (!base) throw new Error('no rss url configured');
  const url = base.includes('{user}') ? base.replace('{user}', username) : `${base.replace(/\/$/, '')}/${username}`;
  const res = await http(url, { retries: 1 });
  if (!res.ok || !/<(entry|item)[\s>]/i.test(res.text || '')) throw new Error(`rss http ${res.status}`);
  const { xmlItems, xmlTag, decodeEntities } = require('../core/util');
  return xmlItems(res.text).map((b) => {
    const link = xmlTag(b, 'link') || (b.match(/href="([^"]+)"/) || [])[1] || '';
    const idm = link.match(/status\/(\d+)/) || link.match(/[?&]id=([\w-]+)/) || [];
    return makeItem({
      source: SOURCE,
      accountId: username,
      accountLabel: ctx.account.label || `@${username}`,
      nativeId: idm[1] || link,
      id: `${SOURCE}:${username}:${idm[1] || link}`,
      kind: 'post',
      title: decodeEntities(xmlTag(b, 'title')),
      text: htmlToText(xmlTag(b, 'content', 'description', 'summary'), 400),
      url: link,
      author: `@${username}`,
      ts: xmlTag(b, 'published', 'updated', 'pubDate') || Date.now(),
      extra: { via: 'rss' },
    });
  });
}

/**
 * 回溯。两条可用路径：
 *  - api     : v2 的 start_time / end_time + meta.next_token（官方分页，最可靠）
 *  - graphql : UserTweets 的 cursor 链（登录 Cookie 模式），每次带上一次拿到的 bottom cursor
 * 其余策略（syndication / rss / browser）本身不支持向更早翻页，直接说明而不是假装成功。
 */
async function loadOlder(ctx) {
  const { cfg, account, state, http, log } = ctx;
  const username = account.username || account.key;
  const win = ctx.win || { from: Date.now() - 7 * 864e5, to: Date.now(), days: 7 };
  // History needs a strategy with a cursor. `state.strategy` records what the POLL used, and
  // since v1.6.7 the poll prefers the embedded browser, which has no paging at all - trusting
  // it here meant a 60-day sync archived one screenful and then reported 「不支持向更早翻页」
  // even though account cookies were present.
  const cookieReady = !!(cfg.authCookie && cfg.ct0) || !!ctx.xHasAuth;
  const cursorless = ['browser', 'syndication', 'rss', 'auto'];
  let mode = state.strategy && !cursorless.includes(state.strategy) ? state.strategy : cfg.strategy;
  if (cursorless.includes(mode) || (mode === 'graphql' && !cookieReady) || (mode === 'api' && !cfg.bearer)) {
    mode = cookieReady && (!cfg.bearer || state.historyCursor) ? 'graphql' : cfg.bearer ? 'api' : mode;
  }

  if (mode === 'api' && cfg.bearer) {
    if (!state.userId) await byApi({ ...ctx, state: { ...state, sinceId: null } }, username).catch(() => {});
    if (!state.userId) throw new Error('无法解析用户 ID（需要 Bearer token）');
    const out = [];
    let token = state.historyToken || null;
    let pages = 0;
    let hasMore = false;
    do {
      const q = new URLSearchParams({
        max_results: '100',
        'tweet.fields': 'created_at,public_metrics,attachments,lang',
        exclude: 'retweets',
        end_time: new Date(Math.min(win.to, Date.now()) - 1000).toISOString().replace(/\.\d+Z$/, 'Z'),
      });
      if (win.from) q.set('start_time', new Date(win.from).toISOString().replace(/\.\d+Z$/, 'Z'));
      if (token) q.set('next_token', token);
      const res = await http(`https://api.x.com/2/users/${state.userId}/tweets?${q}`, {
        headers: { authorization: `Bearer ${cfg.bearer}` },
      });
      if (!res.json || !res.json.data) {
        const msg = (res.json && (res.json.detail || res.json.title)) || res.error || `http ${res.status}`;
        throw new Error(msg);
      }
      const items = res.json.data.map((t) => apiItem(ctx, t, username));
      out.push(...items);
      hasMore = !!(res.json.meta && res.json.meta.next_token);
      token = (res.json.meta && res.json.meta.next_token) || null;
      const oldest = Math.min(...items.map((i) => Number(i.ts) || Date.now()));
      if (items.length && oldest < win.from) hasMore = false;
      pages++;
    } while (hasMore && pages < 6 && out.length < 300);
    state.historyToken = hasMore ? token : null;
    state.coveredFromTs = Math.min(state.coveredFromTs || Date.now(), ...out.map((i) => Number(i.ts) || Date.now()));
    log && log(`${SOURCE} history(@${username}): +${out.length} items`);
    return { items: out, hasMore, mode: 'api', cursor: { token } };
  }

  if (mode === 'graphql' && cookieReady) {
    await ensureRestId(ctx, username);
    const vars = {
      userId: state.restId,
      count: 40,
      includePromotedContent: false,
      withQuickPromoteEligibilityTweetFields: false,
      withVoice: false,
      withV2Timeline: true,
    };
    if (state.historyCursor) vars.cursor = state.historyCursor;
    const res = await http(
      `https://api.x.com/graphql/v1rqTNizb2Qc114Sv90BXQ/UserTweets?variables=${encodeURIComponent(JSON.stringify(vars))}&features=${encodeURIComponent(commonFeatures())}`,
      { headers: cookieHeaders(ctx), retries: 0 }
    );
    if (!res.json) throw new Error(`graphql http ${res.status}`);
    const walked = graphqlPageItems(ctx, username, res.json);
    const items = walked.items;
    const bottom = walked.bottom;
    state.historyCursor = bottom;
    const tooOld = items.length && Math.min(...items.map((i) => Number(i.ts) || Date.now())) < win.from;
    if (!bottom || tooOld) state.historyCursor = items.length ? state.historyCursor : null;
    state.coveredFromTs = Math.min(state.coveredFromTs || Date.now(), ...items.map((i) => Number(i.ts) || Date.now()));
    return { items, hasMore: !!bottom && !tooOld, mode: 'graphql' };
  }

  const why =
    !cfg.bearer && !cookieReady
      ? '未配置 X 凭据：匿名 syndication/RSS 只能取最新，请用内置浏览器登录、填 API Bearer 或 Cookie 后再回溯'
      : `当前策略 ${mode || cfg.strategy} 不支持向更早翻页（只有 API v2 与 GraphQL 有分页游标）`;
  return { items: [], hasMore: false, unsupported: why };
}

/* ---------------- strategy: hidden browser session ---------------- */
const SCRAPE = `(() => {
  // X removes off-screen articles as the timeline scrolls. Keep each captured post
  // in this document; navigation to the next account creates a fresh window global.
  const posts = window.__yachanXPosts || (window.__yachanXPosts = new Map());
  const readText = (node) => {
    if (!node) return '';
    if (node.nodeType === 3) return node.textContent || '';
    if (node.tagName === 'IMG') return node.closest('[data-testid="tweetText"]') ? node.alt || '' : '';
    if (node.tagName === 'BR') return '\\n';
    if (node.tagName === 'A') {
      const expanded = node.getAttribute('data-expanded-url') || node.getAttribute('title') || '';
      if (/^https?:\\/\\//.test(expanded)) return expanded;
      if (/^https?:\\/\\//.test(node.href || '') && !/^https?:\\/\\/(?:www\\.)?(?:x|twitter)\\.com\\//.test(node.href)) return node.href;
    }
    const text = [...node.childNodes].map(readText).join('');
    return /^(DIV|P|BLOCKQUOTE)$/.test(node.tagName) && text && !text.endsWith('\\n') ? text + '\\n' : text;
  };
  const mediaUrl = (url) => /^https?:\\/\\/pbs\\.twimg\\.com\\/(?:media|card_img|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\\//i.test(url || '');
  document.querySelectorAll('article[data-testid="tweet"]').forEach((art) => {
    const timeEl = art.querySelector('time');
    const link = timeEl ? timeEl.closest('a') : null;
    const textEl = art.querySelector('div[data-testid="tweetText"]');
    const userEl = art.querySelector('div[data-testid="User-Name"]');
    const backgrounds = [...art.querySelectorAll('[style*="background-image"]')].map((node) => {
      const match = node.style.backgroundImage.match(/url\\(["']?([^"')]+)["']?\\)/);
      return match ? match[1] : '';
    });
    const imgs = [...new Set([
      ...[...art.querySelectorAll('img')].map((i) => i.currentSrc || i.src),
      ...[...art.querySelectorAll('video[poster]')].map((v) => v.poster),
      ...backgrounds,
    ].filter(mediaUrl))];
    const count = (selector) => {
      const button = art.querySelector(selector);
      return button ? (button.innerText || '').replace(/[^\\dK.M]/gi, '') : '';
    };
    const banner = art.querySelector('[data-testid="card.wrapper"], [data-testid="cardExpand"]');
    const quoteText = [...art.querySelectorAll('div[data-testid="tweetText"]')].find((node) => node !== textEl);
    const quote = art.querySelector('[data-testid="quotedTweet"]') || (quoteText && quoteText.closest('[role="link"]'));
    const id = link ? ((link.href.match(/status\\/(\\d+)/) || [])[1] || '') : '';
    if (!id) return;
    const parts = [readText(textEl).trim()];
    const preview = banner && !(quote && quote.contains(banner)) ? readText(banner).trim() : '';
    const quoted = readText(quote || quoteText).trim();
    if (preview && !parts[0].includes(preview)) parts.push(preview);
    if (quoted) parts.push('[引用] ' + quoted);
    const text = parts.filter(Boolean).join('\\n\\n');
    const previous = posts.get(id);
    posts.set(id, {
      id,
      url: new URL(link.getAttribute('href'), 'https://x.com').href,
      text: previous && previous.text.length > text.length ? previous.text : text,
      when: timeEl ? timeEl.getAttribute('datetime') : '',
      user: readText(userEl).trim().split('\\n').slice(0, 2).join(' '),
      images: [...new Set([...(previous ? previous.images : []), ...imgs])],
      likes: count('button[data-testid="like"], button[data-testid="unlike"]') || (previous && previous.likes) || '',
      rt: count('button[data-testid="retweet"], button[data-testid="unretweet"]') || (previous && previous.rt) || '',
      replies: count('button[data-testid="reply"]') || (previous && previous.replies) || '',
    });
  });
  const needLogin = /\\/i\\/flow\\/login/.test(location.pathname) ||
    !!document.querySelector('[data-testid="loginButton"], [data-testid="loginSubmit"], [data-testid="LoginForm_Login_Button"]');
  const retry = document.querySelector('[data-testid="retryButton"]');
  return JSON.stringify({
    out: [...posts.values()], needLogin, title: document.title,
    error: !posts.size && retry ? 'X 时间线加载失败：' + (retry.innerText || '请重试') : '',
  });
})()`;

async function byBrowser(ctx, username) {
  if (!ctx.browser || !ctx.browser.available) throw new Error('browser session not available');
  const res = await ctx.browser.read(`https://x.com/${username}`, {
    waitSelector: 'article[data-testid="tweet"], [data-testid="loginButton"], [data-testid="loginSubmit"], [data-testid="LoginForm_Login_Button"], [data-testid="retryButton"]',
    script: SCRAPE,
    captureEachScroll: true,
    scrollViewport: true,
    // deeper window = more viewport-sized passes, but each pass
    // costs ~0.9s so the total stays bounded even for a 30-day window
    scroll: Math.max(3, Math.min(12, 2 * (ctx.days || 7))),
    partition: 'persist:x',
  });
  if (!res || res.error) throw new Error((res && res.error) || 'browser read failed');
  if (res.needLogin && !(res.out || []).length) {
    const e = new Error('X 未登录');
    e.needLogin = true;
    throw e;
  }
  return (res.out || []).map((o) =>
    makeItem({
      source: SOURCE,
      accountId: username,
      accountLabel: ctx.account.label || `@${username}`,
      nativeId: o.id,
      id: `${SOURCE}:${username}:${o.id}`,
      kind: 'post',
      text: o.text,
      url: o.url || `https://x.com/${username}/status/${o.id}`,
      author: o.user || `@${username}`,
      ts: o.when || Date.now(),
      images: o.images || [],
      metrics: { likes: parseNum(o.likes), reposts: parseNum(o.rt), comments: parseNum(o.replies) },
      live: mentionsLive(o.text),
      extra: { via: 'browser' },
    })
  );
}

function parseNum(s) {
  if (!s) return 0;
  const m = String(s).match(/([\d.]+)\s*([KM]?)/i);
  if (!m) return 0;
  return Math.round(Number(m[1]) * (m[2].toUpperCase() === 'K' ? 1e3 : m[2].toUpperCase() === 'M' ? 1e6 : 1));
}

module.exports = {
  _internal: { SCRAPE, cookieHeaders, commonFeatures },
  source: SOURCE,
  label: 'X (Twitter)',
  kind: 'posts',
  icon: '𝕏',
  history: true,
  historyHow: 'API v2 用 start_time/end_time + next_token 分页；登录 Cookie 用 GraphQL cursor 链；匿名策略无法回溯',
  loadOlder,
  async check(ctx) {
    const username = ctx.account.username || ctx.account.key;
    const order = ctx.cfg.strategy && ctx.cfg.strategy !== 'auto' ? [ctx.cfg.strategy] : ORDER.auto;
    const tried = [];
    const staleResults = [];
    let needLogin = false;
    for (const s of order) {
      try {
        const fn = { api: byApi, graphql: byGraphQL, syndication: bySyndication, rss: byRss, browser: byBrowser }[s];
        if (!fn) continue;
        const items = await fn(ctx, username);
        if (items && items.length) {
          // "returned something" is not "returned something usable": an endpoint that hands
          // back only months-old tweets used to short-circuit the chain, so the logged-in
          // browser (which does see new posts) never ran and X reported 0 条 for years.
          const newest = Math.max(...items.map((i) => Number(i.ts) || 0));
          const staleAfter = (Number(ctx.days) || 30) * 864e5;
          const stale = newest > 0 && Date.now() - newest > staleAfter;
          if (!stale) {
            ctx.state.strategy = s;
            return { items, strategy: s, detail: `${items.length} 条推文 · ${s}` };
          }
          staleResults.push({ s, items, newest });
          tried.push(`${s}:stale(${fmtCN(newest)} 为最新，超出 ${Math.round(staleAfter / 864e5)} 天窗口)`);
          continue;
        }
        tried.push(`${s}:empty${s === 'browser' ? '（页面已加载但没抓到推文节点）' : ''}`);
      } catch (e) {
        tried.push(`${s}:${e.message}`);
        if (e.needLogin) needLogin = true;
        // remember rate limits: hammering /timeline adds seconds to the ban
        if (/429/.test(e.message || '') && s === 'syndication') {
          ctx.state.syndicateUntil = Date.now() + 10 * 60000;
        }
      }
    }
    if (staleResults.length) {
      staleResults.sort((x, y) => y.newest - x.newest);
      const best = staleResults[0];
      ctx.state.strategy = best.s;
      return {
        items: best.items,
        strategy: best.s,
        staleOnly: true,
        detail: `${best.items.length} 条推文 · ${best.s} · 最新仅到 ${fmtCN(best.newest)}`,
        hint: '所有策略都只拿到旧推文：这个账号可能确实没发新内容，也可能是内置浏览器没有登录态/被风控。先在「设置 → X 登录」打开内置浏览器，确认能看到该主页时间线后再强制同步。',
      };
    }
    return {
      items: [],
      tried,
      needLogin,
      detail: `无数据 · ${tried.join(' | ').slice(0, 120)}`,
      hint: /无法建立连接|连接超时|DNS|连接被中断|代理/.test(tried.join(' '))
        ? '当前网络直连不到 x.com / api.x.com：请在 设置 → 网络代理 填入 HTTP 代理（例如 http://127.0.0.1:7890），保存后点「测试连通性」。'
        : needLogin
        ? '请在「设置 → X 登录」里登录一次 X 账号（本应用内置浏览器会话），或填入 API Bearer / RSSHub 地址。'
        : /graphql:empty/.test(tried.join(' ')) && ctx.xHasAuth
        ? 'Cookie 已生效但 GraphQL 没返回推文：可能是该账号近期无公开推文、只有回复，或被风控。可在内置浏览器里打开该主页确认能看到时间线，再重试。'
        : /graphql:empty/.test(tried.join(' '))
        ? 'GraphQL 返回空：内置浏览器里对 x.com 的登录没有被采集到。请在本应用内「打开内置浏览器登录 X」后重试，或手动填写 auth_token / ct0。'
        : 'X 匿名抓取常返回 429。建议配置 API Bearer、账号 Cookie 或启用内置浏览器登录。',
    };
  },
};
