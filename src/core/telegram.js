'use strict';
/**
 * Telegram bot: notification delivery *and* a command channel back into the
 * monitor, so a phone conversation can drive 检查更新 / 强制同步.
 *
 * Deliberately Electron-free (injected `http`, `getConfig`, `hooks`) so it is
 * unit-testable against a fake transport — the same pattern qqGateway uses.
 *
 * Credentials are NOT duplicated here: the token/chat come from
 * `forward.telegramToken` / `forward.telegramChat`, which the existing push
 * forwarder already uses. `telegram.*` only configures the bot behaviour.
 *
 * Bot API notes that shaped this code (verified against the API contract):
 *  - sendMessage hard-caps `text` at 4096 chars, so long alerts are split;
 *  - rate limits arrive as HTTP 429 with `parameters.retry_after` seconds;
 *  - failures come back as `{ok:false, description}` (401 bad token, 400 bad
 *    chat id) and MUST NOT be reported as a successful send;
 *  - getUpdates long polling uses `timeout` and an `offset` = last update_id+1,
 *    which has to survive restarts or the bot replays old commands.
 */
const LIMIT = 4096;
// photo captions are capped far tighter than plain messages
const CAPTION_LIMIT = 1024;

/** HTML is the only parse mode worth using: it needs escaping, not re-writing. */
function escHTML(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * The Bot API renders basic-group ids as -<peerId> and the SAME chat after it is
 * upgraded as -100<peerId>, so "group chat was upgraded to a supergroup chat" is
 * repairable without waiting for a getUpdates event that has already expired
 * (those service messages only live in the 24 h update window).
 * Returns '' when the value is not a legacy group id (already -100…, or not numeric).
 */
function migratedChatId(id) {
  const v = String(id == null ? '' : id).trim();
  // an id that already carries the -100 prefix must never be prefixed a second time
  if (/^-100\d+$/.test(v)) return '';
  // legacy basic-group ids are short and negative; user ids are positive, channels are
  // already rendered with the prefix, so anything else is left alone
  const m = v.match(/^-(\d{4,11})$/);
  if (!m) return '';
  return `-100${m[1]}`;
}

/** Split into <=limit chunks, preferring newline boundaries, never mid-word-run. */
function splitText(text, limit = LIMIT) {
  const out = [];
  let rest = String(text || '');
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit);
    if (cut < limit * 0.5) cut = limit;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  if (rest) out.push(rest);
  return out;
}

/** human event label per item kind, so a card reads like 「直播开播」 not 「🔴 B站直播间 123」 */
function eventLabel(f) {
  const k = String(f.kind || '');
  if (k === 'live_start') return '直播开播';
  if (k === 'live_end') return '已下播';
  if (k === 'live_update') return '直播信息更新';
  if (k === 'live_upcoming') return '直播预告';
  if (k === 'video') return '新视频';
  if (k === 'post' && f.source === 'youtube') return '社区动态';
  if (f.source === 'twitter') return '新推文';
  if (f.source === 'bilibiliDynamic') return '新动态';
  if (f.source === 'missevan') return '猫耳更新';
  if (f.source === 'qq') return 'QQ 消息';
  return '新内容';
}

/** where it happened, phrased per platform, so the room/handle is always visible */
function placeLabel(f) {
  const src = String(f.source || '');
  const room = String(f.roomId || f.accountId || '').trim();
  if (src === 'bilibiliLive') return room ? `B站 · 房间 ${room}` : 'B站直播';
  if (src === 'bilibiliDynamic') return 'B站动态';
  if (src === 'youtube') return f.handle ? `YouTube · ${f.handle}` : 'YouTube';
  if (src === 'twitch') return f.accountId ? `Twitch · @${f.accountId}` : 'Twitch';
  if (src === 'twitter') return f.handle ? `X · @${String(f.handle).replace(/^@/, '')}` : 'X';
  if (src === 'missevan') return room ? `猫耳FM · 房间 ${room}` : '猫耳FM';
  if (src === 'qq') return 'QQ 频道';
  return src || '';
}

/** last numeric id in a live url, used only when no explicit room was passed */
function roomFromUrl(url) {
  const m = String(url || '').match(/(?:live\.bilibili\.com|fm\.missevan\.com\/live)\/(\d+)/);
  return m ? m[1] : '';
}

function previewableAlertUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    return /^https?:$/.test(url.protocol);
  } catch {
    return false;
  }
}

/**
 * Compact but complete alert card. Telegram gives us one image plus a caption, so the
 * caption is laid out as: event / WHO (bold) / where / what / when / link.
 *
 * The person's name must never be blank: an unnamed notification is useless when several
 * streamers are monitored, so every field has a fallback that still identifies the source.
 */
