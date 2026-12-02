'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const twitch = require('../src/adapters/twitch');
const { normalize } = require('../src/core/config');
const { addFromText } = require('../src/core/talent');
const { Manager } = require('../src/core/manager');
const { WebStore } = require('../src/web/webStore');

const LIVE_HTML = '<div class="top-bar"><div class="tw-channel-status-text-indicator"><span>LIVE</span></div></div>';
const OFFLINE_HTML = '<div class="channel-status-info channel-status-info--offline"><strong>Offline</strong></div>';

function pageBrowser(page) {
  return {
    available: true,
    async read(url, options) {
      assert.equal(url, 'https://www.twitch.tv/yaaaaaachan');
      assert.equal(options.partition, 'persist:twitch');
      assert.equal(options.preventPlayback, true);
      assert.ok(options.waitSelector.startsWith(twitch._internal.STATUS_SELECTOR));
      assert.match(options.waitExpression, /typeof JSON\.parse/);
      const location = new URL(page.url || url);
      const document = {
        querySelectorAll: (selector) => selector === '.top-bar .tw-channel-status-text-indicator' && page.html.includes('top-bar') && page.html.includes('tw-channel-status-text-indicator')
          ? [{ textContent: 'LIVE' }]
          : selector === '.channel-status-info--offline' && page.html.includes('channel-status-info--offline')
          ? [{ closest: (query) => query === 'a[href]' ? page.offlineLink || null : page.offlineUnscoped ? null : {} }]
          : selector === 'main a[href]' && page.avatarLabel ? [{
            getAttribute: () => page.avatarHref || '/yaaaaaachan',
            querySelector: () => page.avatarMissing ? null : {},
            querySelectorAll: () => [{ textContent: page.avatarLabel }],
          }]
          : selector === 'main h2' && page.offlineHeading ? [{ textContent: page.offlineHeading }] : [],
        querySelector: (selector) => selector === '[data-a-target="stream-title"]' && page.title ? { textContent: page.title }
          : selector === 'main h1' && page.channelName ? {
            textContent: page.channelName,
            closest: () => ({ getAttribute: () => page.channelHref || '/yaaaaaachan' }),
          } : null,
      };
      return JSON.parse(vm.runInNewContext(options.script, { document, location, URL }));
    },
  };
}

test('Twitch page polling detects starts and ends without inventing timestamps', async () => {
  const page = { html: OFFLINE_HTML };
  const state = {};
  const ctx = { browser: pageBrowser(page), state, account: { key: 'yaaaaaachan' } };
  assert.equal((await twitch.check(ctx)).live, false);
  page.html = LIVE_HTML;
  page.title = 'Playing a game';
  const start = await twitch.check(ctx);
  assert.equal(start.items[0].kind, 'live_start');
  assert.equal(start.items[0].text, 'Playing a game');
  assert.equal(start.items[0].extra.startTs, undefined);
  assert.equal((await twitch.check(ctx)).items.length, 0);
  page.html = OFFLINE_HTML;
  const end = await twitch.check(ctx);
  assert.equal(end.items[0].kind, 'live_end');
  assert.equal(end.items[0].extra.endUnknown, true);
  assert.equal(end.items[0].extra.durationMin, undefined);
  assert.equal((await twitch.check(ctx)).items.length, 0);
});

test('Twitch detects the current channel avatar LIVE badge without the player', async () => {
  const page = { html: '', avatarLabel: 'LIVE' };
  const ctx = { browser: pageBrowser(page), state: {}, account: { key: 'yaaaaaachan' } };
  assert.equal((await twitch.check(ctx)).live, true);
  page.avatarHref = '/another';
  await assert.rejects(twitch.check(ctx), /status unavailable/);
  page.avatarHref = '/yaaaaaachan';
  page.avatarMissing = true;
  await assert.rejects(twitch.check(ctx), /status unavailable/);
  page.avatarMissing = false;
  page.avatarLabel = 'offline';
  await assert.rejects(twitch.check(ctx), /status unavailable/);
  page.avatarLabel = 'LIVE';
  page.html = OFFLINE_HTML;
  await assert.rejects(twitch.check(ctx), /status unavailable/);
});

test('Twitch offline heading must match the current channel', async () => {
  const page = { html: '', channelName: 'やーちゃんだよ', offlineHeading: 'やーちゃんだよ is offline.' };
  const ctx = { browser: pageBrowser(page), state: {}, account: { key: 'yaaaaaachan' } };
  assert.equal((await twitch.check(ctx)).live, false);
  page.channelHref = '/another';
  await assert.rejects(twitch.check(ctx), /status unavailable/);
  page.channelHref = '/yaaaaaachan';
  page.offlineHeading = 'another is offline.';
  await assert.rejects(twitch.check(ctx), /status unavailable/);
  page.offlineHeading = 'やーちゃんだよ is offline.';
  page.html = LIVE_HTML;
  await assert.rejects(twitch.check(ctx), /status unavailable/);
});

