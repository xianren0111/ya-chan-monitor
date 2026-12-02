'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const tw = require('../src/adapters/twitter');

const textNode = (text) => ({ nodeType: 3, textContent: text });
function element(tagName, childNodes = [], attrs = {}) {
  return {
    nodeType: 1, tagName, childNodes, ...attrs,
    getAttribute: (name) => attrs[name] || null,
    closest: () => null,
    contains: (node) => childNodes.some((child) => child === node || (child.contains && child.contains(node))),
  };
}

function article(id, text = 'post', handle = 'yahchan88', media = {}) {
  const textEl = typeof text === 'string' ? (text ? element('DIV', [textNode(text)]) : null) : text;
  const link = {
    href: `https://x.com/${handle}/status/${id}`,
    getAttribute: () => `/${handle}/status/${id}`,
  };
  return {
    querySelector(selector) {
      if (selector === 'time') return {
        closest: () => link,
        getAttribute: () => new Date().toISOString(),
      };
      if (selector === 'div[data-testid="tweetText"]') return textEl;
      if (selector === '[data-testid="card.wrapper"], [data-testid="cardExpand"]') return media.card || null;
      if (selector === '[data-testid="quotedTweet"]') return media.quote || null;
      if (selector.includes('button[data-testid="like"]')) return { innerText: media.likes || '' };
      if (selector.includes('button[data-testid="retweet"]')) return { innerText: media.reposts || '' };
      if (selector === 'button[data-testid="reply"]') return { innerText: media.replies || '' };
      return null;
    },
    querySelectorAll: (selector) => selector === 'img' ? media.photos || [] :
      selector === 'video[poster]' ? media.videos || [] :
      selector === '[style*="background-image"]' ? media.backgrounds || [] :
      selector === 'div[data-testid="tweetText"]' ? [textEl, media.quoteText].filter(Boolean) : [],
  };
}

function browserFor(pages, terminal = '', session = {}, onLoad) {
  let context;
  let pageIndex;
  const windows = [];
  const contents = [];
  class BrowserWindow {
    constructor(options) {
      windows.push(options);
      this.webContents = {
        id: 900,
        session,
        setUserAgent() {},
        setAudioMuted(value) { this.muted = value; },
        isDestroyed: () => false,
        stop() {},
        async loadURL(url) {
          if (onLoad) onLoad(url);
          pageIndex = 0;
          context = vm.createContext({
            window: {},
            location: new URL(url),
            URL,
            document: {
              title: 'X',
              querySelectorAll: () => pages[pageIndex] || [],
              querySelector(selector) {
                if (selector.includes('article') && pages[pageIndex]?.length) return {};
                if (terminal && selector.includes(terminal)) return { innerText: 'Try again' };
                return null;
              },
            },
          });
        },
        async executeJavaScript(script) {
          if (script.startsWith('window.scrollTo') || script.startsWith('window.scrollBy')) {
            pageIndex++;
            return 'ok';
          }
          return vm.runInContext(script, context);
        },
      };
      contents.push(this.webContents);
    }
    isDestroyed() { return false; }
    destroy() {}
  }
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/main/browserSession'), 'utf8'), {
    module,
    require: (name) => {
      assert.equal(name, 'electron');
      return { BrowserWindow, session };
    },
    URL,
    setTimeout: (fn, ms) => setTimeout(fn, ms === 900 ? 0 : ms),
    clearTimeout,
  });
  return { browser: new module.exports.BrowserPool(), windows, contents, applySessionProxy: module.exports.applySessionProxy };
}

test('browser reads wait for a page condition, not just an early selector', async () => {
  const { browser } = browserFor([]);
  try {
    const result = await browser.read('https://example.com', {
      partition: 'persist:x',
      waitSelector: 'main h2',
      waitExpression: '(window.checks = (window.checks || 0) + 1) >= 2',
      waitMs: 2000,
      script: 'JSON.stringify({checks: window.checks})',
    });
    assert.equal(result.checks, 2);
  } finally {
    await browser.destroy();
  }
});

