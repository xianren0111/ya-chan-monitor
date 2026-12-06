'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { postTarget, fetchPost } = require('../src/card-studio/posts');

const id = '123456789012345678';
const date = '2026-11-28T12:00:00Z';
const request = async () => { throw new Error('Unexpected request'); };

test('post targets normalize supported links and reject non-post or spoofed URLs', () => {
  for (const [url, type, expectedId] of [
    [`https://www.bilibili.com/opus/${id}?spm_id_from=share`, 'dynamic', id],
    ['https://www.bilibili.com/video/BV1xx411c7mD/', 'biliVideo', 'BV1xx411c7mD'],
    ['https://www.bilibili.com/video/av12345', 'biliVideo', 'av12345'],
    [`https://twitter.com/person/status/${id}?s=20`, 'tweet', id],
    ['https://youtu.be/abcdefghijk?si=abc', 'youtube', 'abcdefghijk'],
    ['https://www.youtube.com/shorts/abcdefghijk', 'youtube', 'abcdefghijk'],
    ['https://www.youtube.com/live/abcdefghijk', 'youtube', 'abcdefghijk'],
  ]) {
    assert.equal(postTarget(url).type, type);
    assert.equal(postTarget(url).id, expectedId);
  }
  for (const url of ['file:///secret', 'http://x.com/a/status/123', 'https://x.com.evil.test/a/status/123',
    'https://x.com@evil.test/a/status/123', 'https://x.com:8443/a/status/123', 'https://www.youtube.com/@person', 'https://b23.tv/abc']) {
    assert.throws(() => postTarget(url));
  }
});

test('dynamic detail reuses the existing parser including emoji, author and publish time', async () => {
  const calls = [];
  const result = await fetchPost(`https://t.bilibili.com/${id}`, {
    browser: {},
    request: async (url, options) => {
      calls.push({ url, options });
      if (options.image) return { type: 'image/png', buffer: Buffer.from('image') };
      return { text: JSON.stringify({ code: 0, data: { item: { id_str: id, type: 'DYNAMIC_TYPE_WORD',
        modules: {
          module_author: { name: 'Author', mid: 1234, face: 'https://images.test/avatar.png', pub_ts: Date.parse(date) / 1000 },
          module_dynamic: { desc: { text: 'Hello [smile]', rich_text_nodes: [
            { type: 'RICH_TEXT_NODE_TYPE_EMOJI', orig_text: '[smile]', emoji: { icon_url: 'https://images.test/emoji.png' } },
          ] }, major: { draw: { items: [{ src: 'https://images.test/cover.png' }] } } },
        },
      } } }) };
    },
  });
  assert.equal(result.fields.name, 'Author');
  assert.equal(result.fields.ts, Date.parse(date));
  assert.equal(result.fields.text, 'Hello [smile]');
  assert.match(result.fields.coverDataUrl, /^data:image\/png;base64,/);
  assert.equal(result.fields.emojiData[0].text, '[smile]');
  assert.equal(result.warnings.length, 0);
  assert.match(calls[0].url, new RegExp(`detail\\?id=${id}&features=itemOpusStyle$`));
  assert.ok(calls.every(call => call.options.partition === 'persist:card-bilibili'));
});

test('dynamic detail requests opus content and rejects empty legacy payloads', async () => {
  const url = `https://www.bilibili.com/opus/${id}`;
  const major = { opus: { title: 'Post title', summary: { text: 'Actual post body' }, pics: [] } };
  const request = async value => {
    assert.equal(new URL(value).searchParams.get('features'), 'itemOpusStyle');
    return { text: JSON.stringify({ code: 0, data: { item: {
      id_str: id, type: 'DYNAMIC_TYPE_DRAW',
      modules: { module_author: { name: 'Author' }, module_dynamic: { desc: null, major } },
    } } }) };
  };
  const result = await fetchPost(url, { request, browser: {} });
  assert.equal(result.fields.title, 'Post title');
  assert.equal(result.fields.text, 'Actual post body');
  delete major.opus;
  major.draw = { items: [] };
  await assert.rejects(fetchPost(url, { request, browser: {} }), /empty post payload/);
});

