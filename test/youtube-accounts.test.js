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

const scheduled = Date.parse('2026-11-29T13:30:00+08:00');
const upcomingPlayer = (videoId) => ({
  videoDetails: { videoId, title: 'A scheduled stream', isUpcoming: true, isLiveContent: true },
  playabilityStatus: { status: 'LIVE_STREAM_OFFLINE', liveStreamability: {
    liveStreamabilityRenderer: { offlineSlate: { liveStreamOfflineSlateRenderer: { scheduledStartTime: String(scheduled / 1000) } } },
  } },
  microformat: { playerMicroformatRenderer: { liveBroadcastDetails: { isLiveNow: false, startTimestamp: new Date(scheduled).toISOString() } } },
});

test('broadcast metadata distinguishes delayed upcoming streams, active streams, archives and premieres', () => {
  const parse = (data) => yt.internal.broadcastInfo(data, 'AAAAAAAAAAA', scheduled + 60000);
  assert.equal(parse(upcomingPlayer('AAAAAAAAAAA')).status, 'upcoming', 'scheduled time passing is not proof of starting');
  assert.equal(parse(upcomingPlayer('AAAAAAAAAAA')).scheduledStartTs, scheduled);
  const active = upcomingPlayer('AAAAAAAAAAA');
  active.videoDetails.isUpcoming = false;
  active.microformat.playerMicroformatRenderer.liveBroadcastDetails.isLiveNow = true;
  assert.equal(parse(active).status, 'live');
  const archive = {
    videoDetails: { videoId: 'AAAAAAAAAAA', isLiveContent: true },
    microformat: { playerMicroformatRenderer: { liveBroadcastDetails: {
      isLiveNow: false, startTimestamp: '2026-11-28T10:00:00Z', endTimestamp: '2026-11-28T11:00:00Z',
    } } },
  };
  assert.equal(parse(archive).status, 'ended');
  assert.equal(parse({ videoDetails: { videoId: 'AAAAAAAAAAA', title: 'LIVE 直播 配信', isLiveContent: false } }).status, 'video');
  assert.equal(parse({ videoDetails: { videoId: 'AAAAAAAAAAA', isUpcoming: true, isLiveContent: false } }).status, 'video', 'a premiere is not a livestream');
  assert.throws(() => parse({}), /no video broadcast metadata/);
  assert.throws(() => parse(upcomingPlayer('BBBBBBBBBBB')), /different video/);
});

test('multiple RSS previews stay offline, reuse ordinary metadata and transition to live once', async () => {
  const base = recorder();
  let active = false;
  const calls = {};
  const state = {};
  const ctx = {
    account: { ...YA }, cfg: { includePosts: false }, state, log() {},
    http: async (url, opts) => {
      if (url.includes('feeds/videos.xml')) return { ok: true, text:
        RSS('AAAAAAAAAAA', 'First preview') + RSS('BBBBBBBBBBB', 'Second preview') + RSS('CCCCCCCCCCC', 'LIVE archive') };
      if (url.includes('/youtubei/v1/player')) {
        const id = JSON.parse(opts.body).videoId;
        calls[id] = (calls[id] || 0) + 1;
        const data = id === 'CCCCCCCCCCC'
          ? { videoDetails: { videoId: id, isLiveContent: false } } : upcomingPlayer(id);
        if (active && id === 'AAAAAAAAAAA') {
          data.videoDetails.isUpcoming = false;
          data.microformat.playerMicroformatRenderer.liveBroadcastDetails.isLiveNow = true;
        }
        return { ok: true, json: data };
      }
      return base.http(url, opts);
    },
  };
  const first = await yt.check(ctx);
  assert.equal(first.live, false);
  assert.equal(state.snapshot.live, false);
  assert.deepEqual(first.items.map((item) => item.kind), ['live_upcoming', 'live_upcoming', 'video']);
  assert.ok(first.items.every((item) => !item.live));
  assert.equal(first.items[0].extra.scheduledStartTs, scheduled);
  assert.equal(first.items[0].ts, Date.parse('2026-11-27T10:00:00Z'), 'publication and scheduled time stay separate');
  active = true;
  const second = await yt.check(ctx);
  assert.equal(second.live, true);
  assert.equal(second.items.filter((item) => item.nativeId === 'AAAAAAAAAAA').length, 1);
  assert.equal(second.items.find((item) => item.nativeId === 'AAAAAAAAAAA').kind, 'live_start');
  assert.equal(second.items.find((item) => item.nativeId === 'BBBBBBBBBBB').kind, 'live_upcoming');
  assert.deepEqual(calls, { AAAAAAAAAAA: 2, BBBBBBBBBBB: 2, CCCCCCCCCCC: 1 });
});