test('hidden live reads mute audio, block playback only in their own window, and release the page', async () => {
  let handler;
  const requests = [
    { url: 'https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo?room_id=1', resourceType: 'xhr', webContentsId: 900 },
    { url: 'https://cdn.example/live.flv?session=1', resourceType: 'xhr', webContentsId: 900 },
    { url: 'https://cdn.example/stream.m3u8', resourceType: 'xhr', webContentsId: 900 },
    { url: 'https://cdn.example/chunk.m4s', resourceType: 'xhr', webContentsId: 900 },
    { url: 'https://cdn.example/stream', resourceType: 'media', webContentsId: 900 },
    { url: 'https://api.live.bilibili.com/xlive/web-room/v1/index/getInfoByRoom?room_id=1', resourceType: 'xhr', webContentsId: 900 },
    { url: 'https://cdn.example/cover.jpg', resourceType: 'image', webContentsId: 900 },
    { url: 'https://cdn.example/live.flv', resourceType: 'xhr', webContentsId: 901 },
  ];
  const seen = [];
  const session = { webRequest: { onBeforeRequest: (_filter, listener) => { handler = listener; } } };
  const { browser, contents } = browserFor([], '', session, (url) => {
    if (url === 'about:blank') { seen.push({ url }); return; }
    const decisions = requests.map((details) => {
      let cancel;
      handler(details, (result) => { cancel = result.cancel; });
      return cancel;
    });
    seen.push({ url, decisions });
  });
  try {
    const live = await browser.read('https://live.bilibili.com/1', {
      partition: 'persist:bilibili', preventPlayback: true, script: 'JSON.stringify({live: true})',
    });
    assert.equal(live.live, true);
    assert.equal(contents[0].muted, true);
    assert.deepEqual(seen[0].decisions, [true, true, true, true, true, false, false, false]);
    assert.equal(seen[1].url, 'about:blank');
    await browser.read('https://space.bilibili.com/1/dynamic', {
      partition: 'persist:bilibili', script: 'JSON.stringify({ok: true})',
    });
    assert.ok(seen[2].decisions.every((cancel) => !cancel), 'later dynamic reads are not blocked');
    const error = await browser.read('https://live.bilibili.com/1', {
      partition: 'persist:bilibili', preventPlayback: true, script: 'throw new Error("broken")',
    });
    assert.match(error.error, /broken/);
    assert.equal(seen[4].url, 'about:blank', 'failed reads release the live page too');
  } finally {
    await browser.destroy();
  }
});

test('a live page release failure is logged and keeps playback blocking active', async () => {
  let handler;
  const logs = [];
  const session = { webRequest: { onBeforeRequest: (_filter, listener) => { handler = listener; } } };
  const { browser } = browserFor([], '', session, (url) => {
    if (url === 'about:blank') throw new Error('navigation failed');
  });
  browser.log = (message) => logs.push(message);
  try {
    const result = await browser.read('https://live.bilibili.com/1', {
      partition: 'persist:bilibili', preventPlayback: true, script: 'JSON.stringify({live: true})',
    });
    assert.equal(result.live, true);
    assert.ok(logs.some((message) => /could not release live page: navigation failed/.test(message)));
    let cancel;
    handler({ url: 'https://cdn.example/live.flv', resourceType: 'xhr', webContentsId: 900 }, (r) => { cancel = r.cancel; });
    assert.equal(cancel, true);
  } finally {
    await browser.destroy();
  }
});

test('Twitch hidden reads block stream hosts without blocking channel metadata or other windows', async () => {
  let handler;
  const decisions = [];
  const session = { webRequest: { onBeforeRequest: (_filter, listener) => { handler = listener; } } };
  const { browser, contents } = browserFor([], '', session, (url) => {
    if (url === 'about:blank') return;
    for (const [requestUrl, id] of [
      ['https://usher.ttvnw.net/api/channel/hls/user.m3u8', 900],
      ['https://video-weaver.test.hls.ttvnw.net/v1/segment', 900],
      ['https://gql.twitch.tv/gql', 900],
      ['https://usher.ttvnw.net/api/channel/hls/user.m3u8', 901],
    ]) handler({ url: requestUrl, resourceType: 'xhr', webContentsId: id }, (result) => decisions.push(result.cancel));
  });
  try {
    const result = await browser.read('https://www.twitch.tv/user', {
      partition: 'persist:twitch', preventPlayback: true, script: 'JSON.stringify({ok: true})',
    });
    assert.equal(result.ok, true);
    assert.equal(contents[0].muted, true);
    assert.deepEqual(decisions, [true, true, false, false]);
  } finally {
    await browser.destroy();
  }
});

