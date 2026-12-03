'use strict';
/**
 * The three card shapes visible on space.bilibili.com/<uid>/dynamic:
 * a plain text post, a 直播回放 video attachment, and an image post carrying a
 * 直播预约 widget. Plus 转发 quoted originals.
 */
const test = require('node:test');
const assert = require('node:assert');
const bd = require('../src/adapters/bilibiliDynamic');
const vm = require('node:vm');

const acc = { key: '1377545740', mid: 1377545740, label: 'やーちゃん · B站动态' };
const wrap = (extra) => ({
  id: 880000000000000001,
  type: 'DYNAMIC_TYPE_DRAW',
  modules: {
    module_author: { name: 'やーちゃん_Ya酱', pub_time: '2天前', mid: 1377545740 },
    module_dynamic: { desc: { text: '11月26日（周四）中国时间20：00 ~ START!' }, ...extra },
    module_stat: {},
  },
  ...((extra && extra.__top) || {}),
});

test('image post with a 直播预约 widget: the reservation becomes readable text', () => {
  const raw = wrap({
    major: { draw: { items: [{ src: 'https://i0.hdslb.com/bfs/new_dyn/a.jpg' }] } },
    reserve: {
      reserve_type: 'reserve_live',
      live_room_id: 25760587,
      live_publish_time: 1795780800,
      desc1: '11-26 20:00 直播',
      desc2: '已结束',
      title: '探索未知的大美少女和大奇波～',
    },
  });
  const it = bd._internal.fromApi(raw, acc);
  assert.match(it.text, /直播预约/, 'widget label present');
  assert.match(it.text, /探索未知的大美少女/, 'widget title present');
  assert.match(it.text, /11-26 20:00 直播/, 'start line present');
  assert.ok(it.attachments && it.attachments.length >= 1, 'kept structured too');
  assert.equal(it.attachments[0].roomId, '25760587');
  assert.equal(it.attachments[0].type, 'reserve_live');
  assert.ok(it.images.length >= 1, 'attached image captured');
});

test('a 直播回放 video attachment is captured as a video row', () => {
  const raw = {
    id: 880000000000000002,
    type: 'DYNAMIC_TYPE_ARCHIVE',
    modules: {
      module_author: { name: 'やーちゃん_Ya酱', pub_time: '昨天 01:19' },
      module_dynamic: {
        major: {
          archive: {
            title: '【直播回放】【Ya酱/蓝色星原】探索未知的大美少女和大奇波～ 2026年11月26日20点场',
            bvid: 'BV1xx411c7mD',
            pic: 'https://i0.hdslb.com/bfs/archive/x.jpg',
          },
        },
      },
    },
  };
  const it = bd._internal.fromApi(raw, acc);
  assert.equal(it.kind, 'video');
  assert.match(it.title, /直播回放/);
  assert.equal(it.url, 'https://www.bilibili.com/video/BV1xx411c7mD');
  assert.ok(it.images[0].includes('archive'), 'replay thumbnail kept');
});

test('modern opus pictures are captured outside summary in either feed envelope', () => {
  for (const major of [true, false]) {
    const opus = {
      id: '881',
      summary: { text: 'image post' },
      pics: [{ url: '//i0.hdslb.com/bfs/new_dyn/a.jpg@200w.webp' }],
    };
    const raw = wrap(major ? { major: { opus } } : { opus });
    assert.deepEqual(bd._internal.fromApi(raw, acc).images, ['https://i0.hdslb.com/bfs/new_dyn/a.jpg']);
  }
  const legacy = wrap({ major: { opus: {
    summary: { pics: [{ url: 'https://i0.hdslb.com/bfs/new_dyn/legacy.jpg' }] },
  } } });
  assert.deepEqual(bd._internal.fromApi(legacy, acc).images, ['https://i0.hdslb.com/bfs/new_dyn/legacy.jpg']);
});

test('replay archive.cover is captured without the legacy pic field', () => {
  const raw = wrap({ major: { archive: {
    title: 'replay', bvid: 'BV1xx411c7mD', cover: '//i0.hdslb.com/bfs/archive/replay.jpg',
  } } });
  assert.deepEqual(bd._internal.fromApi(raw, acc).images, ['https://i0.hdslb.com/bfs/archive/replay.jpg']);
});

test('browser-scraped media survives normalization instead of becoming an empty list', () => {
  const raw = {
    id_str: '882', type: 'DYNAMIC_TYPE_WORD',
    images: ['//i0.hdslb.com/bfs/new_dyn/browser.jpg'],
    modules: { module_dynamic: { desc: { text: 'browser post' } } },
  };
  assert.deepEqual(bd._internal.fromApi(raw, acc).images, ['https://i0.hdslb.com/bfs/new_dyn/browser.jpg']);
});