test('verified upcoming player metadata overrides an unrelated manifest on the live page', async () => {
  const base = recorder();
  const result = await yt.check({
    account: { ...YA }, cfg: { includePosts: false }, state: {}, log() {},
    http: async (url, opts) => {
      if (url.includes('live_stream?')) return { ok: true, text: 'unrelated/index.m3u8' };
      if (url.endsWith('/live')) return { ok: true, text: '"videoId":"AAAAAAAAAAA"' };
      if (url.includes('/youtubei/v1/player')) return { ok: true, json: upcomingPlayer('AAAAAAAAAAA') };
      return base.http(url, opts);
    },
  });
  assert.equal(result.live, false);
  assert.deepEqual(result.items.map((item) => item.kind), ['live_upcoming']);
});

test('a recommended live video from another channel is not attributed to the monitored channel', async () => {
  const base = recorder();
  const state = {};
  const ctx = {
    account: { ...YA }, cfg: { includePosts: false }, state, log() {},
    http: async (url, opts) => {
      if (url.includes('live_stream?')) return { ok: true, text: 'unrelated/index.m3u8' };
      if (url.endsWith('/live')) return { ok: true, text: '"videoId":"BBBBBBBBBBB"' };
      if (url.includes('/youtubei/v1/player')) {
        const id = JSON.parse(opts.body).videoId;
        return { ok: true, json: { videoDetails: {
          videoId: id, channelId: id === 'BBBBBBBBBBB' ? OTHER.key : YA.key,
          title: id === 'BBBBBBBBBBB' ? 'Unrelated chess stream' : 'Previous stream',
          isLive: id === 'BBBBBBBBBBB',
        } } };
      }
      return base.http(url, opts);
    },
  };
  const result = await yt.check(ctx);
  assert.equal(result.live, false);
  assert.equal(result.ok, false);
  assert.match(result.hint, /无法核实/);
  assert.ok(!result.items.some((item) => item.kind === 'live_start'));
  assert.equal(state.snapshot.probes.find((p) => p.name === 'innertube').error, 'Live page video belongs to a different channel.');

  state.live = true;
  state.liveVideoId = 'CCCCCCCCCCC';
  state.lastLiveTitle = 'Previously observed live';
  const uncertain = await yt.check(ctx);
  assert.equal(uncertain.live, true, 'an unverifiable page must not invent an end event');
  assert.ok(!uncertain.items.some((item) => item.kind === 'live_end'));

  state.liveVideoId = 'BBBBBBBBBBB';
  const corrected = await yt.check(ctx);
  assert.equal(corrected.live, false, 'a persisted state proven to belong to another channel is cleared');
  assert.equal(state.liveVideoId, null);
  assert.ok(!corrected.items.some((item) => item.kind === 'live_end'), 'do not emit an end for a false start');
});

test('live page candidates need verifiable ownership and never borrow a different video thumbnail', async () => {
  const base = recorder();
  let owner = '';
  const ctx = {
    account: { ...YA }, cfg: { includePosts: false }, state: {}, log() {},
    http: async (url, opts) => {
      if (url.endsWith('/live')) return { ok: true, text: '"videoId":"BBBBBBBBBBB"' };
      if (url.includes('/youtubei/v1/player')) {
        const id = JSON.parse(opts.body).videoId;
        return { ok: true, json: { videoDetails: {
          videoId: id, channelId: id === 'BBBBBBBBBBB' ? owner : YA.key,
          title: id === 'BBBBBBBBBBB' ? 'Current stream' : 'Previous stream',
          isLive: id === 'BBBBBBBBBBB',
        } } };
      }
      return base.http(url, opts);
    },
  };
  const unknown = await yt.check(ctx);
  assert.equal(unknown.live, false);
  assert.match(unknown.hint, /无法核实/);
  owner = YA.key;
  const verified = await yt.check(ctx);
  const live = verified.items.find((item) => item.kind === 'live_start');
  assert.equal(verified.live, true);
  assert.equal(live.nativeId, 'BBBBBBBBBBB');
  assert.equal(live.text, 'Current stream');
  assert.deepEqual(live.images, [], 'an unrelated RSS thumbnail must not be used');
});