function ctx(browser, username = 'yahchan88') {
  return {
    browser, account: { username }, state: {}, cfg: { strategy: 'browser' }, days: 1,
  };
}

test('X keeps posts removed by virtualized scrolling, deduplicates, and resets on navigation', async () => {
  const pages = [
    [article('101'), article('102')],
    [article('102'), article('103')],
    [article('104', '')], // a video-only post still has an identity and timestamp
    [],
  ];
  const { browser, windows } = browserFor(pages);
  try {
    const r = await tw.check(ctx(browser));
    assert.equal(r.strategy, 'browser');
    assert.deepEqual(Array.from(r.items, (item) => item.nativeId), ['101', '102', '103', '104']);
    assert.equal(r.items[0].url, 'https://x.com/yahchan88/status/101');
    assert.equal(windows[0].webPreferences.partition, 'persist:x');
    assert.equal(windows[0].webPreferences.backgroundThrottling, false);
    pages.splice(0, pages.length, [article('201', 'another post', 'another')], [], [], []);
    const next = await tw.check(ctx(browser, 'another'));
    assert.deepEqual(Array.from(next.items, (item) => item.nativeId), ['201'], 'each navigation starts a new capture');
    assert.ok(next.items.every((item) => item.accountId === 'another'));
  } finally {
    await browser.destroy();
  }
});

test('X login screen reports login required without waiting for a tweet timeout', async () => {
  const { browser } = browserFor([[]], 'LoginForm_Login_Button');
  try {
    const r = await tw.check(ctx(browser));
    assert.equal(r.needLogin, true);
    assert.match(r.tried[0], /X 未登录/);
    assert.doesNotMatch(r.tried[0], /selector not found/);
  } finally {
    await browser.destroy();
  }
});

test('X retry screen reports timeline failure rather than an empty success', async () => {
  const { browser } = browserFor([[]], 'retryButton');
  try {
    const r = await tw.check(ctx(browser));
    assert.equal(r.items.length, 0);
    assert.match(r.tried[0], /时间线加载失败.*Try again/);
  } finally {
    await browser.destroy();
  }
});

test('X captures selected photo sources and video posters, excluding temporary blob URLs', async () => {
  const photo = 'https://pbs.twimg.com/media/photo?format=jpg&name=small';
  const poster = 'https://pbs.twimg.com/ext_tw_video_thumb/123/preview.jpg';
  const { browser } = browserFor([[article('301', '', 'yahchan88', {
    photos: [{ src: 'placeholder', currentSrc: photo }, { src: photo }],
    videos: [{ poster }, { poster: 'blob:https://x.com/temporary' }],
  })], [], [], []]);
  try {
    const r = await tw.check(ctx(browser));
    assert.equal(r.items.length, 1);
    assert.deepEqual(Array.from(r.items[0].images), [photo, poster]);
  } finally {
    await browser.destroy();
  }
});

test('X preserves full text, emoji, expanded links, modern quotes and preview media', async () => {
  const url = 'https://youtube.com/live/stream?si=original';
  const emoji = element('IMG', [], { alt: '😳✨', src: 'https://abs.twimg.com/emoji/smile.svg' });
  const full = 'First line\nSecond line\n' + 'More post text '.repeat(150);
  const body = element('DIV', [
    textNode(full), emoji,
    element('A', [textNode('youtube.com/live/str…')], { href: 'https://t.co/short', title: url }),
  ]);
  emoji.closest = () => body;
  const quotedText = 'Quoted original '.repeat(50);
  const quoteBody = element('DIV', [textNode(quotedText)]);
  const quote = element('DIV', [textNode('@ZZZ_JP\n'), quoteBody]);
  quoteBody.closest = () => quote; // modern quote wrapper has role=link, not quotedTweet
  const preview = 'https://pbs.twimg.com/card_img/123/preview.jpg';
  const quotedPhoto = 'https://pbs.twimg.com/media/quoted.jpg';
  const { browser } = browserFor([[article('401', body, 'yahchan88', {
    quoteText: quoteBody,
    photos: [emoji, { src: 'https://pbs.twimg.com/profile_images/123/avatar.jpg' }, { src: quotedPhoto }],
    backgrounds: [{ style: { backgroundImage: `url("${preview}")` } }],
    likes: '11', reposts: '2', replies: '0',
  })], [article('401', 'Partial render')], [], []]);
  try {
    const r = await tw.check(ctx(browser));
    assert.equal(r.items.length, 1);
    const item = r.items[0];
    assert.ok(item.text.includes(full), 'the body is not truncated to 1500 characters');
    assert.ok(item.text.includes('😳✨' + url), 'emoji alt text and expanded links survive the DOM walk');
    assert.ok(item.text.includes('[引用] @ZZZ_JP\n' + quotedText.trim()));
    assert.ok(!item.text.includes('https://t.co/short'));
    assert.ok(!item.text.includes('Partial render'), 'later partial captures cannot erase full text');
    assert.deepEqual(Array.from(item.images), [quotedPhoto, preview]);
    assert.equal(item.metrics.likes, 11);
    assert.equal(item.metrics.reposts, 2);
    assert.equal(item.metrics.comments, 0);
  } finally {
    await browser.destroy();
  }
});

