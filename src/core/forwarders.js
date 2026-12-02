'use strict';
/**
 * Outbound alert forwarders — this is how an Android phone (or a watch, or a
 * second machine) gets the same notifications the desktop app shows, while the
 * desktop keeps doing the polling / anti-bot work.
 *
 * verified provider contracts:
 *   ntfy      POST https://ntfy.sh/<topic>   text body, X-Priority/X-Tags/X-Click
 *                                           (self-hosted: set server)
 *   telegram  POST https://api.telegram.org/bot<token>/sendMessage
 *   pushover  POST https://api.pushover.net/1/messages.json
 *   webhook   POST <url>  JSON {source,event,title,text,url,ts,...}
 *
 * Every forwarder is best-effort: 1 retry, never throws into the monitor loop.
 *
 * ntfy is the recommended Android path: install the ntfy app (Play Store or
 * F-Droid), subscribe to the same topic you type here, done — no accounts,
 * no tokens, and it also works with a self-hosted server.
 */
const PROVIDERS = ['ntfy', 'telegram', 'pushover', 'webhook'];

/**
 * HTTP header values must be a ByteString (latin-1): a CJK or emoji title would
 * make fetch throw. ntfy decodes RFC 2047 encoded-words, so non-ASCII is sent
 * base64-encoded and still shows up correctly on the phone.
 */
function b64utf8(s) {
  if (typeof Buffer !== 'undefined') return Buffer.from(s, 'utf8').toString('base64');
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
function asciiSafeHeader(v) {
  const s = String(v == null ? '' : v);
  if (/^[\x20-\xFF]*$/.test(s)) return s;
  return '=?UTF-8?B?' + b64utf8(s).replace(/\s+/g, '') + '?=';
}

/**
 * Telegram alert shape for the forward path.
 *
 * This used to be a plain `sendMessage` with `链接：<url>` and `封面：<url>` lines, i.e. the
 * image was a link you had to tap and, because previews were on by default off, nothing
 * showed at all. It now uses the same card as the bot path (core/telegram.js) and prefers
 * a real photo: [0] is the attempt to make, `fallback` is what to do if Telegram refuses it
 * (usually because the CDN blocked the bot's fetcher).
 */
/** multipart upload of the cover, for CDNs that refuse Telegram's fetcher (hdslb does) */
function telegramUploadRequest(fwd, msg, blob) {
  const { alertCaption, multipartBody } = require('./telegram');
  const caption = String(alertCaption(msg) || msg.title || '').slice(0, 1000);
  const form = multipartBody({ chat_id: fwd.telegramChat, caption, parse_mode: 'HTML', disable_notification: msg.silent ? 'true' : undefined }, { field: 'photo', name: 'cover.jpg', type: blob.type || 'image/jpeg', buffer: blob.buffer });
  return { url: `https://api.telegram.org/bot${fwd.telegramToken}/sendPhoto`, method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${form.boundary}` }, body: form.body };
}

function telegramRequests(fwd, msg) {
  const { alertCaption } = require('./telegram');
  const token = fwd.telegramToken;
  const base = `https://api.telegram.org/bot${token}`;
  const head = { 'content-type': 'application/json' };
  const caption = String(alertCaption(msg) || msg.title || '').slice(0, 1000);
  // telegramPhoto/telegramPreview are the current (positive) switches; telegramNoPreview is
  // the old negative key and still works for existing configs, so nobody loses a setting
  const noPreview = fwd.telegramPreview === false || (fwd.telegramPreview === undefined && !!fwd.telegramNoPreview);
  const wantPhoto = fwd.telegramPhoto !== false;
  const img = wantPhoto ? (msg.images || []).find((u) => /^https?:\/\//i.test(String(u || ''))) : '';
  const silent = !!msg.silent;
  const out = [];
  if (img) {
    // sendPhoto shows the picture inline; the caption still ends with the page link so the
    // alert is tappable. A photo message has no separate site-preview card in Telegram, so
    // disabling that flag here only stops Telegram guessing a second preview.
    out.push({
      url: `${base}/sendPhoto`,
      method: 'POST',
      headers: head,
      body: JSON.stringify({ chat_id: fwd.telegramChat, photo: String(img), caption, parse_mode: 'HTML', disable_notification: silent, disable_web_page_preview: true }),
    });
  }
  out.push({
    url: `${base}/sendMessage`,
    needsUpload: img ? String(img) : '',
    method: 'POST',
    headers: head,
    // remember where the picture was so the upload variant can be built at send time
    photoUrl: img ? String(img) : '',
    fallbackOf: img ? 'photo' : undefined,
    body: JSON.stringify({
      chat_id: fwd.telegramChat,
      text: caption,
      parse_mode: 'HTML',
      disable_notification: silent,
      // alertCaption puts the page url on its own last line, which is what Telegram reads
      // for the site card; previews stay on unless the user turned them off
      link_preview_options: { is_disabled: noPreview, prefer_small_media: false },
    }),
  });
  return out;
}

/** body/headers for one provider */
function buildRequest(fwd, msg) {
  const prio = msg.urgent ? (fwd.provider === 'ntfy' ? 'high' : '1') : '3';
  switch (fwd.provider) {
    case 'ntfy': {
      const topic = (fwd.topic || 'CHANGE-ME').trim();
      const server = (fwd.server || 'https://ntfy.sh').replace(/\/$/, '');
      const headers = {
        // header values must be latin-1, so non-ASCII goes through an encoded-word
        title: asciiSafeHeader(msg.title.slice(0, 120)),
        priority: String(msg.urgent ? (fwd.ntfyUrgentPriority || 4) : (fwd.ntfyPriority || 3)),
        tags: msg.urgent ? 'rotating_light' : 'bell',
      };
      if (msg.url) headers.click = asciiSafeHeader(msg.url);
      if (fwd.ntfyToken) headers.authorization = 'Bearer ' + fwd.ntfyToken;
      return { url: `${server}/${topic}`, method: 'POST', headers, body: msg.text.slice(0, 3800) };
    }
    case 'telegram':
      return telegramRequests(fwd, msg)[0];
    case 'pushover':
      return {
        url: 'https://api.pushover.net/1/messages.json',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: fwd.pushoverApp,
          user: fwd.pushoverUser,
          title: msg.title.slice(0, 250),
          message: msg.text.slice(0, 1024),
          url: msg.url || undefined,
          priority: msg.urgent ? 1 : 0,
          sound: msg.urgent ? 'siren' : undefined,
        }),
      };
    case 'webhook':
    default:
      return {
        url: fwd.webhookUrl,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(fwd.webhookToken ? { 'x-hook-token': fwd.webhookToken } : {}),
        },
        body: JSON.stringify({
          event: msg.kind,
          source: msg.source,
          talent: msg.talent || null,
          account: msg.accountLabel,
          title: msg.title,
          text: msg.text,
          url: msg.url,
          ts: msg.ts,
          urgent: !!msg.urgent,
          metrics: msg.metrics || {},
        }),
      };
  }
}