test('a manifest without a verified video does not produce a live notification', async () => {
  const base = recorder();
  const result = await yt.check({
    account: { ...YA }, cfg: { includePosts: false }, state: {}, log() {},
    http: async (url, opts) => url.includes('live_stream?')
      ? { ok: true, text: 'unrelated/index.m3u8' }
      : base.http(url, opts),
  });
  assert.equal(result.live, false);
  assert.equal(result.ok, false);
  assert.ok(!result.items.some((item) => item.kind === 'live_start'));
});

test('initial RSS classification uses at most three concurrent player requests', async () => {
  const base = recorder();
  let active = 0;
  let peak = 0;
  let calls = 0;
  const entries = ['AAAAAAAAAAA', 'BBBBBBBBBBB', 'CCCCCCCCCCC', 'DDDDDDDDDDD', 'EEEEEEEEEEE', 'FFFFFFFFFFF']
    .map((id) => RSS(id, id).match(/<entry>[\s\S]*?<\/entry>/)[0]).join('');
  const result = await yt.check({
    account: { ...YA }, cfg: { includePosts: false }, state: {}, log() {},
    http: async (url, opts) => {
      if (url.includes('feeds/videos.xml')) return { ok: true, text: `<feed>${entries}</feed>` };
      if (url.includes('/youtubei/v1/player')) {
        calls++;
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
        return { ok: true, json: { videoDetails: { videoId: JSON.parse(opts.body).videoId, isLiveContent: false } } };
      }
      return base.http(url, opts);
    },
  });
  assert.equal(calls, 6, 'every RSS entry receives metadata');
  assert.equal(result.items.length, 6);
  assert.equal(peak, 3, 'classification must be concurrent but bounded');
});

test('metadata failures retain known previews, report limitations and back off before retry', async () => {
  const base = recorder();
  const logs = [];
  let fail = false;
  let calls = 0;
  const ctx = {
    account: { ...YA }, cfg: { includePosts: false }, state: {}, log: (line) => logs.push(line),
    http: async (url, opts) => {
      if (url.includes('/youtubei/v1/player')) {
        calls++;
        return fail ? { ok: false, status: 429 } : { ok: true, json: upcomingPlayer('AAAAAAAAAAA') };
      }
      return base.http(url, opts);
    },
  };
  await yt.check(ctx);
  fail = true;
  const failed = await yt.check(ctx);
  assert.equal(failed.items[0].kind, 'live_upcoming');
  assert.equal(failed.live, false);
  assert.match(failed.hint, /未能核实/);
  assert.ok(logs.some((line) => line.includes('Player HTTP 429')));
  await yt.check(ctx);
  assert.equal(calls, 2, 'failed metadata requests are not retried on every poll');
  ctx.state.videoBroadcasts.AAAAAAAAAAA.checkedAt -= 300001;
  fail = false;
  const recovered = await yt.check(ctx);
  assert.equal(calls, 3);
  assert.equal(recovered.hint, '');
});

test('history loading preserves confirmed previews and checks explicit upcoming browse entries', async () => {
  const now = Date.now();
  const ctx = {
    account: { ...YA }, cfg: {}, state: {},
    win: { from: now - 864e5, to: now, days: 1 }, log() {},
    http: async (url) => url.includes('/youtubei/v1/player')
      ? { ok: true, json: upcomingPlayer('AAAAAAAAAAA') }
      : { ok: true, json: { contents: { videoRenderer: {
        videoId: 'AAAAAAAAAAA', title: { simpleText: 'Upcoming stream' },
        upcomingEventData: { startTime: String(scheduled / 1000) },
      } } } },
  };
  const result = await yt.loadOlder(ctx);
  assert.equal(result.items[0].kind, 'live_upcoming');
  assert.equal(result.items[0].extra.scheduledStartTs, scheduled);
  assert.equal(result.items[0].live, false);
});

test('upcoming notification labels and captions do not claim a stream has started', () => {
  const rules = require('../src/core/notifyRules');
  const { alertCaption } = require('../src/core/telegram');
  const item = { source: 'youtube', accountId: YA.key, kind: 'live_upcoming', title: 'Scheduled stream', extra: { scheduledStartTs: scheduled } };
  assert.match(rules.titleFor(item), /直播预告/);
  const caption = alertCaption({ ...item, name: 'Owner', startTs: Date.now() - 60000 });
  assert.match(caption, /直播预告/);
  assert.match(caption, /预定开播/);
  assert.ok(!/已播|正在直播|🔴/.test(caption));
  const settings = { general: { notifications: true, keywordAlerts: [] } };
  assert.equal(rules.decide(item, settings).urgent, false);
  assert.equal(rules.decide(item, { general: { ...settings.general, notifyOnLive: false } }).send, false);
});
