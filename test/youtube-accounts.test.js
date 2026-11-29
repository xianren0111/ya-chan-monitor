'use strict';
/**
 * Regression: with several monitored people, each YouTube account must poll its OWN
 * channel. The adapter used to read the source-level cfg.handle for everyone, so every
 * account fetched the first channel and the others looked permanently "empty".
 */
const test = require('node:test');
const assert = require('node:assert');
const yt = require('../src/adapters/youtube');

const YA = { key: 'UC5k7bnDqybM_etGKfVMXWvQ', handle: '@Ya-chan', label: 'やーちゃん (@Ya-chan)' };
const OTHER = { key: 'UCvII3ZLa6g6wH4Y75iTOVeQ', handle: '@OtherChannel', label: '别人 (@OtherChannel)' };

const RSS = (vid, title, description = '') =>
  `<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/"><entry><title>${title}</title><yt:videoId>${vid}</yt:videoId><published>2026-11-27T10:00:00+00:00</published><yt:channelId>${'CH' + vid}</yt:channelId><link href="https://www.youtube.com/watch?v=${vid}"/><author><name>x</name></author><media:group><media:title>${title}</media:title><media:description>${description}</media:description><media:thumbnail url="https://i.ytimg.com/vi/${vid}/hq720.jpg"/><media:statistics views="10"/></media:group></entry></feed>`;

function recorder() {
  const urls = [];
  const http = async (url, opts) => {
    const u = String(url);
    urls.push(u);
    if (u.includes('feeds/videos.xml')) {
      const cid = (u.match(/channel_id=([\w-]+)/) || [])[1] || '';
      const body = cid === YA.key ? RSS('AAAAAAAAAAA', 'やーちゃん的视频') : EMPTY;
      return { ok: true, status: 200, text: body, json: null, headers: {} };
    }
    if (u.includes('/youtubei/v1/browse')) return { ok: true, status: 200, text: '', json: { contents: [] }, headers: {} };
    // emulate handle -> channel id resolution (the adapter scrapes the channel page)
    if (/youtube\.com\/@[\w.-]+$/.test(u)) {
      const cid = u.endsWith('/@Ya-chan') ? YA.key : OTHER.key;
      return { ok: true, status: 200, text: `{"externalId":"${cid}"}`, json: null, headers: {} };
    }
    return { ok: true, status: 200, text: '', json: {}, headers: {} };
  };
  return { http, urls };
}
const EMPTY = '<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015"><channel></channel></feed>';

test('acctTarget prefers the account over the source-level handle', () => {
  const a = yt.internal.acctTarget({ account: { key: YA.key, handle: YA.handle }, cfg: { handle: '@Wrong', channelId: 'UCwrongwrongwrongwrongw' }, state: {} });
  assert.equal(a.channelId, YA.key, 'the account channel wins');
  assert.equal(a.handle, YA.handle && YA.handle.startsWith('@') ? YA.handle : a.handle);
  const b = yt.internal.acctTarget({ account: { key: '@JustHandle', handle: '@JustHandle' }, cfg: { handle: '@Fallback' }, state: {} });
  assert.equal(b.handle, '@JustHandle');
  // legacy single-field configuration still works when no talent rows exist
  const c = yt.internal.acctTarget({ account: { key: 'youtube' }, cfg: { handle: '@Fallback' }, state: {} });
  assert.equal(c.handle, '@Fallback');
});

test('two accounts poll two different channel feeds', async () => {
  const { http, urls } = recorder();
  const stA = {};
  const stB = {};
  const rA = await yt.check({ source: 'youtube', http, state: stA, account: { ...YA, talent: 'a' }, cfg: { includePosts: false }, log() {} });
  const rB = await yt.check({ source: 'youtube', http, state: stB, account: { ...OTHER, talent: 'b' }, cfg: { includePosts: false }, log() {} });
  const fetched = urls.filter((u) => u.includes('feeds/videos.xml')).map((u) => (u.match(/channel_id=([\w-]+)/) || [])[1]);
  assert.deepEqual(fetched, [YA.key, OTHER.key], 'each account must request its own channel');
  assert.equal(rA.items.some((i) => /やーちゃん的视频/.test(i.title)), true, 'first channel content lands');
  assert.equal(rB.items.length, 0, 'second channel is genuinely empty here, not borrowing the first one');
  assert.match(rB.detail, /没有公开视频|订阅源失败/);
  assert.equal(rB.ok, true, 'an empty channel is not reported as a fetch failure');
});