test('custom emoji remain inline metadata, not post images or an image-post label', () => {
  const code = '[tv_微笑]';
  const url = 'https://i0.hdslb.com/bfs/emote/smile.png';
  const raw = wrap({ desc: { text: 'Hello ' + code, rich_text_nodes: [{
    type: 'RICH_TEXT_NODE_TYPE_EMOJI', orig_text: code, text: code,
    emoji: { icon_url: url },
  }] } });
  const item = bd._internal.fromApi(raw, acc);
  assert.deepEqual(item.images, []);
  assert.deepEqual(item.extra.emojis, [{ text: code, url }]);
  assert.equal(item.text, 'Hello ' + code, 'archived text is preserved for search and notifications');
  assert.equal(item.title, '动态');
});

test('forwarded Bilibili dynamics preserve quoted emoji metadata', () => {
  const code = '[tv_微笑]';
  const node = { type: 'RICH_TEXT_NODE_TYPE_EMOJI', orig_text: code, emoji: { icon_url: 'https://i0.hdslb.com/bfs/emote/smile.png' } };
  const raw = wrap({ __top: { orig: {
    id_str: '770000000000000009',
    modules: { module_dynamic: { desc: { text: 'quoted ' + code, rich_text_nodes: [node] } } },
  } } });
  const item = bd._internal.fromApi(raw, acc);
  assert.match(item.text, /\[tv_微笑\]/);
  assert.deepEqual(item.extra.emojis, [{ text: code, url: node.emoji.icon_url }]);
});

test('browser media extraction excludes emoji and does not use the account avatar', async () => {
  const emoji = { src: 'https://i0.hdslb.com/bfs/emote/smile.png', closest: () => null };
  const photo = { src: 'https://i0.hdslb.com/bfs/new_dyn/photo.jpg', closest: () => null };
  for (const withPhoto of [false, true]) {
    const row = {
      querySelector(selector) {
        if (selector.includes('a[href')) return { href: 'https://t.bilibili.com/900123' };
        if (selector.includes('desc')) return { innerText: 'text only' };
        return null;
      },
      querySelectorAll(selector) {
        assert.equal(selector, '.bili-dyn-content img', 'avatars outside the post body must not be selected');
        return withPhoto ? [emoji, photo] : [emoji];
      },
    };
    const browser = { available: true, read: async (url, { script }) => JSON.parse(vm.runInNewContext(script, {
      document: { querySelectorAll: () => [row], title: 'Bilibili', body: { innerText: '会员' } },
    })) };
    const result = await bd.check({ account: acc, cfg: { strategy: 'browser' }, state: {}, browser });
    assert.deepEqual(result.items[0].images, withPhoto ? [photo.src] : []);
  }
});

test('browser-only Bilibili posts preserve inline emoji text and image metadata', async () => {
  const url = 'https://i0.hdslb.com/bfs/emote/smile.png';
  const desc = {
    innerText: 'hello world',
    querySelectorAll: () => [],
    cloneNode: () => {
      let replacement = '';
      const image = {
        src: url,
        getAttribute: (name) => name === 'alt' ? '[tv_微笑]' : '',
        closest: () => null,
        replaceWith: (textNode) => { replacement = textNode.textContent; },
      };
      return {
        querySelectorAll: (selector) => selector === 'img' ? [image] : [],
        get textContent() { return `hello ${replacement} world`; },
      };
    },
  };
  const row = {
    querySelector: (selector) => selector.includes('a[href') ? { href: 'https://t.bilibili.com/900123' } :
      selector === '.bili-dyn-content__orig__desc' ? desc : null,
    querySelectorAll: () => [],
  };
  const browser = { available: true, read: async (_url, { script }) => JSON.parse(vm.runInNewContext(script, {
    document: {
      querySelectorAll: () => [row], title: 'Bilibili', body: { innerText: '会员' },
      createTextNode: (textContent) => ({ textContent }),
    },
  })) };
  const result = await bd.check({ account: acc, cfg: { strategy: 'browser' }, state: {}, browser });
  assert.equal(result.items[0].text, 'hello [tv_微笑] world');
  assert.deepEqual(result.items[0].extra.emojis, [{ text: '[tv_微笑]', url }]);
});