function alertCaption(f = {}) {
  const hm = (t) => {
    const d = new Date(Number(t));
    return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  const span = (m) => (m >= 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${m} 分`);

  // Callers may omit `kind`; infer it so an alert can never come out nameless or
  // event-less (a bare "🔔 …" told the user nothing about who/what happened).
  const inferred =
    f.kind ||
    (f.endTs || f.durationMin || f.endApprox || f.endUnknown || /下播|结束/.test(String(f.title || ''))
      ? 'live_end'
      : /开播|live/i.test(String(f.title || ''))
      ? 'live_start'
      : '');
  const ff = { ...f, kind: inferred };
  const name = String(f.name || f.accountLabel || '').split(' · ')[0].trim() || String(f.author || '').trim() || roomFromUrl(f.url) || placeLabel(ff) || '未知账号';
  const place = String(f.place || placeLabel(ff)).trim();
  const evt = String(f.event || eventLabel(ff)).trim();
  const title = String(f.title || '').trim();
  // the item title is often the stream/post title; adapters also set a generic title like
  // 「🔴 B站开播了！」 which would duplicate the event line - keep only useful text
  // Adapters often set a generic title (「🔴 B站开播了！」/「图片动态」) that only restates the
  // event line, while the real stream/post title sits in text. Prefer real content.
  const GENERIC = /^[\s\p{So}\p{Sc}\p{Cs}]*(B站|YouTube|Twitch|猫耳)?\s*(直播|小站)?(开播了?|已?下播|结束|信息?更新|图片动态|动态|图文|视频)?[！!。]?$/u;
  const GENERIC_WORDS = /^(图片动态|动态|图文|视频|转发|开播提醒|直播预约|B站开播了|B站直播结束|YouTube 开播了|猫耳开播)$/u;
  const isGenericTitle = !title || GENERIC.test(title) || GENERIC_WORDS.test(title.trim());
  const body = String(f.text || '').trim();
  // bounded so a long post can never turn the caption back into the wall it was before
  const what = (isGenericTitle ? body : body && !body.includes(title) ? `${title}——${body}` : title).replace(/\s+/g, ' ').trim().slice(0, 140);
  const extra = String(f.note || '').trim();

  const lines = [];
  lines.push(`${f.emoji || '🔔'} ${escHTML(evt)} <b>${escHTML(name)}</b>`);
  if (place && place !== name) lines.push(escHTML(place));
  if (what && what !== name) lines.push(escHTML(what));
  if (extra) lines.push(escHTML(extra.slice(0, 160)));

  /* time line */
  const start = Number(f.startTs) || 0;
  const endTs = Number(f.endTs) || 0;
  const times = [];
  if (ff.kind === 'live_upcoming') {
    const scheduled = Number(f.scheduledStartTs || f.extra?.scheduledStartTs) || 0;
    times.push(scheduled ? `📅 预定开播 ${hm(scheduled)}` : '📅 开播时间待定');
  } else if (ff.kind === 'live_end') {
    if (f.endUnknown) times.push(start ? `🕒 开播 ${hm(start)} · 结束时间未监测到（程序当时未运行）` : '🕒 结束时间未监测到');
    else if (f.endApprox) times.push(`🕒 开播 ${hm(start)} · 最后确认直播中 ${hm(endTs)}（实际结束未监测到）`);
    else if (endTs) times.push(`🕒 ${start ? `开播 ${hm(start)}` : ''}${start ? ' - ' : ''}结束 ${hm(endTs)}`);
    // duration: prefer what the adapter measured, otherwise derive it from the stamps
    // (the user explicitly asked that 下播 always carry 直播时长)
    const mins = Number(f.durationMin) || (start && endTs ? Math.max(1, Math.round((endTs - start) / 60000)) : 0);
    if (mins) times.push(`· 本场时长 ${span(mins)}`);
  } else if (start) {
    times.push(`🕒 开播 ${hm(start)}${f.startSource === 'observed' ? '（首次检测到）' : ''}`);
    const running = Number(f.runningMin) || Math.max(1, Math.round((Date.now() - start) / 60000));
    times.push(`· 已播 ${span(running)}`);
  }
  if (times.length) lines.push(escHTML(times.join(' ')));

  if (Number(f.online) > 0) lines.push(escHTML(`🔥 ${f.online}`));
  if (f.url) lines.push(`${f.linkLabel ? escHTML(f.linkLabel) + '：' : ''}${escHTML(f.url)}`);

  let text = lines.filter(Boolean).join('\n');
  if (text.length > CAPTION_LIMIT) {
    // drop the least essential lines rather than truncating mid-name
    const slim = [lines[0], lines[1], lines[lines.length - 1]].filter(Boolean);
    text = slim.join('\n').slice(0, CAPTION_LIMIT);
  }
  return text;
}

/** Split into <=limit chunks, preferring newline boundaries, never mid-word-run. */
function splitText(text, limit = LIMIT) {
  const out = [];
  let rest = String(text || '');
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit);
    if (cut < limit * 0.5) cut = limit;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  if (rest) out.push(rest);
  return out;
}

/** tiny multipart encoder so a blocked CDN can be routed around by uploading bytes */
function multipartBody(fields, file) {
  const b = `----ywa${Date.now().toString(36)}`;
  const CRLF = '\r\n';
  const parts = [];
  for (const [k, v] of Object.entries(fields || {})) {
    if (v === undefined || v === null) continue;
    parts.push(Buffer.from(`--${b}${CRLF}content-disposition: form-data; name="${k}"${CRLF}${CRLF}${v}${CRLF}`));
  }
  if (file && file.buffer) {
    parts.push(
      Buffer.from(
        `--${b}${CRLF}content-disposition: form-data; name="${file.field || 'photo'}"; filename="${file.name || 'image.jpg'}"${CRLF}content-type: ${
          file.type || 'image/jpeg'
        }${CRLF}${CRLF}`
      )
    );
    parts.push(file.buffer);
    parts.push(Buffer.from(CRLF));
  }
  parts.push(Buffer.from(`--${b}--${CRLF}`));
  return { boundary: b, body: Buffer.concat(parts) };
}

class TelegramBot {
  constructor({ http, getConfig, state, log, hooks, renderCard, syncAware }) {
    this.http = http || require('./util').http;
    this.getConfig = getConfig || (() => ({}));
    this.state = state || {}; // persisted alongside adapter state: {offset, lastErr, ...}
    this.log = log || (() => {});
    this.hooks = hooks || {}; // {status, check, resync, latest, mute, help}
    this.renderCard = renderCard;
    this.syncAware = syncAware || (() => false);
    this.running = false;
    this.pollGeneration = 0;
    this.abort = null;
    this.monitorSessions = new Map();
    this.monitorSessionId = 0;
    this.stats = { sent: 0, failed: 0, updates: 0, commands: 0, lastAt: 0, lastError: '', lastStatus: 0, nextPollAt: 0 };
  }

  /** {token, chatId, cfg} resolved on every call so a settings edit applies at once */
  creds() {
    const s = this.getConfig() || {};
    const f = s.forward || {};
    const t = s.telegram || {};
    return {
      token: String(f.telegramToken || '').trim(),
      chatId: String(f.telegramChat || t.chatId || '').trim(),
      api: String(t.apiBase || 'https://api.telegram.org').replace(/\/+$/, ''),
      cfg: t,
    };
  }

  configured() {
    const c = this.creds();
    return !!(c.token && c.chatId);
  }

  /** one Bot API call; returns {ok, result?, error?, description?, retryAfter?} */
  async call(method, payload = {}, opts = {}) {
    const c = this.creds();
    if (!c.token) return { ok: false, error: '缺少 bot token（设置 → Telegram / 转发 里填 Bot Token）' };
    const url = `${c.api}/bot${c.token}/${method}`;
    const res = await this.http(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      retries: opts.retries === undefined ? 1 : opts.retries,
      timeoutMs: opts.timeoutMs || 15000,
    });
    this.stats.lastStatus = res.status || 0;
    this.stats.lastAt = Date.now();
    let json = res.json;
    if (!json && res.text) {
      try {
        json = JSON.parse(res.text);
      } catch {
        json = null;
      }
    }
    if (json && json.ok) return { ok: true, result: json.result, status: res.status };
    const desc = (json && json.description) || res.error || `HTTP ${res.status}`;
    // Translate the two failures users actually hit into the fix, not the API prose.
    let hint = '';
    if (/upgraded to a supergroup/i.test(desc)) hint = '（群已升级为超级群组：请在群里发一条消息，然后到设置里点「用最近会话」换用新的 -100… id）';
    else if (/chat not found/i.test(desc)) hint = '（chat_id 无效：机器人从未收到该会话的消息，先给机器人发一条 /start，群则需要把机器人拉进去）';
    else if (/Unauthorized|bot was kicked|not authorized/i.test(desc)) hint = '（token 无效或机器人已被移出该会话）';
    const retryAfter = json && json.parameters && Number(json.parameters.retry_after);
    this.stats.failed++;
    this.stats.lastError = String(desc).slice(0, 160);
    this.stats.lastHint = hint;
    return { ok: false, error: String(desc) + (hint ? ' ' + hint : ''), description: desc, retryAfter: Number.isFinite(retryAfter) ? retryAfter : 0, status: res.status };
  }

  /** sendMessage with 4096 splitting, HTML entities, and 429 retry_after respected */
  async send(text, opts = {}) {
    const c = this.creds();
    const chatId = opts.chatId || c.chatId;
    if (!chatId) return { ok: false, error: '缺少 chat_id（先在 Telegram 里给 bot 发一条消息，或填入你的 chat id）' };
    // two flavours: caller gives plain text (alerts) and we escape it, or caller
    // gives markup whose data fields are already escaped (command replies). Without
    // this split, <a href=...> in a reply would arrive as literal text.
    let body = opts.rawHtml ? String(text) : opts.parse === false ? String(text) : escHTML(text);
    if (opts.link && !String(text).includes(opts.link)) body += `\n${opts.link}`;
    const parts = splitText(body);
    let last = { ok: true };
    for (let i = 0; i < parts.length; i++) {
      const payload = {
        chat_id: chatId,
        text: parts[i],
        disable_web_page_preview: opts.preview === undefined ? !!c.cfg.noPreview : opts.preview === false,
        disable_notification: !!opts.silent,
      };
      if (opts.parse !== false) payload.parse_mode = 'HTML';
      if (opts.markdown) payload.parse_mode = 'MarkdownV2';
      if (opts.replyMarkup && i === parts.length - 1) payload.reply_markup = opts.replyMarkup;
      last = await this.call('sendMessage', payload, { timeoutMs: 15000 });
      if (!last.ok && /upgraded to a supergroup/i.test(String(last.description || last.error || ''))) {
        const next = migratedChatId(chatId);
        if (next && next !== String(chatId)) {
          const again = await this.call('sendMessage', { ...payload, chat_id: next }, { timeoutMs: 15000, retries: 0 });
          if (again.ok) {
            this.state.chatAliases = this.state.chatAliases || {};
            this.state.chatAliases[String(chatId)] = next;
            this.state.lastGroupId = next;
            this.log(`telegram: chat ${chatId} upgraded to a supergroup; automatically switched to ${next}`);
            try {
              if (this.hooks.setChatId) await this.hooks.setChatId(next);
            } catch (e) {
              this.log(`telegram: failed to save the new chat_id: ${e.message}`, 'error');
            }
            return { ok: true, chunks: parts.length, migratedTo: next };
          }
          return { ...again, note: `旧 id ${chatId} 与新 id ${next} 都无法发送，请让机器人在群里收到一条 /chatid 指令后重取` , attempted: [String(chatId), next] };
        }
      }
      if (!last.ok && last.retryAfter) {
        // Telegram asks us to wait; a single bounded nap beats hammering and getting banned
        await new Promise((r) => setTimeout(r, Math.min(10000, (last.retryAfter + 1) * 1000)));
        last = await this.call('sendMessage', payload, { timeoutMs: 15000, retries: 0 });
      }
      if (!last.ok) return { ...last, chunks: parts.length, sentBefore: i };
      this.stats.sent++;
      if (parts.length > 1) await new Promise((r) => setTimeout(r, 350)); // stay under 1 msg/s
    }
    return { ok: true, chunks: parts.length };
  }

  async sendAlert(fields = {}, opts = {}) {
    const c = this.creds();
    const chatId = opts.chatId || c.chatId;
    if (!chatId) return { ok: false, error: '缺少 chat_id' };
    const forward = (this.getConfig() || {}).forward || {};
    const wantImage = forward.telegramPhoto !== false;
    const wantLink = forward.telegramLink === true || (forward.telegramLink === undefined && !wantImage);
    if (!wantImage && !wantLink) {
      const error = '请至少开启 Telegram 图片卡片或链接消息';
      this.log(`telegram: ${error}`);
      return { ok: false, error };
    }
    let image;
    if (wantImage) image = await this.sendImageAlert(fields, opts);
    if (!wantLink) return image;
    const link = String(fields.url || '').trim();
    let linkResult;
    if (!previewableAlertUrl(link)) {
      linkResult = { ok: false, error: '通知没有有效的 HTTP 链接' };
    } else {
      const { shortCaption } = require('./telegramCard');
      const text = `${shortCaption({ ...fields, url: '' })}\n${link}`;
      if (text.length > LIMIT) {
        linkResult = { ok: false, error: '链接过长，无法发送链接消息' };
      } else {
        try {
          const target = (this.state.chatAliases || {})[String(chatId)] || chatId;
          const preview = forward.telegramPreview === undefined ? !forward.telegramNoPreview : forward.telegramPreview !== false;
          linkResult = await this.send(text, { chatId: target, preview, parse: false,
            silent: !!fields.silent || !!opts.silent || !!(image && image.ok) });
        } catch (e) {
          linkResult = { ok: false, error: e.message };
        }
      }
    }
    if (!linkResult.ok) this.log(`telegram: 链接消息发送失败：${linkResult.error}`);
    if (!wantImage) return { ...linkResult, mode: 'text' };
    const errors = [image && !image.ok && `图片：${image.error}`, !linkResult.ok && `链接：${linkResult.error}`].filter(Boolean);
    return { ok: errors.length === 0, mode: 'both', image, link: linkResult,
      ...(errors.length ? { error: errors.join('；'), partial: !!(image?.ok || linkResult.ok) } : {}) };
  }

  /** Send a generated card when the host supplies a renderer, otherwise use the legacy alert. */
  async sendImageAlert(fields = {}, opts = {}) {
    const c = this.creds();
    const chatId = opts.chatId || c.chatId;
    if (!chatId) return { ok: false, error: '缺少 chat_id' };
    if (this.renderCard) {
      let stage = '生成';
      try {
        const { shortCaption, imageDataUrl } = require('./telegramCard');
        let card = fields;
        const url = [fields.image, ...(fields.images || [])].find((value) => /^https?:\/\//i.test(String(value || '')));
        if (url) {
          try {
            const cover = await this.fetchImage(url, opts);
            if (!cover) throw new Error('Cover download returned no usable image');
            card = { ...card, coverDataUrl: imageDataUrl(cover) };
          } catch (e) {
            this.log(`telegram: cover unavailable; sending information card without cover: ${e.message}`);
          }
        } else if (String(fields.kind || '').startsWith('live') || fields.live) {
          this.log('telegram: live alert has no cover URL; sending information card without cover');
        }
        if (/^https?:\/\//i.test(String(fields.avatar || '')) && fields.avatar !== url) {
          try {
            const avatar = await this.fetchImage(fields.avatar, { ...opts, minImageBytes: 1 });
            if (!avatar) throw new Error('Avatar download returned no usable image');
            card = { ...card, avatarDataUrl: imageDataUrl(avatar) };
          } catch (e) {
            this.log(`telegram: avatar unavailable; using initial: ${e.message}`);
          }
        }
        const emojiMap = new Map();
        const body = `${fields.title || ''}\n${fields.text || ''}`;
        for (const emoji of (Array.isArray(fields.extra?.emojis) ? fields.extra.emojis : [])) {
          if (!emoji || typeof emoji.text !== 'string' || !emoji.text || !body.includes(emoji.text)) continue;
          try {
            const parsed = new URL(emoji.url);
            if (parsed.protocol !== 'https:' || !/(^|\.)(hdslb\.com|bilibili\.com)$/i.test(parsed.hostname)) {
              this.log(`telegram: emoji unavailable; retaining text ${emoji.text}: unsupported image URL`);
              continue;
            }
            emojiMap.set(emoji.text, parsed.href);
          } catch (e) {
            this.log(`telegram: emoji unavailable; retaining text ${emoji.text}: ${e.message}`);
          }
        }
        const entries = [...emojiMap].slice(0, 32);
        if (emojiMap.size > entries.length) this.log('telegram: too many custom emojis; remaining codes stay as text');
        const downloads = new Map();
        const emojiData = [];
        for (let i = 0; i < entries.length; i += 4) {
          const batch = await Promise.all(entries.slice(i, i + 4).map(async ([text, emojiUrl]) => {
            try {
              if (!downloads.has(emojiUrl)) downloads.set(emojiUrl, this.fetchImage(emojiUrl, { ...opts, minImageBytes: 1 }));
              const blob = await downloads.get(emojiUrl);
              if (!blob || blob.buffer.length > 512000) throw new Error('image unavailable or too large');
              return { text, dataUrl: imageDataUrl(blob) };
            } catch (e) {
              this.log(`telegram: emoji unavailable; retaining text ${text}: ${e.message}`);
              return null;
            }
          }));
          emojiData.push(...batch.filter(Boolean));
        }
        if (emojiData.length) card = { ...card, emojiData };
        const image = await this.renderCard(card);
        if (image && image.coverError) this.log(`telegram: cover unavailable; sending information card without cover: ${image.coverError}`);
        if (image && image.avatarError) this.log(`telegram: avatar unavailable; using initial: ${image.avatarError}`);
        for (const error of (image && image.emojiErrors) || []) this.log(`telegram: emoji unavailable; retaining text: ${error}`);
        if (!image || !image.buffer || !image.buffer.length) throw new Error('生成的图片为空');
        const caption = shortCaption(fields);
        const silent = !!fields.silent || !!opts.silent;
        stage = '发送';
        let result = await this.uploadPhoto(chatId, caption, image, silent);
        if (!result.ok && /upgraded to a supergroup/i.test(result.error || '')) {
          const next = migratedChatId(chatId);
          if (next) {
            result = await this.uploadPhoto(next, caption, image, silent);
            if (result.ok) {
              this.state.chatAliases = this.state.chatAliases || {};
              this.state.chatAliases[String(chatId)] = next;
              this.state.lastGroupId = next;
              if (this.hooks.setChatId) {
                try { await this.hooks.setChatId(next); }
                catch (e) { this.log(`telegram: failed to save the new chat_id: ${e.message}`, 'error'); }
              }
              this.log(`telegram: chat ${chatId} upgraded to a supergroup; automatically switched to ${next}`);
            }
          }
        }
        if (!result.ok) {
          this.log(`telegram: image notification delivery failed: ${result.error}`);
          return result;
        }
        this.stats.sent++;
        return { ok: true, mode: 'card', chunks: 1, status: result.status };
      } catch (e) {
        const error = `telegram 图片通知${stage}失败：${e.message}`;
        this.stats.failed++;
        this.stats.lastError = error;
        this.log(`telegram: image notification ${stage === '生成' ? 'rendering' : 'delivery'} failed: ${e.message}`);
        return { ok: false, error };
      }
    }
    const caption = alertCaption(fields);
    const silent = !!fields.silent || !!opts.silent;
    const img = String(fields.image || '').trim();

    if (/^https?:\/\//i.test(img)) {
      const viaUrl = await this.call(
        'sendPhoto',
        { chat_id: chatId, photo: img, caption, disable_notification: silent, parse_mode: 'HTML' },
        { timeoutMs: 20000 }
      );
      if (viaUrl.ok) return { ok: true, mode: 'photo-url', chunks: 1 };
      // CDN refused Telegram, or it timed out: fetch the bytes ourselves and upload them
      const blob = await this.fetchImage(img, opts);
      if (blob) {
        const up = await this.uploadPhoto(chatId, caption, blob, silent);
        if (up.ok) return { ok: true, mode: 'photo-upload', chunks: 1 };
      } else {
        this.log(`telegram: cover download failed; falling back to text (${img.slice(0, 48)})`);
      }
    }
    const txt = await this.send(caption, { chatId, rawHtml: true, silent, parse: true });
    return txt.ok ? { ...txt, mode: 'text' } : txt;
  }

  /** download an alert image (no referer sent, so hotlink checks are satisfied) */
  async fetchImage(url, opts = {}) {
    try {
      const res = await this.http(url, { method: 'GET', raw: true, retries: 0, timeoutMs: opts.imageTimeoutMs || 12000, headers: { 'accept-language': 'ja,zh' } });
      if (!res || !res.ok || !res.body) return null;
      const buf = res.body instanceof Uint8Array ? res.body : new Uint8Array(res.body);
      const len = (buf && (buf.length || buf.byteLength)) || 0;
      if (len < (opts.minImageBytes || 1200) || len > 4800000) return null; // ignore stub pages / oversized files
      // Telegram only accepts real images; without this sniffing an HTML error page or a
      // JSON body would be uploaded as the "cover" and the whole alert would fail
      const head = new Uint8Array(buf.buffer, buf.byteOffset || 0, Math.min(buf.byteLength, 12));
      const isJpg = head[0] === 0xff && head[1] === 0xd8;
      const isPng = head[0] === 0x89 && head[1] === 0x50;
      const isGif = head[0] === 0x47 && head[1] === 0x49;
      const isWebp = head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50;
      const ctype = String((res.headers && (res.headers['content-type'] || res.headers['Content-Type'])) || '');
      const looksImage = isJpg || isPng || isGif || isWebp || /^image\//i.test(ctype);
      if (!looksImage) return null;
      const type = isPng ? 'image/png' : isGif ? 'image/gif' : isWebp ? 'image/webp' : 'image/jpeg';
      return { buffer: buf, type: /^image\//i.test(ctype) ? ctype.split(';')[0] : type };
    } catch {
      return null;
    }
  }

  /** upload the bytes ourselves. Buffer in Electron, FormData/Blob in a WebView. */
  async uploadPhoto(chatId, caption, blob, silent) {
    const c = this.creds();
    if (!c.token) return { ok: false, error: '缺少 bot token' };
    if ((typeof document !== 'undefined' || !this.renderCard) && typeof FormData === 'function') {
      try {
        const fd = new FormData();
        fd.append('chat_id', String(chatId));
        fd.append('caption', caption);
        if (silent) fd.append('disable_notification', 'true');
        const bytes = blob.buffer instanceof Uint8Array ? blob.buffer : new Uint8Array(blob.buffer);
        fd.append('photo', new Blob([bytes], { type: blob.type || 'image/jpeg' }), blob.type === 'image/png' ? 'card.png' : 'cover.jpg');
        const res = await this.http(`${c.api}/bot${c.token}/sendPhoto`, { method: 'POST', body: fd, retries: 0, timeoutMs: 25000 });
        this.stats.lastAt = Date.now();
        this.stats.lastStatus = (res && res.status) || 0;
        let json = res && res.json;
        if (!json && res && res.text) {
          try { json = JSON.parse(res.text); } catch { json = null; }
        }
        if (res && res.ok && json && json.ok) return { ok: true, status: res.status };
        this.stats.failed++;
        this.stats.lastError = String((json && json.description) || (res && res.error) || 'upload failed').slice(0, 160);
        return { ok: false, error: this.stats.lastError };
      } catch (err) {
        this.stats.failed++;
        this.stats.lastError = `上传图片失败：${err.message}`.slice(0, 120);
        return { ok: false, error: this.stats.lastError };
      }
    }
    const { boundary, body } = multipartBody(
      { chat_id: String(chatId), caption, disable_notification: silent ? 'true' : 'false' },
      { field: 'photo', name: blob.type === 'image/png' ? 'card.png' : 'cover.jpg', buffer: Buffer.from(blob.buffer), type: blob.type }
    );
    const res = await this.http(`${c.api}/bot${c.token}/sendPhoto`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body,
      retries: 0,
      timeoutMs: 25000,
    });
    this.stats.lastAt = Date.now();
    this.stats.lastStatus = res.status || 0;
    let json = res.json;
    if (!json && res.text) {
      try {
        json = JSON.parse(res.text);
      } catch {
        json = null;
      }
    }
    if (res.ok && json && json.ok) return { ok: true, status: res.status };
    this.stats.failed++;
    this.stats.lastError = String((json && json.description) || res.error || `HTTP ${res.status}`).slice(0, 160);
    return { ok: false, error: this.stats.lastError };
  }

  async getMe() {
    const r = await this.call('getMe', {}, { retries: 0, timeoutMs: 12000 });
    if (!r.ok) return r;
    const u = r.result || {};
    return { ok: true, username: u.username, firstName: u.first_name, id: u.id, canDelete: !!u.can_delete_messages };
  }

  /** the chat id this bot last saw — powers the "自动获取 chat id" button */
  rememberedChat() {
    return this.state.lastChatId || '';
  }

  /* ------------------------------ command side ----------------------------- */

  /** which chats may issue commands */
  allowed(chatId) {
    const c = this.creds();
    const list = (c.cfg.allowChats || []).map(String).filter(Boolean);
    if (list.length) return list.includes(String(chatId));
    if (c.chatId) return String(chatId) === String(c.chatId);
    // bootstrap: nothing configured yet, so answer anyone once — the UI shows the id
    // and a set chat_id / allow list closes it again
    return !!c.cfg.bootstrap !== false;
  }

  helpText() {
    return [
      '<b>やーちゃん monitor 机器人</b>',
      '',
      '/status 各平台最近检查结果',
      '/now [来源] 立刻检查更新',
      '/sync [天数] [来源] 强制同步最近 N 天（静默补档）',
      '/latest [条数] 最新内容',
      '/manage 按钮管理监控',
      '/monitors [页码] 查看监控链接',
      '/monitor_add &lt;链接&gt; 添加监控',
      '/monitor_remove &lt;链接或标识&gt; 移除单个监控',
      '/mute 30 静音 30 分钟（0 = 取消静音）',
      '/help 本说明',
      '',
      '来源可写 x / bili / yt / twitch / qq / ms 或完整 key。',
    ].join('\n');
  }

  static ALIAS = {
    x: 'twitter',
    twitter: 'twitter',
    bili: 'bilibiliDynamic',
    bilibili: 'bilibiliDynamic',
    d: 'bilibiliDynamic',
    live: 'bilibiliLive',
    yt: 'youtube',
    youtube: 'youtube',
    twitch: 'twitch',
    qq: 'qq',
    ms: 'missevan',
    missevan: 'missevan',
    all: 'all',
  };

  monitorAccessError(chatId) {
    const c = this.creds();
    if (!this.allowed(chatId)) return '未授权：这个会话不在允许列表里。';
    if (!c.chatId && !(c.cfg.allowChats || []).length) return '请先在设置中配置 Telegram chat_id 或允许列表，再管理监控。';
    if (!this.hooks.monitors) return '此运行环境未接入监控管理。';
    return '';
  }

  monitorSession(chatId, userId) {
    const key = `${chatId}:${userId}`;
    const session = this.monitorSessions.get(key);
    if (session && session.expires > Date.now()) return session;
    this.monitorSessions.delete(key);
    return null;
  }

  monitorMenu(chatId, userId) {
    for (const [key, session] of this.monitorSessions) {
      if (session.expires <= Date.now()) this.monitorSessions.delete(key);
    }
    if (this.monitorSessions.size >= 100) this.monitorSessions.delete(this.monitorSessions.keys().next().value);
    const session = { id: `${Date.now().toString(36)}${(++this.monitorSessionId).toString(36)}${Math.random().toString(36).slice(2, 8)}`, expires: Date.now() + 10 * 60000, phase: 'menu' };
    this.monitorSessions.set(`${chatId}:${userId}`, session);
    return this.monitorButtons(session, '选择操作：', [
      [{ text: '➕ 添加链接', action: 'add' }, { text: '➖ 移除监控', action: 'remove' }],
    ]);
  }

  monitorButtons(session, text, rows) {
    return {
      text,
      replyMarkup: { inline_keyboard: rows.map((row) => row.map((button) => ({
        text: button.text, callback_data: `mon:${session.id}:${button.action}`,
      }))) },
    };
  }

  monitorAddResult(result) {
    if (result.error) return `操作失败：${escHTML(result.error)}`;
    const notes = (result.notes || []).map((note) => escHTML(note)).join('\n');
    return `已${result.updated ? '更新' : '添加'}监控：${escHTML(result.row.name)}${notes ? '\n' + notes : ''}\n来源若已停用，请在应用设置中启用。`;
  }

  async handleMonitorCallback(callback) {
    const msg = callback.message;
    const chatId = msg && msg.chat ? String(msg.chat.id) : '';
    const userId = callback.from && callback.from.id != null ? String(callback.from.id) : '';
    const match = /^mon:([a-z0-9]+):([a-z]+)(?::([a-zA-Z0-9]+))?$/.exec(String(callback.data || ''));
    const session = chatId && userId ? this.monitorSession(chatId, userId) : null;
    const error = this.monitorAccessError(chatId) || (!match || !session || session.id !== match[1] ? '菜单已过期或属于其他用户，请重新发送 /manage。' : '');
    const ack = await this.call('answerCallbackQuery', { callback_query_id: callback.id, ...(error ? { text: error, show_alert: true } : {}) });
    if (!ack.ok) this.log(`telegram: callback acknowledgement failed: ${ack.error}`, 'error');
    if (error) return null;
    const action = match[2];
    const value = match[3];
    const back = [{ text: '返回', action: 'back' }, { text: '取消', action: 'cancel' }];
    if (action === 'cancel') {
      this.monitorSessions.delete(`${chatId}:${userId}`);
      return '已取消监控管理。';
    }
    if (action === 'back') return this.monitorMenu(chatId, userId);
    if (action === 'add' && session.phase === 'menu') {
      session.phase = 'add';
      return this.monitorButtons(session, '请发送一个要添加的链接。发送 /cancel 可取消。', [[{ text: '取消', action: 'cancel' }]]);
    }
    const platforms = {
      bili: { label: 'Bilibili', sources: ['bilibiliDynamic', 'bilibiliLive'] },
      twitter: { label: 'X / Twitter', sources: ['twitter'] },
      youtube: { label: 'YouTube', sources: ['youtube'] },
      twitch: { label: 'Twitch', sources: ['twitch'] },
      missevan: { label: 'MissEvan', sources: ['missevan'] },
    };
    if (action === 'remove' && session.phase === 'menu') {
      session.phase = 'platform';
      return this.monitorButtons(session, '选择平台：', [
        [{ text: 'Bilibili', action: 'platform:bili' }, { text: 'X / Twitter', action: 'platform:twitter' }],
        [{ text: 'YouTube', action: 'platform:youtube' }, { text: 'Twitch', action: 'platform:twitch' }],
        [{ text: 'MissEvan', action: 'platform:missevan' }],
        back,
      ]);
    }
    if (action === 'platform' && session.phase === 'platform' && platforms[value]) {
      session.platform = value;
      session.entries = (await this.hooks.monitors.list()).filter((entry) => platforms[value].sources.includes(entry.source));
      session.phase = 'entries';
      return this.monitorEntryPage(session, platforms[value].label, 0);
    }
    if (action === 'page' && session.phase === 'entries' && /^\d+$/.test(value || '')) {
      return this.monitorEntryPage(session, platforms[session.platform].label, Number(value));
    }
    if (action === 'select' && session.phase === 'entries' && /^\d+$/.test(value || '')) {
      const entry = session.entries[Number(value)];
      if (!entry) return '该监控项不存在，请重新发送 /manage。';
      session.selected = entry;
      session.phase = 'confirm';
      return this.monitorButtons(session, `确认移除：\n${escHTML(entry.label)}\n${escHTML(entry.link)}\n其他链接不受影响。`, [
        [{ text: '确认移除', action: 'confirm' }, { text: '取消', action: 'cancel' }],
      ]);
    }
    if (action === 'confirm' && session.phase === 'confirm') {
      const selected = session.selected;
      session.phase = 'done';
      const current = await this.hooks.monitors.list();
      if (!current.some((entry) => entry.selector === selected.selector && entry.link === selected.link)) {
        return '该监控项已更改或移除，请重新发送 /manage。';
      }
      const result = await this.hooks.monitors.remove(selected.selector);
      this.monitorSessions.delete(`${chatId}:${userId}`);
      return result.error ? `操作失败：${escHTML(result.error)}` : `已移除监控：${escHTML(result.entry.link)}\n其他链接不受影响。`;
    }
    return '操作已过期，请重新发送 /manage。';
  }

  monitorEntryPage(session, platform, page) {
    const pages = Math.max(1, Math.ceil(session.entries.length / 8));
    if (page >= pages) return '页码超出范围，请重新发送 /manage。';
    const rows = session.entries.slice(page * 8, (page + 1) * 8).map((entry, index) => {
      const kind = entry.source === 'bilibiliDynamic' ? '动态'
        : entry.source === 'bilibiliLive' ? '直播'
        : entry.source === 'missevan' ? (entry.part === 'room' ? '直播' : '主页') : '';
      return [{
        text: `${String(entry.label).slice(0, 50)}${kind ? ` (${kind})` : ''} · ${entry.link}`.slice(0, 100),
        action: `select:${page * 8 + index}`,
      }];
    });
    const navigation = [];
    if (page > 0) navigation.push({ text: '上一页', action: `page:${page - 1}` });
    if (page + 1 < pages) navigation.push({ text: '下一页', action: `page:${page + 1}` });
    if (navigation.length) rows.push(navigation);
    rows.push([{ text: '返回', action: 'back' }, { text: '取消', action: 'cancel' }]);
    return this.monitorButtons(session, `${escHTML(platform)}：${session.entries.length ? `选择要移除的账号或链接（${page + 1}/${pages}）：` : '没有可移除的监控链接。'}`, rows);
  }

  /** turn one update into a reply (never throws) */
  async handleUpdate(update) {
    if (update.callback_query) {
      try {
        return await this.handleMonitorCallback(update.callback_query);
      } catch (e) {
        this.log(`telegram monitor menu failed: ${e.message}`, 'error');
        return `监控管理失败：${escHTML(e.message)}`;
      }
    }
    const msg = update.message || update.channel_post || update.edited_message;
    if (!msg || !msg.from || msg.bot) return null; // our own echo, a callback, etc.
    const chatId = String(msg.chat ? msg.chat.id : '');
    this.state.chats = this.state.chats || [];
    if (chatId && !this.state.chats.includes(chatId)) this.state.chats.push(chatId);
    if (msg.chat && msg.chat.type !== 'private' && chatId) this.state.lastGroupId = chatId;
    // Telegram silently upgrades a group to a supergroup when history/topics/limits
    // change, and the chat id CHANGES (-100… prefix). The old id then fails every
    // sendMessage with "Bad Request: group chat was upgraded to a supergroup chat",
    // so we must follow the migration instead of letting the user guess the new one.
    if (msg.migrate_to_chat_id) {
      const from = String(msg.migrate_from_chat_id || '');
      const to = String(msg.migrate_to_chat_id);
      this.state.chatAliases = this.state.chatAliases || {};
      if (from) this.state.chatAliases[from] = to;
      this.state.lastGroupId = to;
      this.state.chats = this.state.chats || [];
      if (!this.state.chats.includes(to)) this.state.chats.push(to);
      const cur = String(this.creds().chatId || '');
      let adopted = '';
      if (from && cur && cur === from && this.hooks.setChatId) {
        try {
          await this.hooks.setChatId(to);
          adopted = '\n已自动把推送目标更新为新 id。';
          this.log(`telegram: group upgraded to a supergroup; chat_id automatically updated ${from} -> ${to}`);
        } catch (e) {
          this.log(`telegram: failed to update chat_id automatically: ${e.message}`, 'error');
        }
      }
      // an old id never resolves, so drop it from any allow list mapping
      if (from) this.state.chatAliases[to] = to;
      return `<b>这个群已升级为超级群组</b>\n新的 chat_id：<code>${escHTML(to)}</code>${from ? `\n旧 id <code>${escHTML(from)}</code> 已失效` : ''}${adopted}`;
    }
    // greeting when the bot is added to a group: the id is the thing nobody can guess
    if (Array.isArray(msg.new_chat_members) && msg.new_chat_members.some((u) => u && (u.is_bot || String(u.id) === String(this.state.botId || '')))) {
      return `机器人已加入本群 ✅\n本群 chat_id：<code>${escHTML(chatId)}</code>\n想在这里下指令：先在 BotFather 用 /setprivacy 设为 Disable，再把机器人移出本群重新添加。` + (chatId === String(this.creds().chatId || '') ? '\n推送目标已经是这个会话。' : '');
    }
    if (Array.isArray(msg.left_chat_member) || msg.left_chat_member) {
      return null; // nothing to say when people leave
    }
    const text = String(msg.text || '').trim();
    const userId = msg.from.id != null ? String(msg.from.id) : '';
    const session = userId ? this.monitorSession(chatId, userId) : null;
    if (/^\/cancel(?:@[a-z0-9_]+)?$/i.test(text) && session) {
      this.monitorSessions.delete(`${chatId}:${userId}`);
      return '已取消监控管理。';
    }
    if (update.message && session && session.phase === 'add' && !text.startsWith('/')) {
      const error = this.monitorAccessError(chatId);
      if (error) return error;
      try {
        const result = await this.hooks.monitors.add(text);
        if (!result.error) this.monitorSessions.delete(`${chatId}:${userId}`);
        return this.monitorAddResult(result);
      } catch (e) {
        this.log(`telegram monitor add failed: ${e.message}`, 'error');
        return `添加失败：${escHTML(e.message)}`;
      }
    }
    if (!text.startsWith('/') && !/^\/start/.test(text)) {
      // plain message: remember the id so 设置 can one-click it
      // record the id, but keep 最近会话 (private) and 最近群组 (group) apart: the
      // settings button fills the personal chat, and silently pointing alerts at a
      // group — or a -100 supergroup id — is how people end up with this error
      const isPrivate = !msg.chat || msg.chat.type === 'private';
      if (chatId && isPrivate) this.state.lastChatId = chatId;
      else if (chatId && !isPrivate) this.state.lastGroupId = chatId;
      if (chatId && !this.creds().chatId) {
        this.stats.updates++;
        return `已记录这个${isPrivate ? '私聊' : '群'}会话的 chat_id：<code>${escHTML(chatId)}</code>\n到「设置 → Telegram 机器人」里填入或点「用最近会话」即可开始推送。${isPrivate ? '' : '\n（群 id 会以 -100 开头；给个人推送请用私聊的 id）'}`;
      }
      return null;
    }
    // non-private chats surface as -100… ids; remember the latest for one-click setup
    if (chatId && msg.chat && msg.chat.type && msg.chat.type !== 'private' && this.state.lastGroupId !== chatId) {
      this.state.lastGroupId = chatId;
    }
    this.stats.updates++;
    if (!this.allowed(chatId)) {
      this.log(`telegram: ignored command from unauthorized chat ${chatId}`);
      return '未授权：这个会话不在允许列表里。机器人只会向已配置的 chat_id 推送。';
    }
    const [cmd, ...argsRaw] = text.slice(1).split(/\s+/);
    const args = argsRaw.filter(Boolean);
    const name = String(cmd || '').split('@')[0].toLowerCase();
    this.stats.commands++;
    try {
      switch (name) {
        case 'start':
        case 'help':
        case 'h':
          return this.helpText();
        case 'manage': {
          const error = this.monitorAccessError(chatId);
          if (error) return error;
          if (!userId) return '无法识别用户，请在私聊中使用。';
          return this.monitorMenu(chatId, userId);
        }
        case 'status':
        case 'st': {
          const fn = this.hooks.status;
          return fn ? await fn() : '(该运行环境未提供状态查询)';
        }
        case 'now':
        case 'check': {
          const src = args[0] ? TelegramBot.ALIAS[args[0].toLowerCase()] || args[0] : 'all';
          if (!this.hooks.check) return '(检查未接入)';
          const r = await this.hooks.check(src);
          return `已检查 ${escHTML(src)}：新增 ${r && r.newCount != null ? r.newCount : '?'} 条${r && r.detail ? '\n' + escHTML(r.detail) : ''}`;
        }
        case 'sync':
        case 'resync': {
          if (!this.hooks.resync) return '(强制同步未接入)';
          const days = Number(args[0] && /^\d+$/.test(args[0]) ? args[0] : 0) || undefined;
          const srcArg = args.find((a) => !/^\d+$/.test(a));
          const src = srcArg ? TelegramBot.ALIAS[srcArg.toLowerCase()] || srcArg : 'all';
          const r = await this.hooks.resync(src, days);
          const by = ((r && r.results) || [])
            .map((x) => `· ${escHTML(x.source)}：抓取 ${x.fetched}，新增 ${x.added}，刷新 ${x.refreshed}，翻页 ${x.pages}${x.note ? ' · ' + escHTML(String(x.note).slice(0, 60)) : ''}`)
            .join('\n');
          return `<b>强制同步完成</b>（近 ${(r && r.days) || '?'} 天，用时 ${((r && r.ms) || 0) / 1000}s）\n新增 ${r && r.added} 条 · 刷新 ${r && r.refreshed} 条\n${by}`;
        }
        case 'latest':
        case 'last': {
          const n = Math.max(1, Math.min(20, Number(args[0]) || 8));
          if (!this.hooks.latest) return '(信息流未接入)';
          const items = await this.hooks.latest(n);
          if (!items || !items.length) return '本地还没有任何条目，试试 /sync 7';
          return items
            .map(
              (i) =>
                `· <a href="${escHTML(i.url)}">${escHTML((i.title || i.text || '(无标题)').slice(0, 70))}</a>\n  ${escHTML(i.source)} · ${i.when || ''}`
            )
            .join('\n');
        }
        case 'monitors':
        case 'monitor_add':
        case 'monitor_remove': {
          const c = this.creds();
          if (!c.chatId && !(c.cfg.allowChats || []).length) {
            return '请先在设置中配置 Telegram chat_id 或允许列表，再管理监控。';
          }
          if (!this.hooks.monitors) return '此运行环境未接入监控管理。';
          if (name === 'monitors') {
            if (args[0] && !/^[1-9]\d*$/.test(args[0])) return '用法：/monitors [页码]';
            const entries = await this.hooks.monitors.list();
            if (!entries.length) return '没有可列出的监控链接。QQ 频道需在应用中配置。';
            const pages = Math.ceil(entries.length / 5);
            const page = Number(args[0] || 1);
            if (page > pages) return `页码超出范围，共 ${pages} 页。`;
            const lines = entries.slice((page - 1) * 5, page * 5).map((entry) =>
              `· ${escHTML(entry.label.slice(0, 100))}${entry.enabled ? '' : '（来源已停用）'}\n${escHTML(entry.link)}\n<code>${escHTML(entry.selector)}</code>`
            );
            return `<b>监控链接 ${page}/${pages}</b>\n${lines.join('\n\n')}\n\nQQ 频道需在应用中配置。`;
          }
          if (args.length !== 1) return `用法：/${name} &lt;${name === 'monitor_add' ? '链接' : '链接或标识'}&gt;`;
          const result = await this.hooks.monitors[name === 'monitor_add' ? 'add' : 'remove'](args[0]);
          if (result.error) return `操作失败：${escHTML(result.error)}`;
          if (name === 'monitor_remove') return `已移除监控：${escHTML(result.entry.link)}\n其他链接不受影响。`;
          return this.monitorAddResult(result);
        }
        case 'mute': {
          const mins = Number(args[0]);
          if (!Number.isFinite(mins)) return '用法：/mute 30（分钟，0 = 取消静音）';
          if (!this.hooks.mute) return '(静音控制未接入)';
          await this.hooks.mute(Math.max(0, Math.min(1440, mins)));
          return mins > 0 ? `已静音 ${mins} 分钟（到点自动恢复）` : '已取消静音';
        }
        case 'unmute':
          if (this.hooks.mute) await this.hooks.mute(0);
          return '已取消静音';
        case 'id':
        case 'chatid':
          return `当前会话 chat_id：<code>${escHTML(chatId)}</code>` + (this.state.lastGroupId ? `\n最近群组：<code>${escHTML(this.state.lastGroupId)}</code>` : '');
        default:
          return `不认识 /${escHTML(name)}。\n\n` + this.helpText();
      }
    } catch (e) {
      this.log(`telegram command failed /${name}: ${e.message}`, 'error');
      return `执行 /${escHTML(name)} 出错：${escHTML(e.message)}`;
    }
  }

  /**
   * One long-poll cycle. `retries: 0` plus an HTTP timeout larger than the server
   * timeout matters here: with retries the call would duplicate updates.
   */
  async pollOnce(generation) {
    const c = this.creds();
    const timeout = Math.max(0, Math.min(this.syncAware() ? 5 : 50, Number(c.cfg.pollTimeout) || 25));
    const r = await this.call(
      'getUpdates',
      { offset: this.state.offset || 0, timeout, allowed_updates: ['message', 'channel_post', 'edited_message', 'callback_query'] },
      { timeoutMs: (timeout + 20) * 1000, retries: 0 }
    );
    if (generation !== undefined && generation !== this.pollGeneration) return { ok: false, skipped: 'stopped' };
    if (!r.ok) {
      this.state.lastPollError = r.error || 'getUpdates failed';
      if (/Unauthorized|401/i.test(String(r.error))) this.state.fatal = 'token 无效（401 Unauthorized）';
      if (/409/i.test(String(r.error)) || /conflict/i.test(String(r.error))) this.state.fatal = '有另一个 getUpdates 在跑（409）：同一 token 只能有一个轮询者或改用 webhook';
      return { ok: false, error: r.error };
    }
    this.state.lastPollError = '';
    this.state.fatal = '';
    const updates = r.result || [];
    for (const u of updates) {
      if (generation !== undefined && generation !== this.pollGeneration) return { ok: false, skipped: 'stopped' };
      try {
        const reply = await this.handleUpdate(u);
        if (generation !== undefined && generation !== this.pollGeneration) return { ok: false, skipped: 'stopped' };
        const msg = u.message || u.channel_post || u.edited_message || (u.callback_query && u.callback_query.message);
        const chatId = msg && msg.chat ? String(msg.chat.id) : '';
        if (reply && chatId) {
          const response = typeof reply === 'string' ? { text: reply } : reply;
          const sent = await this.send(response.text, { chatId, rawHtml: true, replyMarkup: response.replyMarkup });
          if (!sent.ok) this.log(`telegram: command reply failed: ${sent.error}`, 'error');
        }
      } catch (e) {
        this.log(`telegram update processing failed: ${e.message}`, 'error');
      }
      this.state.offset = Math.max(this.state.offset || 0, Number(u.update_id || 0) + 1);
    }
    this.stats.nextPollAt = Date.now() + 1000;
    return { ok: true, count: updates.length };
  }

  async start() {
    if (this.running) return { ok: true, already: true };
    const generationBeforeWait = this.pollGeneration;
    if (this.abort) {
      await this.abort;
      if (generationBeforeWait !== this.pollGeneration) return { ok: false, skipped: 'stopped' };
      if (this.running) return { ok: true, already: true };
    }
    const c = this.creds();
    if (!c.token) return { ok: false, error: '缺少 bot token' };
    if (c.cfg.commands === false) return { ok: false, skipped: '指令功能已在设置里关闭' };
    this.running = true;
    const generation = ++this.pollGeneration;
    this.log(`telegram bot started receiving commands (offset=${this.state.offset || 0})`);
    const loop = async () => {
      let backoff = 3000;
      while (this.running && this.pollGeneration === generation) {
        const t0 = Date.now();
        const r = await this.pollOnce(generation).catch((e) => ({ ok: false, error: e.message }));
        if (!this.running || this.pollGeneration !== generation) break;
        if (r.ok) {
          backoff = 3000;
          // a batch full of updates means there is more waiting: poll immediately
          if (r.count >= 50) continue;
          const idle = Math.max(0, backoff - (Date.now() - t0));
          this.stats.nextPollAt = Date.now() + idle;
          await new Promise((res) => setTimeout(res, idle));
        } else {
          this.stats.lastError = r.error || 'poll failed';
          this.stats.nextPollAt = Date.now() + backoff;
          await new Promise((res) => setTimeout(res, backoff));
          if (!this.running || this.pollGeneration !== generation) break;
          backoff = Math.min(60000, backoff * 2);
          if (this.state.fatal) {
            if (this.syncAware() && /409/.test(this.state.fatal)) {
              this.log(`telegram: ${this.state.fatal}; retrying after local sync failover`, 'warn');
              backoff = Math.max(backoff, 30000);
              continue;
            }
            this.log(`telegram polling stopped: ${this.state.fatal}`, 'error');
            break;
          }
        }
      }
      if (this.pollGeneration === generation) this.running = false;
    };
    this.abort = loop();
    return { ok: true };
  }

  stop() {
    this.running = false;
    this.pollGeneration++;
    return { ok: true, stats: { ...this.stats } };
  }

  status() {
    const c = this.creds();
    return {
      running: this.running,
      configured: !!(c.token && c.chatId),
      hasToken: !!c.token,
      chatId: c.chatId,
      chats: this.state.chats || [],
      lastChatId: this.state.lastChatId || '',
      lastGroupId: this.state.lastGroupId || '',
      chatAliases: this.state.chatAliases || {},
      hint: this.stats.lastHint || '',
      offset: this.state.offset || 0,
      lastPollError: this.state.lastPollError || '',
      fatal: this.state.fatal || '',
      nextPollAt: this.stats.nextPollAt || 0,
      api: c.api,
      stats: { ...this.stats },
      commandsEnabled: c.cfg.commands !== false,
    };
  }
}

module.exports = {
  TelegramBot,
  splitText,
  escHTML,
  LIMIT,
  migratedChatId,
  alertCaption,
  multipartBody,
  CAPTION_LIMIT,
  eventLabel,
  placeLabel,
  roomFromUrl,
};