test('X quote layout wrappers do not add blank lines, while authored paragraphs survive', async () => {
  const wrap = (node) => {
    for (let i = 0; i < 20; i++) node = element('DIV', [node, element('DIV')]);
    return node;
  };
  const body = wrap(element('DIV', [
    textNode('First line'), element('BR'), textNode('Second line'),
    element('BR'), element('BR'), textNode('Final paragraph'),
  ]));
  const quote = element('DIV', [
    wrap(element('DIV', [textNode('Quoted author')])),
    wrap(element('DIV', [textNode('@quoted')])),
    wrap(element('DIV')),
    body,
  ]);
  const { browser } = browserFor([[article('403', 'Own comment', 'yahchan88', {
    quote, quoteText: body,
  })], [], [], []]);
  try {
    const r = await tw.check(ctx(browser));
    assert.equal(r.items[0].text,
      'Own comment\n\n[引用] Quoted author\n@quoted\nFirst line\nSecond line\n\nFinal paragraph');
  } finally {
    await browser.destroy();
  }
});

test('a link preview inside a quoted post is included once, not twice', async () => {
  const preview = element('DIV', [textNode('Quoted link preview')]);
  const body = element('DIV', [textNode('Quoted body')]);
  const quote = element('DIV', [body, preview]);
  body.closest = () => quote;
  const { browser } = browserFor([[article('402', 'Own comment', 'yahchan88', {
    quoteText: body, card: preview,
  })], [], [], []]);
  try {
    const r = await tw.check(ctx(browser));
    assert.equal(r.items[0].text.split('Quoted link preview').length - 1, 1);
  } finally {
    await browser.destroy();
  }
});
test('image and scraping sessions all receive the proxy and finish before configuration resolves', async () => {
  const calls = [];
  const finish = [];
  const makeSession = (key) => ({
    setProxy(config) {
      calls.push({ key, config });
      return new Promise((resolve) => finish.push(resolve));
    },
  });
  const { applySessionProxy } = browserFor([], '', {
    defaultSession: makeSession('default'),
    fromPartition: (partition) => makeSession(partition),
  });
  let completed = false;
  const proxy = 'http://127.0.0.1:7890';
  const task = applySessionProxy(proxy, () => assert.fail('unexpected proxy failure')).then(() => { completed = true; });
  assert.deepEqual(calls.map((call) => call.key), ['default', 'persist:x', 'persist:bilibili', 'persist:twitch', 'persist:qq', 'persist:missevan']);
  assert.ok(calls.every(({ config }) => config.mode === 'fixed_servers' && config.proxyRules === proxy));
  await Promise.resolve();
  assert.equal(completed, false);
  finish.forEach((resolve) => resolve());
  await task;
  assert.equal(completed, true);
});

test('clearing the proxy restores system routing and logs session failures', async () => {
  const modes = [];
  const logs = [];
  const { applySessionProxy } = browserFor([], '', {
    defaultSession: { setProxy: async (config) => {
      modes.push(config.mode);
      throw new Error('proxy configuration rejected');
    } },
    fromPartition: () => ({ setProxy: async (config) => { modes.push(config.mode); } }),
  });
  await applySessionProxy('', (message, level) => logs.push({ message, level }));
  assert.equal(modes.length, 6);
  assert.ok(modes.every((mode) => mode === 'system'));
  assert.equal(logs.length, 1);
  assert.match(logs[0].message, /default.*proxy configuration rejected/);
  assert.equal(logs[0].level, 'warn');
});