test('a 转发 keeps the quoted original post instead of a bare "转发"', () => {
  const raw = {
    id: 880000000000000003,
    type: 'DYNAMIC_TYPE_FORWARD',
    orig: {
      // B站 emits both; id_str is authoritative because these ids exceed 2^53
      id_str: '770000000000000009',
      id: 770000000000000000,
      user: { name: 'やーちゃん_Ya酱' },
      modules: {
        module_dynamic: {
          desc: { text: '今天蓝色星原 旅谣在全球公测啦！' },
          major: { draw: { items: [{ src: 'https://i0.hdslb.com/bfs/new_dyn/orig.jpg' }] } },
        },
      },
    },
    modules: {
      module_author: { name: 'やーちゃん_Ya酱', pub_time: '3小时前' },
      module_dynamic: { desc: { text: '终于公测了！' } },
    },
  };
  const it = bd._internal.fromApi(raw, acc);
  assert.match(it.text, /终于公测了/, 'own words kept');
  assert.match(it.text, /原动态/, 'quoted block labelled');
  assert.match(it.text, /全球公测啦/, 'quoted text captured, not dropped');
  assert.equal(it.attachments[0].type, 'origin');
  assert.equal(it.attachments[0].refId, '770000000000000009');
});

test('a numeric-only orig id does not collide through rounding', () => {
  const raw = {
    id_str: '880000000000000099',
    type: 'DYNAMIC_TYPE_FORWARD',
    orig: { id_str: '770000000000000009', user: { name: 'A' }, modules: { module_dynamic: { desc: { text: 'x' } } } },
    modules: { module_author: { name: 'A' }, module_dynamic: { desc: { text: 'y' } } },
  };
  const it = bd._internal.fromApi(raw, acc);
  assert.equal(it.nativeId, '880000000000000099', 'own id uses the string form');
  assert.equal(it.attachments[0].refId, '770000000000000009', 'quoted id keeps all digits');
});

