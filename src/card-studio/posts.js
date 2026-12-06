'use strict';

const { _internal: { fromApi } } = require('../adapters/bilibiliDynamic');
const { _internal: { SCRAPE } } = require('../adapters/twitter');
const { normTs } = require('../core/timefmt');

function postTarget(value) {
  const url = new URL(String(value || '').trim());
  if (url.protocol !== 'https:' || url.username || url.password || url.port) {
    throw new Error('Use a public HTTPS post link.');
  }
  const host = url.hostname.toLowerCase();
  let match;
  if ((host === 't.bilibili.com' && (match = url.pathname.match(/^\/(\d+)\/?$/))) ||
      (host === 'www.bilibili.com' && (match = url.pathname.match(/^\/opus\/(\d+)\/?$/)))) {
    return { type: 'dynamic', id: match[1], url: `https://t.bilibili.com/${match[1]}`, partition: 'persist:card-bilibili' };
  }
  if (host === 'www.bilibili.com' && (match = url.pathname.match(/^\/video\/(BV[a-zA-Z0-9]+|av\d+)\/?$/))) {
    return { type: 'biliVideo', id: match[1], url: `https://www.bilibili.com/video/${match[1]}`, partition: 'persist:card-bilibili' };
  }
  if (['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'].includes(host) &&
      (match = url.pathname.match(/^\/([a-zA-Z0-9_]+)\/status\/(\d+)\/?$/))) {
    return { type: 'tweet', id: match[2], handle: match[1], url: `https://x.com/${match[1]}/status/${match[2]}`, partition: 'persist:card-x' };
  }
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(host)) {
    const id = host === 'youtu.be' ? url.pathname.slice(1) :
      url.pathname === '/watch' ? url.searchParams.get('v') :
        (url.pathname.match(/^\/(?:shorts|live)\/([^/]+)\/?$/) || [])[1];
    if (/^[\w-]{11}$/.test(id || '')) {
      return { type: 'youtube', id, url: `https://www.youtube.com/watch?v=${id}`, partition: 'persist:card-youtube' };
    }
  }
  throw new Error('Supported links: Bilibili dynamic/opus posts and videos, X posts, and YouTube videos. Expand shortened links first.');
}

async function apiData(request, url, target) {
  const response = await request(url, { partition: target.partition, referer: target.url });
  const body = JSON.parse(response.text);
  if (body.code !== 0 || !body.data) throw new Error(`Bilibili: ${body.message || `API code ${body.code}`}. Try signing in and fetching again.`);
  return body.data;
}

