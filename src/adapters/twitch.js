'use strict';

const { makeItem } = require('../core/item');

const STATUS_SELECTOR = '.top-bar .tw-channel-status-text-indicator, [data-a-target="video-player"] .channel-status-info--offline, .video-player .channel-status-info--offline, main:has(h1):has(h2)';
const PAGE_SCRIPT = `(() => {
  const isCurrentChannel = (link) => {
    try {
      const target = new URL(link.getAttribute('href'), location.href);
      return target.hostname === location.hostname && target.pathname.replace(/\\/+$/, '').toLowerCase() === location.pathname.replace(/\\/+$/, '').toLowerCase();
    } catch { return false; }
  };
  const liveIndicator = [...document.querySelectorAll('.top-bar .tw-channel-status-text-indicator')]
    .some((el) => /^(live|ライブ|直播中|正在直播)$/i.test((el.textContent || '').trim()));
  const avatarLive = [...document.querySelectorAll('main a[href]')].some((link) =>
    isCurrentChannel(link) && link.querySelector('img') &&
    [...link.querySelectorAll('*')].some((el) => /^(live|ライブ|直播中|正在直播)$/i.test((el.textContent || '').trim()))
  );
  const live = liveIndicator || avatarLive;
  const offlineIndicator = [...document.querySelectorAll('.channel-status-info--offline')].some((el) => {
    const link = el.closest('a[href]');
    if (link) return isCurrentChannel(link);
    return !!el.closest('[data-a-target="video-player"], .video-player');
  });
  const heading = document.querySelector('main h1');
  const channelLink = heading && heading.closest('a[href]');
  const channelMatches = channelLink && isCurrentChannel(channelLink);
  const channelName = heading && (heading.textContent || '').trim();
  const offlineHeading = channelMatches && channelName && [...document.querySelectorAll('main h2')]
    .some((el) => (el.textContent || '').trim().toLowerCase() === (channelName + ' is offline.').toLowerCase());
  const offline = offlineIndicator || !!offlineHeading;
  const title = document.querySelector('[data-a-target="stream-title"]');
  return JSON.stringify({
    hostname: location.hostname,
    path: location.pathname,
    live: live && !offline ? true : offline && !live ? false : null,
    title: title ? (title.textContent || '').trim() : '',
  });
})()`;

module.exports = {
  source: 'twitch',
  label: 'Twitch 直播',
  kind: 'live',
  icon: '🟣',
  history: false,
  historyHow: 'Twitch 网页轮询不提供历史直播记录',
  _internal: { PAGE_SCRIPT, STATUS_SELECTOR },
  async check({ account, state, browser }) {
    const username = String(account.username || account.key || '').replace(/^@/, '').trim().toLowerCase();
    if (username === 'twitch' && !account.username) return { ok: true, items: [], live: false, detail: '未配置 Twitch 频道' };
    if (!/^[a-z0-9_]{1,25}$/.test(username)) throw new Error('Invalid Twitch channel username');
    if (!browser || !browser.available) {
      const error = new Error('Twitch polling requires the desktop browser session');
      error.hint = 'Twitch 网页监视需要桌面版内置浏览器；网页版、安卓和无界面模式不支持。';
      throw error;
    }
    const url = `https://www.twitch.tv/${username}`;
    const result = await browser.read(url, {
      partition: 'persist:twitch',
      preventPlayback: true,
      waitSelector: `${STATUS_SELECTOR}, a[href="/${username}"] .channel-status-info--offline, a[href="https://www.twitch.tv/${username}"] .channel-status-info--offline`,
      waitExpression: `typeof JSON.parse(${PAGE_SCRIPT}).live === 'boolean'`,
      script: PAGE_SCRIPT,
    });
    if (!result || result.error) {
      const error = new Error((result && result.error) || 'Twitch channel page read failed');
      if (/selector not found/i.test(error.message)) {
        error.hint = 'Twitch 页面未显示可识别的直播状态：请在内置浏览器中检查频道页面、登录或访问限制。';
      }
      throw error;
    }
    if (!/^(www\.)?twitch\.tv$/i.test(String(result.hostname || '')) ||
        String(result.path || '').replace(/\/+$/, '').toLowerCase() !== `/${username}`) {
      throw new Error('Twitch channel page identity could not be verified; live state was not changed');
    }
    if (typeof result.live !== 'boolean') throw new Error('Twitch live status unavailable; live state was not changed');

    const now = Date.now();
    const wasLive = !!state.live;
    const items = [];
    let liveStartItem = null;
    if (result.live) {
      if (!wasLive || !state.liveSessionId) state.liveSessionId = now;
      if (!wasLive || !state.liveStartTs) state.liveStartTs = now;
      if (!wasLive) state.lastStart = now;
      liveStartItem = makeItem({
        source: 'twitch', accountId: username, accountLabel: account.label || `Twitch @${username}`,
        nativeId: `start:${state.liveSessionId}`, id: `twitch:${username}:start:${state.liveSessionId}`, kind: 'live_start',
        title: '🔴 Twitch 开播了！', text: result.title || state.lastTitle || '', url, live: true, ts: state.liveStartTs,
        extra: { currentLive: true },
      });
      if (!wasLive) items.push(liveStartItem);
    } else if (!result.live && wasLive) {
      items.push(makeItem({
        source: 'twitch', accountId: username, accountLabel: account.label || `Twitch @${username}`,
        nativeId: `end:${state.liveSessionId || now}`, id: `twitch:${username}:end:${now}`, kind: 'live_end',
        title: '⏹ Twitch 直播结束', text: state.lastTitle || '', url, ts: now,
        extra: { endUnknown: true, detectedAt: now },
      }));
      state.lastEnd = now;
      state.liveStartTs = null;
      state.liveSessionId = null;
    }
    if (result.live) {
      state.lastSeenLiveAt = now;
      if (result.title) state.lastTitle = result.title;
    }
    state.live = result.live;
    state.snapshot = { live: result.live, title: result.live ? (result.title || state.lastTitle || '') : (state.lastTitle || ''), url };
    return {
      ok: true, strategy: 'browser', live: result.live, items, liveStartItem,
      detail: result.live ? `LIVE · ${state.snapshot.title}` : '待播',
    };
  },
};
