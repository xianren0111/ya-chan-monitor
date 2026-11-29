'use strict';

const { alertCaption } = require('./telegram');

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
  const heading = alertCaption({ ...f, title: '', text: '', url: '' })
    .replace(/<\/?b>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const title = String(f.title || '').trim();
  const text = String(f.text || '').trim();
  return { heading, body: title && text && !text.includes(title) ? `${title}\n\n${text}` : text || title || '（无文字内容）' };
}

function shortCaption(fields) {
  const name = String(fields.name || fields.accountLabel || fields.author || fields.accountId || fields.source || '未知账号')
    .split(' · ')[0].replace(/\s+/g, ' ').trim().slice(0, 100);
  const url = String(fields.url || '').trim();
  return [name, url.length <= 850 ? url : ''].filter(Boolean).join('\n');
}

// Runs in a Chromium renderer or WebView; the desktop host serializes this function.
function drawCard(data) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D unavailable');
  const width = 900;
  const padding = 48;
  const lineHeight = 38;
  const maxLines = 96;
  const font = '26px "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  canvas.width = width;
  ctx.font = font;
  const lines = [];
  let truncated = false;
  const paragraphs = String(data.body || '').split(/\r?\n/);
  const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
  for (const paragraph of paragraphs) {
    let line = '';
    const chars = segmenter ? Array.from(segmenter.segment(paragraph), (s) => s.segment) : Array.from(paragraph);
    for (const char of chars) {
      if (line && ctx.measureText(line + char).width > width - padding * 2) {
        lines.push(line);
        line = '';
        if (lines.length > maxLines) { truncated = true; break; }
      }
      line += char;
    }
    if (truncated) break;
    lines.push(line);
    if (lines.length > maxLines) { truncated = true; break; }
  }
  if (truncated) {
    lines.length = maxLines;
    lines[maxLines - 1] = '… 内容过长，请查看原文';
  }
  const headings = String(data.heading || '').split('\n').slice(0, 5);
  const headingHeight = headings.length * 38;
  canvas.height = Math.max(220, padding * 2 + headingHeight + 24 + lines.length * lineHeight);
  ctx.fillStyle = '#f6f7fb';
  ctx.fillRect(0, 0, width, canvas.height);
  ctx.fillStyle = '#172033';
  ctx.textBaseline = 'top';
  ctx.font = 'bold 25px "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  headings.forEach((line, i) => ctx.fillText(line, padding, padding + i * 38, width - padding * 2));
  ctx.fillStyle = '#263247';
  ctx.font = font;
  lines.forEach((line, i) => ctx.fillText(line, padding, padding + headingHeight + 24 + i * lineHeight));
  return canvas.toDataURL('image/png');
}

function dataUrlBytes(dataUrl) {
  const prefix = 'data:image/png;base64,';
  if (!String(dataUrl).startsWith(prefix)) throw new Error('Invalid card image');
  const binary = atob(dataUrl.slice(prefix.length));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function renderWebCard(fields) {
  return { buffer: dataUrlBytes(drawCard(cardFields(fields))), type: 'image/png' };
}

module.exports = { cardFields, shortCaption, drawCard, dataUrlBytes, renderWebCard };