async function fetchPost(value, { request, browser }) {
  const target = postTarget(value);
  let fields;
  if (target.type === 'dynamic') {
    const data = await apiData(request, `https://api.bilibili.com/x/polymer/web-dynamic/v1/detail?id=${target.id}&features=itemOpusStyle`, target);
    if (!data.item || data.item.id_str !== target.id) throw new Error('Bilibili did not return the requested dynamic post.');
    const item = fromApi(data.item, { key: String(data.item.modules?.module_author?.mid || '') });
    const major = data.item.modules?.module_dynamic?.major || {};
    if (!item.text.trim() && !item.images.length && !major.opus?.title && !major.archive?.title && !major.live?.title) {
      throw new Error('Bilibili returned an empty post payload. Try signing in and fetching again.');
    }
    fields = { ...item, url: target.url, name: item.author || item.accountLabel };
  } else if (target.type === 'biliVideo') {
    const query = target.id.startsWith('BV') ? `bvid=${target.id}` : `aid=${target.id.slice(2)}`;
    const data = await apiData(request, `https://api.bilibili.com/x/web-interface/view?${query}`, target);
    if (!data.title || !data.owner?.name ||
        (target.id.startsWith('BV') ? data.bvid !== target.id : String(data.aid) !== target.id.slice(2))) {
      throw new Error('Bilibili did not return the requested video.');
    }
    fields = { source: 'bilibiliDynamic', kind: 'video', name: data.owner.name, title: data.title, text: data.desc || '',
      avatar: data.owner.face, images: [data.pic].filter(Boolean), ts: normTs(data.pubdate), url: target.url };
  } else if (target.type === 'tweet') {
    const script = `(async () => {
      const result = JSON.parse(${SCRAPE});
      for (const row of result.out) {
        const article = [...document.querySelectorAll('article[data-testid="tweet"]')]
          .find(el => [...el.querySelectorAll('time')].some(time => {
            const href = time.closest('a')?.href || '';
            return (href.match(/status\\/(\\d+)/) || [])[1] === row.id;
          }));
        row.avatar = article?.querySelector('[data-testid^="UserAvatar"] img')?.src || '';
      }
      return result;
    })()`;
    const result = await browser.read(target.url, {
      partition: target.partition, preventPlayback: true,
      waitExpression: `!!document.querySelector('article[data-testid="tweet"] a[href*="/status/${target.id}"] time, [data-testid="loginButton"], [data-testid="loginSubmit"], [data-testid="retryButton"]')`,
      script,
    });
    if (result.error) throw new Error(result.error);
    const row = (result.out || []).find(item => item.id === target.id);
    if (!row) throw new Error('The requested X post is unavailable. Sign in to X, or check whether the post was deleted/private.');
    fields = { source: 'twitter', kind: 'post', name: row.user || `@${target.handle}`, handle: target.handle,
      text: row.text, avatar: row.avatar, images: row.images || [], ts: normTs(Date.parse(row.when)), url: target.url };
  } else {
    const result = await browser.read(target.url, {
      partition: target.partition, preventPlayback: true,
      waitExpression: '!!(window.ytInitialPlayerResponse?.videoDetails || window.ytInitialPlayerResponse?.playabilityStatus?.reason)',
      script: `(() => {
        const player = window.ytInitialPlayerResponse || {};
        return { details: player.videoDetails, microformat: player.microformat?.playerMicroformatRenderer,
          error: player.playabilityStatus?.reason || '' };
      })()`,
    });
    if (result.error && !result.details) throw new Error(result.error);
    const data = result.details;
    if (!data || data.videoId !== target.id || !data.title || !data.author) {
      throw new Error('YouTube did not return the requested video. It may require login or be unavailable.');
    }
    const micro = result.microformat || {};
    fields = { source: 'youtube', kind: 'video', name: data.author, title: data.title, text: data.shortDescription || '',
      images: [data.thumbnail?.thumbnails?.slice(-1)[0]?.url].filter(Boolean),
      ts: normTs(Date.parse(micro.publishDate || micro.uploadDate)), url: target.url,
      extra: { tsApprox: !!(micro.publishDate || micro.uploadDate) } };
  }
  if (!String(fields.text || fields.title || '').trim() && !(fields.images || []).length) {
    throw new Error('The post has no readable content or images.');
  }
  fields.extra = { ...fields.extra, timeUnknown: !fields.ts || fields.extra?.timeUnknown };
  const warnings = [];
  const load = async (url, label) => {
    if (!url) return '';
    try {
      const normalized = new URL(url.startsWith('//') ? `https:${url}` : url);
      if (normalized.protocol !== 'https:') throw new Error('Image must use HTTPS.');
      const image = await request(normalized.href, { partition: target.partition, referer: target.url, image: true });
      return `data:${image.type};base64,${Buffer.from(image.buffer).toString('base64')}`;
    } catch (error) {
      warnings.push(`${label}: ${error.message}`);
      return '';
    }
  };
  const [coverDataUrl, avatarDataUrl, emojiData] = await Promise.all([
    load(fields.images?.[0], 'Cover'),
    load(fields.avatar, 'Avatar'),
    Promise.all((fields.extra.emojis || []).map(async emoji => ({ text: emoji.text, dataUrl: await load(emoji.url, `Emoji ${emoji.text}`) }))),
  ]);
  return { fields: { ...fields, coverDataUrl, avatarDataUrl, emojiData: emojiData.filter(emoji => emoji.dataUrl) }, warnings };
}

module.exports = { postTarget, fetchPost };
