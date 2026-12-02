'use strict';
const test = require('node:test');
const assert = require('node:assert');
const yt = require('../src/adapters/youtube');

const DAY = 864e5;

/** minimal innertube shape, as seen live on the Posts tab */
function page(posts, token) {
  const contents = posts.map((p) => ({
    richItemRenderer: {
      content: {
        postRenderer: {
          postId: p.id,
          authorEndpoint: p.authorId ? { browseEndpoint: { browseId: p.authorId } } : undefined,
          authorThumbnail: p.avatar ? { thumbnails: [{ url: p.avatar }] } : undefined,
          contentText: p.runs ? { runs: p.runs.map((t) => ({ text: t })) } : { simpleText: p.text || 'hi' },
          publishedTimeText: { runs: [{ text: p.rel, navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: `/post/${p.id}` } } }] },
          voteCount: p.votes ? { content: String(p.votes) } : undefined,
          backstageAttachment: p.poll
            ? { pollRenderer: { choices: p.poll.map((t) => ({ pollOptionRenderer: { text: { simpleText: t } } })) } }
            : p.img
            ? { backstageImageRenderer: { image: { thumbnails: [{ url: p.img, width: 400, height: 400 }] } } }
            : {},
        },
      },
    },
  }));
  if (token) contents.push({ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } } });
  return { contents };
}

test('walkPosts extracts id, text, relative time, images, polls, votes', () => {
  const data = page([
    { id: 'AAA', runs: ['第一行\n', '第二行'], rel: '3 天前', votes: '1.2万', img: 'https://yt3.ggpht.com/x=s400' },
    { id: 'BBB', text: '投票：晚上还是中午', rel: '6 か月前（編集済み）', poll: ['晚上', '中午'] },
  ]);
  const posts = yt.internal.walkPosts(data);
  assert.equal(posts.length, 2);
  const [a, b] = posts;
  assert.equal(a.id, 'AAA');
  assert.match(a.text, /第一行[\s\S]*第二行/);
  assert.equal(a.rel, '3 天前');
  assert.equal(a.votes, 12000);
  assert.deepEqual(a.images, ['https://yt3.ggpht.com/x=s400']);
  assert.equal(b.isPoll, true);
  assert.deepEqual(b.choices, ['晚上', '中午']);
  assert.equal(b.edited, true, '「（編集済み）」 must be reported as edited');
});

test('videos and posts use a verified channel avatar from existing community data', async () => {
  const channelId = 'UC5k7bnDqybM_etGKfVMXWvQ';
  const otherId = 'UCvII3ZLa6g6wH4Y75iTOVeQ';
  const avatar = 'https://yt3.ggpht.com/avatar';
  const wrongAvatar = 'https://yt3.ggpht.com/other';
  const rss = `<feed><entry><yt:videoId>AAAAAAAAAAA</yt:videoId><title>Video</title><published>2026-11-27T10:00:00Z</published></entry></feed>`;
  let posts = [
    { id: 'OTHER', text: 'Other', rel: '1 天前', authorId: otherId, avatar: wrongAvatar },
    { id: 'OWN', text: 'Own', rel: '1 天前', authorId: channelId, avatar },
  ];
  const state = {};
  const ctx = {
    account: { key: channelId }, cfg: { includePosts: true }, state, log() {},
    http: async (url) => {
      if (url.includes('feeds/videos.xml')) return { ok: true, text: rss };
      if (url.includes('/youtubei/v1/browse')) return { ok: true, json: page(posts) };
      return { ok: true, text: '', json: {} };
    },
  };
  let result = await yt.check(ctx);
  assert.equal(result.items.find((item) => item.kind === 'video').avatar, avatar);
  assert.equal(result.items.find((item) => item.nativeId === 'post:OWN').avatar, avatar);
  assert.equal(result.items.find((item) => item.nativeId === 'post:OTHER').avatar, '');
  assert.deepEqual(state.channelAvatar, { channelId, url: avatar });
  posts = [];
  result = await yt.check(ctx);
  assert.equal(result.items.find((item) => item.kind === 'video').avatar, avatar, 'known avatar survives an empty posts page');
  state.channelAvatar = { channelId: otherId, url: wrongAvatar };
  result = await yt.check(ctx);
  assert.equal(result.items.find((item) => item.kind === 'video').avatar, '', 'a different channel cache is never reused');
});

test('fetchPosts stops as soon as a page reaches past the window floor', async () => {
  const calls = [];
  const http = async (url, opt) => {
    const body = JSON.parse(opt.body);
    calls.push(body);
    if (body.continuation) return { ok: true, json: page([{ id: 'P2', text: 'b', rel: '2 年前' }]) };
    return { ok: true, json: page([{ id: 'P1', text: 'a', rel: '1 天前' }], 'TOK1') };
  };
  const state = {};
  const r = await yt.internal.fetchPosts({ http, state, log() {} }, 'UCxxxx', Date.now() - 7 * DAY);
  assert.equal(r.posts.length, 2, 'both pages collected');
  assert.equal(r.stoppedAtFloor, true, 'a 2-year-old post proves the window is covered');
  assert.equal(calls.length, 2, 'stopped paging after reaching past the floor');
  assert.equal(state.postsToken, null, 'no resume token needed when the floor was reached');
});

test('fetchPosts keeps a resume token when the window is still open', async () => {
  let n = 0;
  const http = async (url, opt) => {
    n++;
    void JSON.parse(opt.body);
    return { ok: true, json: page([{ id: 'N' + n, text: 'recent', rel: '1 天前' }], 'TOK' + n) };
  };
  const state = {};
  const r = await yt.internal.fetchPosts({ http, state, log() {} }, 'UCxxxx', Date.now() - 7 * DAY);
  assert.equal(r.hasMore, true);
  assert.ok(/^TOK/.test(state.postsToken || ''), 'next run resumes from the last token');
  assert.ok(n <= 4, `paging must be capped, made ${n} requests`);
});