test('Twitch selector timeout explains that page status was not found', async () => {
  const browser = { available: true, read: async () => ({ error: 'selector not found: status (timeout)' }) };
  await assert.rejects(twitch.check({ browser, state: {}, account: { key: 'yaaaaaachan' } }), (error) => {
    assert.match(error.hint, /未显示可识别的直播状态/);
    return true;
  });
  const backend = { getItem: () => null, setItem() {}, removeItem() {} };
  const manager = new Manager({ store: new WebStore({ backend }), browser, onEvent() {} });
  const result = await manager.resync('twitch');
  assert.match(JSON.stringify(result), /未显示可识别的直播状态/);
  manager.stop();
});

test('uncertain, conflicting, redirected and unavailable Twitch pages preserve live state', async () => {
  const state = { live: true, liveSessionId: 123, liveStartTs: 123, lastTitle: 'known' };
  const before = structuredClone(state);
  const page = { html: '' };
  const ctx = { browser: pageBrowser(page), state, account: { key: 'yaaaaaachan' } };
  await assert.rejects(twitch.check(ctx), /status unavailable/);
  page.html = LIVE_HTML + OFFLINE_HTML;
  await assert.rejects(twitch.check(ctx), /status unavailable/);
  page.html = OFFLINE_HTML;
  page.offlineUnscoped = true;
  await assert.rejects(twitch.check(ctx), /status unavailable/);
  page.offlineLink = { getAttribute: () => '/another' };
  await assert.rejects(twitch.check(ctx), /status unavailable/);
  page.offlineLink = { getAttribute: () => '/yaaaaaachan' };
  assert.equal((await twitch.check({ ...ctx, state: structuredClone(state) })).live, false);
  page.offlineLink = null;
  page.offlineUnscoped = false;
  page.url = 'https://www.twitch.tv/another';
  await assert.rejects(twitch.check(ctx), /identity could not be verified/);
  ctx.browser = { available: false };
  await assert.rejects(twitch.check(ctx), /requires the desktop browser/);
  assert.deepEqual(state, before);
});

test('Twitch channel configuration, paste and removal keep account ownership', async () => {
  const cfg = normalize({});
  assert.equal(cfg.twitch.accounts.find((a) => a.key === 'yaaaaaachan').talent, 'yahchan');
  const parsed = await addFromText(async () => { assert.fail('Twitch links need no API lookup'); }, cfg.talents, 'https://www.twitch.tv/YaAaAaAcHaN');
  assert.equal(parsed.updated, true);
  assert.equal(parsed.row.key, 'yahchan');
  assert.equal(parsed.row.twitchHandle, 'yaaaaaachan');
  const other = await addFromText(async () => { assert.fail('Twitch links need no API lookup'); }, cfg.talents, 'https://www.twitch.tv/another_channel');
  assert.equal(other.row.twitchHandle, 'another_channel');
  assert.equal(other.row.name, '@another_channel');
  const updated = normalize({ ...cfg, talents: cfg.talents.map((t) => t.key === 'yahchan' ? { ...t, twitchHandle: '' } : t) });
  assert.equal(updated.twitch.accounts.some((a) => a.key === 'yaaaaaachan'), false);
  assert.ok((await addFromText(async () => {}, [], 'https://www.twitch.tv/directory')).error);
});

test('manager publishes a current Twitch stream once and shows the right channel on the board', async () => {
  const page = { html: LIVE_HTML };
  const backend = { getItem: () => null, setItem() {}, removeItem() {} };
  const messages = [];
  const m = new Manager({
    store: new WebStore({ backend }), browser: pageBrowser(page),
    forwarder: { enabled: true, send: async (item) => { messages.push(item); return { ok: true }; } },
    onEvent() {},
  });
  m.settings.bilibiliLive.enabled = false;
  const first = await m.check('twitch', { initial: true });
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].talent, 'yahchan');
  await m.check('twitch');
  await m.resync('twitch');
  assert.equal(messages.length, 1);
  const row = m.liveBoard().find((item) => item.source === 'twitch');
  assert.equal(row.url, 'https://www.twitch.tv/yaaaaaachan');
  assert.equal(row.live, true);
  assert.equal(row.startedAt, null);
  page.html = OFFLINE_HTML;
  const ended = await m.check('twitch');
  assert.equal(ended.items[0].kind, 'live_end');
  assert.equal(messages.length, 2);
  m.dedupeCrossChannel();
  assert.equal(m.items.filter((item) => item.source === 'twitch').length, 2, 'start and end are distinct archived events');
  m.stop();
});
