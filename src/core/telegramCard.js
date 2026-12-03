'use strict';

const { alertCaption, eventLabel, placeLabel } = require('./telegram');
const { fmtCN, normTs } = require('./timefmt');

function cardFields(fields) {
  const extra = fields.extra || {};
  const f = {
    ...fields,
    startTs: fields.startTs || extra.startTs,
    endTs: fields.endTs || extra.endTs,
    durationMin: fields.durationMin || extra.durationMin,
    runningMin: fields.runningMin || extra.runningMin,
    endApprox: fields.endApprox || extra.endApprox,
    endUnknown: fields.endUnknown || extra.endUnknown,
    roomId: fields.roomId || extra.roomId,
    handle: fields.handle || extra.handle || extra.channelId,
    online: fields.online || (fields.metrics || {}).online,
  };
  const rawHeading = alertCaption({ ...f, title: '', text: '', url: '' });
  const name = (rawHeading.match(/<b>(.*?)<\/b>/) || [])[1] || '未知账号';
  const heading = rawHeading
    .replace(/<\/?b>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const firstLine = heading.split('\n')[0];
  const decodedName = name.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const event = firstLine.slice(firstLine.indexOf(' ') + 1, firstLine.lastIndexOf(decodedName)).trim() || eventLabel(f);
  const place = String(f.place || placeLabel(f)).trim();
  const footer = heading.split('\n').slice(1);
  const isLive = String(f.kind || '').startsWith('live') || f.live;
  if (place && place !== decodedName && footer[0] === place) {
    footer.shift();
    const detail = place.split(' · ').slice(1).join(' · ');
    if (isLive && detail) footer.unshift(detail);
  }
  if (!isLive) {
    const ts = extra.timeUnknown ? 0 : normTs(f.ts);
    footer.unshift(ts ? `发布时间：${extra.tsApprox ? '≈' : ''}${fmtCN(ts)}` : '发布时间：未知');
  }
  const title = String(f.title || '').trim();
  const text = String(f.text || '').trim();
  const genericLiveTitle = /^live_(?:start|end)$/.test(f.kind || '') &&
    /^(?:🔴|⏹)?\s*(?:B站|YouTube|Twitch|猫耳)?\s*(?:直播)?(?:开播了?|已?下播|结束)[！!。]?$/u.test(title);
  return {
    heading, name: decodedName, event, kind: f.kind || '', source: place.split(' · ')[0], footer,
    body: title && text && !genericLiveTitle && !text.includes(title) ? `${title}\n\n${text}` : text || title || '（无文字内容）',
    coverDataUrl: fields.coverDataUrl || '', avatarDataUrl: fields.avatarDataUrl || '',
    emojiData: fields.emojiData || [],
  };
}

function shortCaption(fields) {
  const event = String(fields.event || eventLabel(fields)).replace(/\s+/g, ' ').trim().slice(0, 40);
  const name = String(fields.name || fields.accountLabel || fields.author || fields.accountId || fields.source || '未知账号')
    .split(' · ')[0].replace(/\s+/g, ' ').trim().slice(0, 100);
  const url = String(fields.url || '').trim();
  return [`【${event}】 ${name}`, url.length <= 850 ? url : ''].filter(Boolean).join('\n');
}

// Runs in a Chromium renderer or WebView; the desktop host serializes this function.
function drawCard(data, cover, avatar, emojis = {}) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D unavailable');
  const width = 900;
  const padding = 78;
  const lineHeight = 38;
  const maxLines = 96;
  const font = '26px "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  canvas.width = width;
  ctx.font = font;
  const lines = [];
  let truncated = false;
  const paragraphs = String(data.body || '').split(/\r?\n/);
  const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
  const codes = Object.keys(emojis).filter(Boolean).sort((a, b) => b.length - a.length);
  const emojiPattern = codes.length ? new RegExp('(' + codes.map((code) => code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'g') : null;
  for (const paragraph of paragraphs) {
    let line = [];
    let lineWidth = 0;
    const parts = emojiPattern ? paragraph.split(emojiPattern) : [paragraph];
    for (const part of parts) {
      const tokens = Object.prototype.hasOwnProperty.call(emojis, part) ? [{ image: emojis[part] }] :
        (segmenter ? Array.from(segmenter.segment(part), (s) => s.segment) : Array.from(part));
      for (const token of tokens) {
        const last = line[line.length - 1];
        let tokenWidth = typeof token === 'string'
          ? ctx.measureText((last && last.text || '') + token).width - (last && last.text ? ctx.measureText(last.text).width : 0)
          : 32;
        if (line.length && lineWidth + tokenWidth > width - padding * 2) {
          lines.push(line);
          line = [];
          lineWidth = 0;
          if (typeof token === 'string') tokenWidth = ctx.measureText(token).width;
          if (lines.length > maxLines) { truncated = true; break; }
        }
        if (typeof token === 'string' && line.length && line[line.length - 1].text !== undefined) {
          line[line.length - 1].text += token;
        } else {
          line.push(typeof token === 'string' ? { text: token } : token);
        }
        lineWidth += tokenWidth;
      }
      if (truncated) break;
    }
    if (truncated) break;
    lines.push(line);
    if (lines.length > maxLines) { truncated = true; break; }
  }
  if (truncated) {
    lines.length = maxLines;
    lines[maxLines - 1] = [{ text: '… 内容过长，请查看原文' }];
  }
  const headings = (data.footer || String(data.heading || '').split('\n').slice(1)).slice(0, 4).filter(Boolean);
  const coverHeight = cover ? Math.min(600, Math.round((width - padding * 2) * cover.naturalHeight / cover.naturalWidth)) : 0;
  const bodyTop = 168;
  const imageTop = bodyTop + lines.length * lineHeight + 24;
  const footerTop = imageTop + (cover ? coverHeight + 24 : 0);
  canvas.height = Math.max(260, footerTop + headings.length * 32 + 70);
  const rounded = (x, y, w, h, r) => {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
  };
  const bg = ctx.createLinearGradient(0, 0, width, canvas.height);
  bg.addColorStop(0, '#fff8ed');
  bg.addColorStop(0.5, '#f4e3e7');
  bg.addColorStop(1, '#fff9e7');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, canvas.height);
  rounded(36, 36, width - 72, canvas.height - 72, 32);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.textBaseline = 'top';
  ctx.save();
  ctx.beginPath();
  ctx.arc(112, 104, 35, 0, Math.PI * 2);
  ctx.clip();
  if (avatar) {
    const scale = Math.max(70 / avatar.naturalWidth, 70 / avatar.naturalHeight);
    ctx.drawImage(avatar, 112 - avatar.naturalWidth * scale / 2, 104 - avatar.naturalHeight * scale / 2,
      avatar.naturalWidth * scale, avatar.naturalHeight * scale);
  } else {
    ctx.fillStyle = '#f9dce6';
    ctx.fillRect(77, 69, 70, 70);
    ctx.fillStyle = '#c54e78';
    ctx.font = 'bold 29px "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(Array.from(String(data.name || '?'))[0] || '?', 112, 87);
  }
  ctx.restore();
  ctx.textAlign = 'left';
  ctx.fillStyle = '#20202a';
  ctx.font = 'bold 28px "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  ctx.fillText(String(data.name || data.heading || '未知账号'), 165, 72, 360);
  ctx.font = '21px "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  ctx.fillStyle = '#bf5677';
  ctx.fillText(data.source || '', 165, 110, 390);
  const badge = String(data.event || '通知');
  ctx.font = '22px "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  const badgeWidth = Math.min(250, ctx.measureText(badge).width + 34);
  rounded(width - padding - badgeWidth, 84, badgeWidth, 36, 18);
  ctx.fillStyle = data.kind === 'live_start' ? '#ffe4e9' : '#f0eff3';
  ctx.fill();
  ctx.fillStyle = data.kind === 'live_start' ? '#cf4263' : '#686875';
  ctx.fillText(badge, width - padding - badgeWidth + 17, 91, badgeWidth - 34);
  ctx.fillStyle = '#263247';
  ctx.font = font;
  lines.forEach((line, i) => {
    let x = padding;
    const y = bodyTop + i * lineHeight;
    for (const run of line) {
      if (run.image) {
        const scale = Math.min(32 / run.image.naturalWidth, 32 / run.image.naturalHeight);
        const w = run.image.naturalWidth * scale;
        const h = run.image.naturalHeight * scale;
        ctx.drawImage(run.image, x + (32 - w) / 2, y + (lineHeight - h) / 2, w, h);
        x += 32;
      } else {
        ctx.fillText(run.text, x, y);
        x += ctx.measureText(run.text).width;
      }
    }
  });
  if (cover) {
    const scale = Math.min((width - padding * 2) / cover.naturalWidth, coverHeight / cover.naturalHeight);
    const w = cover.naturalWidth * scale;
    const h = cover.naturalHeight * scale;
    const x = (width - w) / 2;
    ctx.save();
    rounded(x, imageTop, w, h, 22);
    ctx.clip();
    ctx.drawImage(cover, x, imageTop, w, h);
    ctx.restore();
  }
  ctx.fillStyle = '#73737d';
  ctx.font = '21px "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  headings.forEach((line, i) => ctx.fillText(line, padding, footerTop + i * 32, width - padding * 2));
  return canvas.toDataURL('image/png');
}