class Forwarder {
  constructor({ getSettings, http, log, renderCard }) {
    this.getSettings = getSettings;
    this.http = http || require('./util').http;
    this.log = log || (() => {});
    this.renderCard = renderCard;
    this.stats = { sent: 0, failed: 0, dropped: 0, lastAt: 0, lastError: '', lastStatus: 0 };
    this.slots = []; // timestamps of recent non-urgent sends
  }

  get enabled() {
    const f = this.getSettings().forward || {};
    return !!f.enabled && !!f.provider && PROVIDERS.includes(f.provider);
  }

  /** per-kind switches, independent of the desktop popup settings */
  wants(msg) {
    const f = this.getSettings().forward;
    if (String(msg.kind).startsWith('live') || msg.live) return f.sendLive !== false;
    if (msg.kind === 'video') return f.sendVideos !== false;
    return f.sendPosts !== false;
  }

  /**
   * Download an alert image as bytes through the same http layer (proxy aware). Returns
   * null when that layer cannot hand back a body - a text alert is then the answer.
   * Magic-byte sniffing matters: an HTML error page uploaded as photo is a hard 400.
   */
  async fetchBytes(url) {
    try {
      const res = await this.http(url, { method: 'GET', raw: true, retries: 0, timeoutMs: 12000, headers: { 'accept-language': 'ja,zh,en' } });
      if (!res || !res.ok || !res.body) return null;
      const buf = Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body);
      const len = buf.length || buf.byteLength || 0;
      if (len < 1200 || len > 4800000) return null;
      // buf.buffer can be a shared pool, so reading from offset 0 would sniff the wrong
      // bytes (and reject a valid cover); always window by byteOffset/byteLength
      const h = new Uint8Array(buf.buffer, buf.byteOffset || 0, Math.min(buf.byteLength, 12));
      const type = h[0] === 0x89 && h[1] === 0x50 ? 'image/png' : h[0] === 0x47 && h[1] === 0x49 ? 'image/gif' : h[8] === 0x57 && h[9] === 0x45 ? 'image/webp' : h[0] === 0xff && h[1] === 0xd8 ? 'image/jpeg' : '';
      if (!type) return null;
      return { buffer: buf, type };
    } catch {
      return null;
    }
  }

  /** forward one item; resolves to {ok, status?, error?} */
  async send(msg) {
    const f = this.getSettings().forward;
    const configured = { ntfy: !!f.topic, telegram: !!(f.telegramToken && f.telegramChat), pushover: !!(f.pushoverApp && f.pushoverUser), webhook: !!f.webhookUrl };
    if (!this.enabled) return { ok: false, skipped: 'disabled' };
    if (!configured[f.provider]) return { ok: false, skipped: f.provider + ' not configured' };
    // rate limit ordinary posts so a chatty account cannot spam the phone;
    // live-start / keyword hits (urgent) always pass
    if (!msg.urgent) {
      const max = Math.max(1, Number(f.maxPerMinute) || 8);
      const cut = Date.now() - 60000;
      this.slots = this.slots.filter((t) => t > cut);
      if (this.slots.length >= max) {
        this.stats.dropped++;
        return { ok: false, skipped: `rate limit (${max}/min)` };
      }
      this.slots.push(Date.now());
    }
    if (!this.wants(msg)) return { ok: false, skipped: 'filtered' };
    if (f.provider === 'telegram' &&
        (this.renderCard && (f.telegramPhoto !== false || f.telegramLink !== undefined) || f.telegramLink === true)) {
      const { TelegramBot } = require('./telegram');
      const bot = new TelegramBot({
        http: this.http,
        getConfig: () => ({ forward: f, telegram: {} }),
        log: this.log,
        renderCard: this.renderCard,
      });
      const res = await bot.sendAlert(msg);
      this.stats.lastAt = Date.now();
      this.stats.lastStatus = res.status || bot.stats.lastStatus || 0;
      if (res.ok) this.stats.sent++;
      else {
        this.stats.failed++;
        this.stats.lastError = res.error || 'telegram 通知发送失败';
      }
      return res;
    }
    if (f.provider === 'telegram' && f.telegramPhoto !== false && !this.renderCard && !this.cardUnavailableLogged) {
      this.log('telegram: image cards are unavailable in this runtime; using the legacy notification format');
      this.cardUnavailableLogged = true;
    }
    const ladder = f.provider === 'telegram' ? telegramRequests(f, msg) : [buildRequest(f, msg)];
    const req = ladder[0];
    if (!req.url || !/^https?:\/\//i.test(req.url)) {
      this.stats.lastError = 'bad forward url';
      return { ok: false, error: this.stats.lastError };
    }
    const attempt = async (r) => {
      const res = await this.http(r.url, { method: r.method, headers: r.headers, body: r.body, retries: 1, timeoutMs: 12000 });
      this.stats.lastStatus = res.status;
      this.stats.lastAt = Date.now();
      const payload = (() => {
        try {
          return JSON.parse(res.text || '{}');
        } catch {
          return {};
        }
      })();
      return { ok: !!res.ok && payload.ok !== false, status: res.status, error: String((payload && payload.description) || res.text || `HTTP ${res.status}`).slice(0, 120), sent: !!res.ok };
    };
    try {
      for (let i = 0; i < ladder.length; i++) {
        let r = ladder[i];
        if (r.needsUpload) {
          // pull the cover ourselves; if the http layer cannot give bytes, stop trying images
          const blob = await this.fetchBytes(r.needsUpload);
          if (!blob) {
            this.log('telegram: could not download cover bytes; sending text with a preview');
            r = ladder[ladder.length - 1];
          } else r = telegramUploadRequest(f, msg, blob);
        }
        const res = await attempt(r);
        if (res.ok) {
          this.stats.sent++;
          return { ok: true, status: res.status, mode: r.url.includes('sendPhoto') ? 'photo' : 'text' };
        }
        // a refused photo (CDN 403/timeout) is worth one more try as text; a bad token is not
        const terminal = /unauthorized|forbidden|chat not found|bad request: chat_id/i.test(res.error);
        if (terminal || i === ladder.length - 1) {
          this.stats.failed++;
          this.stats.lastError = res.error;
          this.log(`Forwarding failed (${f.provider}): ${res.error}`);
          return { ok: false, status: res.status, error: res.error };
        }
        this.log(`telegram: photo rejected (${res.error.slice(0, 60)}); sending text with a preview`);
      }
      return { ok: false, error: 'unreachable' };
    } catch (e) {
      this.stats.failed++;
      this.stats.lastError = e.message;
      this.log(`Forwarding unreachable (${f.provider}): ${e.message}`);
      return { ok: false, error: e.message };
    }
  }
}

module.exports = { Forwarder, buildRequest, telegramRequests, PROVIDERS };