test('Bilibili video failures and mismatched detail responses are not successful cards', async () => {
  const url = 'https://www.bilibili.com/video/BV1xx411c7mD';
  for (const body of [
    { code: -101, message: 'Login required' },
    { code: 0, data: { title: 'Wrong video', bvid: 'BVother', owner: { name: 'Author' } } },
  ]) {
    await assert.rejects(fetchPost(url, { browser: {}, request: async () => ({ text: JSON.stringify(body) }) }), /Bilibili/);
  }
  const result = await fetchPost(url, { browser: {}, request: async () => ({ text: JSON.stringify({
    code: 0, data: { bvid: 'BV1xx411c7mD', title: 'Video title', desc: 'Description', owner: { name: 'Author' }, pubdate: Date.parse(date) / 1000 },
  }) }) });
  assert.equal(result.fields.kind, 'video');
  assert.equal(result.fields.ts, Date.parse(date));
  assert.equal(result.fields.text, 'Description');
});

test('X selects the exact requested post rather than a reply and preserves ISO time', async () => {
  const result = await fetchPost(`https://x.com/person/status/${id}`, {
    request,
    browser: { read: async (url, options) => {
      assert.equal(url, `https://x.com/person/status/${id}`);
      assert.equal(options.partition, 'persist:card-x');
      return { out: [{ id: 'other', text: 'Reply' }, { id, user: 'Author @person', text: 'Requested post', when: date }] };
    } },
  });
  assert.equal(result.fields.text, 'Requested post');
  assert.equal(result.fields.ts, Date.parse(date));
  await assert.rejects(fetchPost(`https://x.com/person/status/${id}`, {
    request, browser: { read: async () => ({ needLogin: true, out: [{ id: 'other', text: 'Reply' }] }) },
  }), /requested X post is unavailable/);
});

test('YouTube verifies video identity and labels date-only publish time approximate', async () => {
  const details = { videoId: 'abcdefghijk', title: 'Title', author: 'Author', shortDescription: 'Body' };
  const browser = { read: async () => ({ details, microformat: { publishDate: '2026-11-28' } }) };
  const result = await fetchPost('https://youtu.be/abcdefghijk', { request, browser });
  assert.equal(result.fields.ts, Date.parse('2026-11-28'));
  assert.equal(result.fields.extra.tsApprox, true);
  details.videoId = 'wrong';
  await assert.rejects(fetchPost('https://youtu.be/abcdefghijk', { request, browser }), /requested video/);
});

test('failed images produce explicit warnings and missing time stays unknown', async () => {
  const result = await fetchPost(`https://x.com/person/status/${id}`, {
    request: async () => { throw new Error('HTTP 403'); },
    browser: { read: async () => ({ out: [{ id, user: 'Author', text: 'Body', images: ['https://images.test/cover.png'] }] }) },
  });
  assert.equal(result.fields.coverDataUrl, '');
  assert.equal(result.fields.ts, 0);
  assert.equal(result.fields.extra.timeUnknown, true);
  assert.deepEqual(result.warnings, ['Cover: HTTP 403']);
});