async function renderCardData(data) {
  const loadImage = async (url) => {
    if (!url) return { image: undefined, error: '' };
    try {
      const image = await new Promise((resolve, reject) => {
        const image = new Image();
        const finish = (error) => {
          clearTimeout(timer);
          image.onload = null;
          image.onerror = null;
          if (error) { image.src = ''; reject(error); }
          else resolve(image);
        };
        const timer = setTimeout(() => finish(new Error('Cover decoding timed out')), 8000);
        image.onload = () => finish(image.naturalWidth && image.naturalHeight ? null : new Error('Cover has no dimensions'));
        image.onerror = () => finish(new Error('Cover decoding failed'));
        image.src = url;
      });
      return { image, error: '' };
    } catch (e) {
      return { image: undefined, error: e.message };
    }
  };
  const [cover, avatar, emojiResults] = await Promise.all([
    loadImage(data.coverDataUrl),
    loadImage(data.avatarDataUrl),
    Promise.all((data.emojiData || []).map(async (emoji) => ({ text: emoji.text, ...(await loadImage(emoji.dataUrl)) }))),
  ]);
  const emojis = Object.fromEntries(emojiResults.filter((item) => item.image).map((item) => [item.text, item.image]));
  const emojiErrors = emojiResults.filter((item) => item.error).map((item) => `${item.text}: ${item.error}`);
  return { dataUrl: drawCard(data, cover.image, avatar.image, emojis), coverError: cover.error, avatarError: avatar.error, emojiErrors };
}

function imageDataUrl(blob) {
  if (!/^image\/(?:png|jpeg|gif|webp)$/.test(blob.type)) throw new Error('Unsupported cover image type');
  const bytes = new Uint8Array(blob.buffer);
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  }
  return `data:${blob.type};base64,${btoa(chunks.join(''))}`;
}

function dataUrlBytes(dataUrl) {
  const prefix = 'data:image/png;base64,';
  if (!String(dataUrl).startsWith(prefix)) throw new Error('Invalid card image');
  const binary = atob(dataUrl.slice(prefix.length));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function renderWebCard(fields) {
  const image = await renderCardData(cardFields(fields));
  return { buffer: dataUrlBytes(image.dataUrl), type: 'image/png', coverError: image.coverError, avatarError: image.avatarError, emojiErrors: image.emojiErrors };
}

module.exports = { cardFields, shortCaption, drawCard, renderCardData, imageDataUrl, dataUrlBytes, renderWebCard };