test('RSS videos omit descriptions while retaining title, thumbnail, link and metrics', async () => {
  const { http } = recorder();
  const r = await yt.check({
    source: 'youtube', state: {}, account: YA, cfg: { includePosts: false }, log() {},
    http: (url, opts) => String(url).includes('feeds/videos.xml')
      ? Promise.resolve({ ok: true, status: 200, text: RSS('AAAAAAAAAAA', 'Stream archive', 'Long channel biography and links') })
      : http(url, opts),
  });
  const video = r.items.find((item) => item.kind === 'video');
  assert.equal(video.text, '');
  assert.equal(video.title, 'Stream archive');
  assert.equal(video.url, 'https://www.youtube.com/watch?v=AAAAAAAAAAA');
  assert.deepEqual(video.images, ['https://i.ytimg.com/vi/AAAAAAAAAAA/hq720.jpg']);
  assert.equal(video.metrics.views, 10);
});

test('per-account labels never fall back to one hardcoded person', async () => {
  const { http } = recorder();
  const r = await yt.check({ source: 'youtube', http, state: {}, account: { ...YA, talent: 'a' }, cfg: { includePosts: false }, log() {} });
  assert.ok(r.items.length, 'rows returned');
  for (const it of r.items) assert.equal(it.accountLabel, YA.label, `label came from the account, got ${it.accountLabel}`);
});

test('the resolved channel id is cached per account', async () => {
  const { http } = recorder();
  const state = {};
  await yt.check({ source: 'youtube', http, state, account: { key: '@Ya-chan', handle: '@Ya-chan', label: 'Y' }, cfg: { includePosts: false }, log() {} });
  assert.equal(state.channelHandle, '@Ya-chan', 'handle remembered alongside the id');
});

test('two people sharing one channel produce a single poll entry, not two', () => {
  const { normalize } = require('../src/core/config');
  const UC = 'UCzzzzzzzzzzzzzzzzzzzzzz';
  const cfg = normalize({
    talents: [
      { key: 'jia', name: '甲', enabled: true, youtubeHandle: '@SharedChan', youtubeChannelId: UC },
      { key: 'yi', name: '乙', enabled: true, youtubeHandle: '@SharedChan', youtubeChannelId: UC },
    ],
  });
  const hits = cfg.youtube.accounts.filter((a) => a.key === UC);
  assert.equal(hits.length, 1, `duplicate channel would double-poll one feed: ${cfg.youtube.accounts.length} accounts`);
  assert.ok(hits[0].label.includes('甲') && hits[0].label.includes('乙'), `both names kept: ${hits[0].label}`);
});

test('a person without a YouTube field contributes no channel', () => {
  const { normalize } = require('../src/core/config');
  const cfg = normalize({
    talents: [
      { key: 'solo', name: '无频道的人', enabled: true, biliUid: '123456', youtubeHandle: '', youtubeChannelId: '' },
      { key: 'hasone', name: '有频道的人', enabled: true, youtubeHandle: '@Real', youtubeChannelId: 'UCrealrealrealrealrealrea1' },
    ],
  });
  assert.ok(!cfg.youtube.accounts.some((a) => a.talent === 'solo'), 'no phantom channel account');
  assert.ok(cfg.youtube.accounts.some((a) => a.talent === 'hasone'));
  // the person still gets their Bilibili dynamic monitored
  assert.ok(cfg.bilibiliDynamic.accounts.some((a) => a.talent === 'solo'));
});