test('check() returns videos and posts together, and 帖子 rows are flagged approximate', async () => {
  const RSS = `<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/"><entry><title>新视频</title><yt:videoId>M2sBNNSkl80</yt:videoId><published>2026-11-27T10:00:00+00:00</published><link href="https://www.youtube.com/watch?v=M2sBNNSkl80"/><media:group><media:title>新视频</media:title><media:thumbnail url="https://i.ytimg.com/vi/M2sBNNSkl80/hq720.jpg"/><media:statistics views="1234"/></media:group></entry></feed>`;
  const http = async (url, opt) => {
    if (String(url).includes('feeds/videos.xml')) return { ok: true, status: 200, text: RSS, json: null };
    if (String(url).includes('/youtubei/v1/browse')) {
      const body = JSON.parse(opt.body);
      if (body.params === yt.internal.POSTS_PARAMS) return { ok: true, json: page([{ id: 'POST1', text: '社区帖子内容', rel: '2 天前', img: 'https://i.ytimg.com/a.jpg' }]) };
      return { ok: true, json: { contents: [] } };
    }
    return { ok: true, status: 200, text: '', json: {} };
  };
  const state = { channelId: 'UC5k7bnDqybM_etGKfVMXWvQ' };
  const r = await yt.check({ cfg: { handle: '@Ya-chan', includePosts: true, postsWindowDays: 7 }, account: { key: '@Ya-chan', label: 'やーちゃん' }, http, state, log() {} });
  const vids = r.items.filter((i) => i.kind === 'video');
  const posts = r.items.filter((i) => i.kind === 'post');
  assert.equal(vids.length, 1, 'videos still come through');
  assert.equal(posts.length, 1, '社区帖子 must be extracted too');
  assert.equal(posts[0].url, 'https://www.youtube.com/post/POST1');
  assert.match(posts[0].nativeId, /^post:/, 'post ids must not collide with video ids');
  assert.equal(posts[0].extra.tsApprox, true, 'relative-only time is marked approximate');
  assert.ok(Math.abs(posts[0].ts - (Date.now() - 2 * DAY)) < 3600e3, '2 天前 → two days back');
  assert.equal(r.posts, 1);
});

test('includePosts:false keeps the old videos-only behaviour', async () => {
  const RSS = `<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/"><entry><title>新视频</title><yt:videoId>M2sBNNSkl80</yt:videoId><published>2026-11-27T10:00:00+00:00</published><link href="https://www.youtube.com/watch?v=M2sBNNSkl80"/><media:group><media:title>新视频</media:title><media:thumbnail url="https://i.ytimg.com/vi/M2sBNNSkl80/hq720.jpg"/><media:statistics views="1234"/></media:group></entry></feed>`;
  let browsePosts = 0;
  const http = async (url, opt) => {
    if (String(url).includes('feeds/videos.xml')) return { ok: true, status: 200, text: RSS, json: null };
    if (String(url).includes('/browse')) {
      if (JSON.parse(opt.body).params === yt.internal.POSTS_PARAMS) browsePosts++;
      return { ok: true, json: { contents: [] } };
    }
    return { ok: true, status: 200, text: '', json: {} };
  };
  const r = await yt.check({ cfg: { handle: '@x', includePosts: false }, account: { key: '@x' }, http, state: { channelId: 'UCaAAAAAAAAAAAAAAAAAAAAA' }, log() {} });
  assert.equal(browsePosts, 0, 'must not request the Posts tab when disabled');
  assert.equal(r.items.filter((i) => i.kind === 'post').length, 0);
});

const vpage = (vids, token) => {
  const contents = vids.map((v) => ({
    videoRenderer: {
      videoId: v.id,
      title: { runs: [{ text: v.title }] },
      publishedTimeText: { simpleText: v.rel },
      lengthText: { simpleText: '10:00' },
      viewCountText: { simpleText: '1万回視聴' },
      thumbnail: { thumbnails: [{ url: `https://i.ytimg.com/vi/${v.id}/hq.jpg` }] },
    },
  }));
  if (token) contents.push({ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } } });
  return { contents };
};

test('载入更早 (loadOlder) surfaces community posts as well as videos', async () => {
  const DAY = 864e5;
  const http = async (url, opt) => {
    const b = JSON.parse(opt.body);
    if (b.params === yt.internal.POSTS_PARAMS) return { ok: true, json: page([{ id: 'OLDPOST', text: '三年前的帖子', rel: '3 年前', img: 'https://i.ytimg.com/o.jpg' }]) };
    if (b.continuation) return { ok: true, json: vpage([]) };
    return { ok: true, json: vpage([{ id: 'AAAAAAAAAAA', title: '旧视频', rel: '2 年前' }], 'VT') };
  };
  const state = { channelId: 'UCaAAAAAAAAAAAAAAAAAAAAA' };
  const r = await yt.loadOlder({
    cfg: { handle: '@x', includePosts: true },
    account: { key: '@x', label: 'X' },
    http,
    state,
    log() {},
    win: { from: Date.now() - 7 * DAY, to: Date.now(), days: 7 },
  });
  const posts = r.items.filter((i) => i.kind === 'post');
  assert.equal(posts.length, 1, 'backfill must reach 帖子 too, not only videos');
  assert.equal(posts[0].nativeId, 'post:OLDPOST');
  assert.equal(posts[0].extra.tsApprox, true);
  assert.ok(r.hasMore, 'a video continuation means more history exists');
  assert.ok(r.mode.includes('innertube'));
});