test('unknown or empty attachment shapes cannot crash or invent text', () => {
  const junk = wrap({ reserve: { unexpected: { deep: 1 } }, additional: null, orig: 'not-an-object' });
  const it = bd._internal.fromApi(junk, acc);
  assert.ok(it && it.nativeId, 'item still produced');
  assert.ok(!/undefined|\[object/.test(it.text), `no junk in text: ${it.text}`);
});

test('plain text post (no attachment) is unchanged', () => {
  const raw = {
    id: 880000000000000004,
    type: 'DYNAMIC_TYPE_WORD',
    modules: {
      module_author: { name: 'やーちゃん_Ya酱', pub_time: '15小时前' },
      module_dynamic: { desc: { text: '11月27日（周五）中国时间22：30 ~ START! 今天是猫耳限定YASMR哟~ ♡' } },
    },
  };
  const it = bd._internal.fromApi(raw, acc);
  assert.match(it.text, /猫耳限定YASMR/);
  assert.equal(it.attachments, undefined, 'no phantom attachment rows');
});

/* ---------------- timestamps & duplication (user screenshot) ---------------- */

const DAY = 864e5;
const authorItem = (author, extraMd) => ({
  id_str: '880000000000123456',
  type: 'DYNAMIC_TYPE_DRAW',
  modules: { module_author: { name: 'やーちゃん_Ya酱', mid: 1377545740, ...author }, module_dynamic: { desc: { text: '正文一行' }, ...(extraMd || {}) } },
});

test('pub_ts (unix seconds) is used as the real publish date', () => {
  const bd = require('../src/adapters/bilibiliDynamic');
  const t = Math.floor((Date.now() - 4 * DAY) / 1000);
  const it = bd._internal.fromApi(authorItem({ pub_ts: t, pub_time: '4天前' }), acc);
  assert.ok(Math.abs(it.ts - t * 1000) < 5000, `ts should be the real instant, got ${new Date(it.ts).toISOString()}`);
  assert.equal(it.extra.timeUnknown, false);
});

test('only a relative label still yields the right day, flagged approximate', () => {
  const bd = require('../src/adapters/bilibiliDynamic');
  const it = bd._internal.fromApi(authorItem({ pub_time: '3天前' }), acc);
  assert.ok(Math.abs((Date.now() - 3 * DAY) - it.ts) < 2 * 3600e3, '≈ three days back');
  assert.equal(it.extra.timeUnknown, false, 'a relative label IS a real date, not unknown');
  assert.equal(it.extra.tsApprox, true, 'but marked approximate so the UI shows ≈');
});

test('no time anywhere is reported as unknown, never as the pull time', () => {
  const bd = require('../src/adapters/bilibiliDynamic');
  const it = bd._internal.fromApi(authorItem({ pub_time: '' }), acc);
  assert.equal(it.extra.timeUnknown, true, 'the row is flagged so no fake date is shown');
  assert.ok(it.ts >= Date.now() - 1500, 'ts is only a sort key (now) behind that flag');
});

test('the body is not printed twice for opus-style payloads', () => {
  const bd = require('../src/adapters/bilibiliDynamic');
  const body = '困困的…感觉起不来…前几天早起后遗症来了…\n十点的直播推迟到午饭后…';
  const raw = {
    id_str: '880000000000123457',
    type: 'DYNAMIC_TYPE_DRAW',
    modules: {
      module_author: { name: '卡诺娅Kanoa', pub_ts: Math.floor((Date.now() - DAY) / 1000) },
      module_dynamic: {
        desc: { text: body },
        opus: { title: body, summary: { text: body, rich_text_nodes: [{ text: body }] } },
      },
    },
  };
  const it = bd._internal.fromApi(raw, acc);
  const occurrences = it.text.split(body).length - 1;
  assert.ok(occurrences <= 1, `body repeated ${occurrences}x: ${JSON.stringify(it.text).slice(0, 120)}`);
  assert.notEqual(it.title, it.text, 'title must not duplicate the body');
});

/* ---------------- regression: broken links & strategy order ---------------- */

test('no Bilibili card can end up linking to /opus/undefined', () => {
  const bd = require('../src/adapters/bilibiliDynamic');
  const shapes = [
    { id_str: '880000000000999999', type: 'DYNAMIC_TYPE_DRAW', modules: { module_author: { pub_ts: 1795800000 }, module_dynamic: { desc: { text: '正文' }, major: { opus: { summary: { text: '正文' } } } } } },
    { id_str: '770000000000000111', type: 'DYNAMIC_TYPE_FORWARD', modules: { module_author: { pub_ts: 1795700000 }, module_dynamic: { desc: { text: 'a' } } } },
    { id_str: '660000000000000222', type: 'DYNAMIC_TYPE_WORD', modules: { module_author: {}, module_dynamic: { desc: { text: '只有文字' } } } },
    { id_str: '', type: 'DYNAMIC_TYPE_DRAW', modules: { module_author: {}, module_dynamic: { desc: { text: 'x' } } } },
  ];
  for (const raw of shapes) {
    const it = bd._internal.fromApi(raw, { key: '1377545740', mid: 1377545740, label: 'y' });
    assert.ok(!/undefined|null|NaN/.test(it.url), `bad url for ${raw.type}: ${it.url}`);
  }
  assert.equal(bd._internal.cleanUrl('https://x/opus/undefined'), '', 'cleanUrl rejects it');
});

test('an opus card links to the opus id when the API provides one', () => {
  const bd = require('../src/adapters/bilibiliDynamic');
  const raw = { id_str: '881', modules: { module_author: { pub_ts: 1795800000 }, module_dynamic: { desc: { text: 'b' }, major: { opus: { id: 3210987, summary: { text: 'b' } } } } } };
  assert.equal(bd._internal.fromApi(raw, { key: '1' }).url, 'https://www.bilibili.com/opus/3210987');
});

test('X tries the logged-in browser session before the rate-limited anonymous paths', () => {
  const tw = require('../src/adapters/twitter');
  const order = tw.check.toString();
  assert.ok(order.includes('ORDER.auto'), 'check() consumes the order table');
  // the order table itself is module-private; assert behaviour instead:
  const calls = [];
  const http = async (u) => {
    const s = String(u);
    calls.push(s.includes('graphql') ? 'graphql' : s.includes('syndication') ? 'syndication' : 'api');
    return { ok: false, status: s.includes('syndication') ? 429 : 401, json: null, text: '', error: 'HTTP ' + (s.includes('syndication') ? 429 : 401), headers: {} };
  };
  const reads = [];
  const browser = { available: true, read: async (url, o) => { reads.push(url); return { out: [{ id: '1501', url: 'https://x.com/yahchan88/status/1501', text: '浏览器里抓到的推文', when: new Date(Date.now() - 3600e3).toISOString(), user: 'やーちゃん', images: [] }], needLogin: false }; } };
  return tw.check({ http, state: {}, cfg: {}, account: { key: 'yahchan88', username: 'yahchan88' }, log: () => {}, browser, days: 30 }).then((r) => {
    assert.ok(reads.length, 'the embedded browser session is used');
    assert.equal(r.strategy, 'browser');
    assert.ok(r.items.some((i) => /浏览器里抓到的推文/.test(i.text)), 'its tweets land in the feed');
    assert.ok(calls.indexOf('syndication') === -1 || calls.indexOf('syndication') > 0, 'syndication is no longer the last-resort-only path');
  });
});