test('desktop IPC exports the generated bytes, denies remote callers, and clears failed previews', async () => {
  const fs = require('fs');
  const path = require('path');
  const vm = require('vm');
  const { EventEmitter } = require('events');
  const { createRequire } = require('module');
  const { pathToFileURL } = require('url');
  const mainPath = path.join(__dirname, '..', 'src', 'card-studio', 'main.js');
  const handlers = new Map();
  const writes = [];
  let image;
  let caption;
  let canceled = false;
  let renderFailure = false;
  let response;
  let requestOptions;
  let fetchError;
  const playbackEntries = [];
  const playbackHandlers = [];
  class Window extends EventEmitter {
    constructor() {
      super();
      this.webContents = new EventEmitter();
      this.webContents.id = playbackEntries.length + 1;
      this.webContents.session = { setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
        webRequest: { onBeforeRequest: (_filter, handler) => playbackHandlers.push(handler) } };
      this.webContents.setWindowOpenHandler = () => {};
    }
    async loadFile() {}
    static getAllWindows() { return []; }
  }
  const electron = {
    BrowserWindow: Window,
    session: { fromPartition: () => ({ fetch: async (_url, options) => {
      requestOptions = options;
      if (fetchError) throw fetchError;
      return response;
    } }) },
    ipcMain: { handle: (name, action) => handlers.set(name, action), removeHandler: name => handlers.delete(name) },
    dialog: { showSaveDialog: async () => ({ canceled, filePath: 'card.png' }) },
    clipboard: { writeImage: value => { image = value; }, writeText: value => { caption = value; } },
    nativeImage: { createFromBuffer: buffer => ({ buffer, isEmpty: () => false }) },
  };
  const localRequire = createRequire(mainPath);
  const context = {
    require: name => name === 'electron' ? electron :
      name === 'fs/promises' ? { writeFile: async (...args) => writes.push(args) } :
        name === '../main/browserSession' ? { BrowserPool: class {
          win() {
            const entry = { win: new Window(), suppressMedia: false };
            playbackEntries.push(entry);
            return entry;
          }
          destroy() {}
        } } :
          name === '../main/telegramCard' ? {} : localRequire(name),
    module: { exports: {} }, __dirname: path.dirname(mainPath), Buffer,
    console: { error() {} }, AbortSignal, process,
  };
  vm.runInNewContext(fs.readFileSync(mainPath, 'utf8'), context);
  const win = await context.module.exports.createStudio({ show: false,
    renderer: async () => {
      if (renderFailure) throw new Error('Rendering failed');
      return { buffer: Buffer.from('PNG fixture') };
    },
  });
  const networkRequest = context.module.exports.request;
  const networkOptions = { partition: 'persist:card-bilibili', referer: 'https://www.bilibili.com/', image: true };
  const playback = playbackEntries[0];
  const decision = details => {
    let cancel;
    playbackHandlers[0](details, result => { cancel = result.cancel; });
    return cancel;
  };
  assert.equal(decision({ webContentsId: playback.win.webContents.id, resourceType: 'media' }), false);
  playback.suppressMedia = true;
  assert.equal(decision({ webContentsId: playback.win.webContents.id, resourceType: 'media' }), true);
  assert.equal(decision({ webContentsId: -1, resourceType: 'media' }), false, 'main-process downloads must not be blocked');
  assert.equal(decision({ webContentsId: win.webContents.id, resourceType: 'media' }), false, 'other windows must not be blocked');
  assert.equal(decision({ webContentsId: playback.win.webContents.id, resourceType: 'xhr' }), false);
  fetchError = new Error('net::ERR_BLOCKED_BY_CLIENT');
  await assert.rejects(networkRequest('https://api.bilibili.com/post', networkOptions),
    /Request blocked by client \(https:\/\/api\.bilibili\.com\/post\).*network\/domain policy/);
  fetchError = undefined;
  response = { ok: false, status: 403 };
  await assert.rejects(networkRequest('https://images.test/cover.png', networkOptions), /HTTP 403/);
  response = { ok: true, headers: { get: () => 'text/html' } };
  await assert.rejects(networkRequest('https://images.test/cover.png', networkOptions), /Unsupported image type/);
  response = { ok: true, headers: { get: () => 'image/png' }, body: [Buffer.alloc(10 * 1024 * 1024 + 1)] };
  await assert.rejects(networkRequest('https://images.test/cover.png', networkOptions), /too large/);
  response.body = [Buffer.alloc(10 * 1024 * 1024)];
  assert.equal((await networkRequest('https://images.test/cover.png', networkOptions)).buffer.length, 10 * 1024 * 1024);
  assert.equal(requestOptions.credentials, 'include');
  const event = { sender: win.webContents, senderFrame: { url: pathToFileURL(path.join(path.dirname(mainPath), 'index.html')).href } };
  const invoke = (name, ...args) => handlers.get(name)(event, ...args);
  assert.equal((await invoke('card:save')).ok, false);
  await assert.rejects(handlers.get('card:render')({ sender: {}, senderFrame: { url: 'https://x.com' } }, {}), /Untrusted/);
  const fields = { name: 'Author', text: 'Body', source: 'twitter', kind: 'post', url: `https://x.com/person/status/${id}` };
  assert.equal((await invoke('card:render', fields)).ok, true);
  assert.equal((await invoke('card:copy-image')).ok, true);
  assert.equal(image.buffer.toString(), 'PNG fixture');
  await invoke('card:copy-caption');
  assert.match(caption, new RegExp(`Author\\nhttps://x.com/person/status/${id}`));
  await invoke('card:save');
  assert.equal(writes[0][0], 'card.png');
  assert.equal(writes[0][1].toString(), 'PNG fixture');
  canceled = true;
  assert.equal((await invoke('card:save')).canceled, true);
  assert.equal(writes.length, 1);
  renderFailure = true;
  const failedRender = await invoke('card:render', fields);
  assert.equal(failedRender.ok, false);
  assert.equal(failedRender.error, 'card:render: Rendering failed');
  assert.equal((await invoke('card:copy-image')).ok, false);
  win.emit('closed');
  assert.equal(handlers.size, 0);
});
