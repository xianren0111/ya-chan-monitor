'use strict';
/**
 * v1.6.8 - the forward path must produce the same rich Telegram message as the bot path:
 * the cover shown as a picture (not a bare url) and a site preview when there is no picture.
 *   node --test test/forward-telegram.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const { Forwarder, telegramRequests, buildRequest } = require('../src/core/forwarders');
const config = require('../src/core/config');

const msg = () => ({
  id: 'n1',
  kind: 'live_end',
  source: 'bilibiliLive',
  accountId: '22725943',
  talent: 'taozi',
  emoji: '⏹',
  name: '小小桃纸',
  title: '⏹ B站直播结束',
  text: '今天唱完～',
  url: 'https://live.bilibili.com/22725943',
  ts: Date.now(),
  images: ['https://i0.hdslb.com/bfs/live/new_room_cover/19cb.jpg'],
  startTs: Date.now() - 90 * 60000,
  endTs: Date.now(),
  extra: { roomId: '22725943', durationMin: 90 },
});
const fwd = (over = {}) => ({ provider: 'telegram', telegramToken: '1:ABC', telegramChat: '42', ...over });
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 7), Buffer.from([0xff, 0xd9])]);

function mkForwarder(opts = {}) {
  const calls = [];
  const http = async (u, o) => {
    const s = String(u);
    const body = o && o.body;
    const kind = s.includes('hdslb') ? 'cover' : s.includes('sendPhoto') ? (Buffer.isBuffer(body) ? 'photo-upload' : 'photo-url') : 'text';
    calls.push(kind);
    if (kind === 'cover') return opts.noBytes ? { ok: false, status: 403, body: null } : { ok: true, status: 200, body: JPG, headers: { 'content-type': 'image/jpeg' } };
    if (opts.rejectUrlPhoto && kind === 'photo-url') return { ok: false, status: 400, text: '{"ok":false,"description":"Failed to get HTTP URL content"}' };
    if (opts.alsoRejectUpload && kind === 'photo-upload') return { ok: false, status: 400, text: '{"ok":false,"description":"PNG stickers must be between 1 and 512KB"}' };
    // Telegram answers 200 with ok:false for some failures - that is not a success
    if (opts.lieOk && kind === 'photo-url') return { ok: true, status: 200, text: '{"ok":false,"description":"web page size is too big"}' };
    return { ok: true, status: 200, text: '{"ok":true}' };
  };
  const log = [];
  const f = new Forwarder({ getSettings: () => ({ forward: { enabled: true, ...fwd(opts.cfg) } }), http, log: (m) => log.push(m) });
  return { f, calls, log };
}

test('a cover image becomes an inline photo, never a 封面： url line', () => {
  const { f, calls } = mkForwarder();
  return f.send(msg()).then((r) => {
    assert.equal(r.ok, true);
    assert.equal(calls[0], 'photo-url', 'sendPhoto is attempted first');
    const body = JSON.parse(
      telegramRequests(fwd(), msg())[0].body
    );
    assert.equal(body.photo, 'https://i0.hdslb.com/bfs/live/new_room_cover/19cb.jpg');
    assert.match(body.caption, /小小桃纸/, 'the card caption is reused, not the bare title');
    assert.doesNotMatch(body.caption, /封面：/);
    assert.equal(body.parse_mode, 'HTML');
  });
});

test('text fallback keeps previews on and the link bare', () => {
  const reqs = telegramRequests(fwd(), msg());
  const text = JSON.parse(reqs[reqs.length - 1].body);
  assert.deepEqual(text.link_preview_options, { is_disabled: false, prefer_small_media: false });
  assert.match(text.text, /\nhttps:\/\/live\.bilibili\.com\/22725943$/, 'url sits alone on the last line');
  assert.doesNotMatch(text.text, /链接：https/, 'the 链接： prefix used to suppress the preview card');
  assert.equal(config.DEFAULTS.forward.telegramNoPreview, false, 'previews default to on now');
});

test('legacy text-only Telegram settings retain link delivery after normalization', () => {
  const old = config.normalize({ forward: { telegramPhoto: false } });
  assert.equal(old.forward.telegramPhoto, false);
  assert.equal(old.forward.telegramLink, true);
  assert.equal(config.normalize({ forward: { telegramPhoto: false, telegramLink: false } }).forward.telegramLink, false);
  assert.equal(config.normalize({}).forward.telegramLink, false);
});

test('no image -> one plain message, still with the card and preview', () => {
  const m = msg();
  m.images = [];
  const reqs = telegramRequests(fwd(), m);
  assert.equal(reqs.length, 1);
  assert.match(reqs[0].url, /sendMessage$/);
});

test('when Telegram cannot fetch the CDN url, the bytes are uploaded instead', async () => {
  const { f, calls, log } = mkForwarder({ rejectUrlPhoto: true });
  const r = await f.send(msg());
  assert.deepEqual(calls, ['photo-url', 'cover', 'photo-upload']);
  assert.equal(r.ok, true);
  assert.ok(log.some((x) => /photo rejected/.test(x)), 'the downgrade is logged');
});

test('a 200 response carrying ok:false is not counted as delivered', async () => {
  const { f, calls } = mkForwarder({ lieOk: true, noBytes: true });
  const r = await f.send(msg());
  assert.equal(r.ok, true, 'recovered through the text fallback');
  assert.equal(r.mode, 'text');
  assert.equal(calls[calls.length - 1], 'text');
});

test('if every image route fails the alert still goes out as text', async () => {
  const { f, calls } = mkForwarder({ rejectUrlPhoto: true, alsoRejectUpload: true, noBytes: true });
  const r = await f.send(msg());
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'text');
  assert.equal(calls.filter((c) => c === 'photo-upload').length, 0, 'no upload attempted without bytes');
});

test('fetchBytes refuses anything that is not a real image', async () => {
  const mk = (body, ctype) => new Forwarder({ getSettings: () => ({ forward: { enabled: true, ...fwd() } }), http: async () => ({ ok: true, status: 200, body, headers: { 'content-type': ctype } }), log: () => {} });
  const jpeg = await mk(JPG, 'image/jpeg').fetchBytes('https://x/a.jpg');
  assert.equal(jpeg.type, 'image/jpeg');
  assert.equal(jpeg.buffer.byteLength, JPG.byteLength, 'the sniff window must not truncate the payload');
  assert.equal(await mk(Buffer.from('<html>' + 'a'.repeat(3000) + '</html>'), 'text/html').fetchBytes('https://x/e'), null, 'an error page is not an image');
  assert.equal(await mk(Buffer.alloc(400, 1), 'image/png').fetchBytes('https://x/tiny'), null, 'a stub too small to be the real cover is dropped');
  assert.equal(await mk(null, 'image/png').fetchBytes('https://x/none'), null);
});

test('other providers keep their payload shape', () => {
  const n = buildRequest({ provider: 'ntfy', server: 'https://ntfy.sh', topic: 't' }, msg());
  assert.equal(n.url, 'https://ntfy.sh/t');
  const t = buildRequest(fwd(), msg());
  assert.match(t.url, /sendPhoto/, 'buildRequest hands back the preferred attempt');
});

test('Telegram forwarding generates cards for live alerts without requiring a cover', async () => {
  const calls = [];
  let input;
  const f = new Forwarder({
    getSettings: () => ({ forward: { enabled: true, ...fwd() } }),
    renderCard: async (fields) => { input = fields; return { buffer: Uint8Array.from([137, 80]), type: 'image/png' }; },
    http: async (url, opts) => {
      calls.push({ url, ...opts });
      return { ok: true, status: 200, text: '{"ok":true}' };
    },
    log: () => {},
  });
  const item = { ...msg(), images: [], urgent: true };
  const res = await f.send(item);
  assert.equal(res.mode, 'card');
  assert.equal(input.text, item.text);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /sendPhoto$/);
  assert.match(calls[0].body.toString('utf8'), /【已下播】 小小桃纸\nhttps:\/\/live\.bilibili\.com\/22725943/);
  assert.doesNotMatch(calls[0].body.toString('utf8'), /今天唱完/);
  assert.equal(f.stats.sent, 1);
});

test('Telegram forwarding preserves post time and its approximation flag for the card', async () => {
  const { cardFields } = require('../src/core/telegramCard');
  const { fmtCN } = require('../src/core/timefmt');
  const ts = Date.now() - 86400000;
  let card;
  const f = new Forwarder({
    getSettings: () => ({ forward: { enabled: true, ...fwd() } }),
    renderCard: async (fields) => { card = cardFields(fields); return { buffer: Uint8Array.from([137, 80]), type: 'image/png' }; },
    http: async () => ({ ok: true, status: 200, json: { ok: true } }),
    log: () => {},
  });
  const result = await f.send({ ...msg(), kind: 'post', source: 'youtube', images: [], ts,
    extra: { tsApprox: true }, urgent: true });
  assert.equal(result.ok, true);
  assert.equal(card.footer[0], `发布时间：≈${fmtCN(ts)}`);
  assert.equal(card.source, 'YouTube');
});

test('Telegram forwarding includes Bilibili emoji images in the rendered card', async () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
  let input;
  const f = new Forwarder({
    getSettings: () => ({ forward: { enabled: true, ...fwd() } }),
    renderCard: async (fields) => { input = fields; return { buffer: png, type: 'image/png' }; },
    http: async (url) => url.includes('/emote/')
      ? { ok: true, status: 200, body: png, headers: { 'content-type': 'image/png' } }
      : { ok: true, status: 200, json: { ok: true } },
    log: () => {},
  });
  const result = await f.send({ ...msg(), images: [], source: 'bilibiliDynamic', kind: 'post', urgent: true,
    text: 'Hello [smile]', extra: { emojis: [{ text: '[smile]', url: 'https://i0.hdslb.com/bfs/emote/smile.png' }] } });
  assert.equal(result.ok, true);
  assert.equal(input.emojiData[0].text, '[smile]');
  assert.equal(input.emojiData[0].dataUrl, 'data:image/png;base64,iVBORw==');
});

test('Telegram forwarding sends only a link message when selected, even without a renderer', async () => {
  const calls = [];
  const f = new Forwarder({
    getSettings: () => ({ forward: { enabled: true, ...fwd({ telegramPhoto: false, telegramLink: true }) } }),
    http: async (url, opts) => { calls.push({ url, ...opts }); return { ok: true, status: 200, json: { ok: true } }; },
    log: () => {},
  });
  const res = await f.send({ ...msg(), urgent: true });
  assert.equal(res.mode, 'text');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /sendMessage$/);
  const body = JSON.parse(calls[0].body);
  assert.match(body.text, /已下播.*小小桃纸/);
  assert.match(body.text, /https:\/\/live\.bilibili\.com\/22725943/);
  assert.equal(body.disable_web_page_preview, false);
  assert.equal(body.disable_notification, false);
});

test('disabling Telegram photos keeps the text-only forwarding option', async () => {
  let renders = 0;
  const calls = [];
  const f = new Forwarder({
    getSettings: () => ({ forward: { enabled: true, ...fwd({ telegramPhoto: false }) } }),
    renderCard: async () => { renders++; },
    http: async (url, opts) => { calls.push({ url, ...opts }); return { ok: true, status: 200, text: '{"ok":true}' }; },
    log: () => {},
  });
  const res = await f.send({ ...msg(), urgent: true });
  assert.equal(res.mode, 'text');
  assert.equal(renders, 0);
  assert.match(calls[0].url, /sendMessage$/);
});
