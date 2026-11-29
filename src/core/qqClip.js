'use strict';
/**
 * Local QQ message capture without any QQ API.
 *
 * Option 1 — `clipboard` (works on Windows/macOS/Linux, no injection, no API,
 * fully testable): you select a message in QQ and press Ctrl+C; the app notices
 * the new clipboard text and turns it into a feed item + alert. Filtering keeps
 * it sane: minimum length, keyword allow-list (talent names by default), and an
 * ignore list so URLs/passwords you copy for other reasons don't pollute the feed.
 *
 * Option 2 — Windows helpers (`qq-watch-uia.ps1`, `qq-watch-toast.ps1`) post to
 * the same loopback endpoint the bridge already serves, so nothing else changes.
 */
const { makeItem } = require('./item');
const { toTs } = require('./timefmt');

const LIVE_RE = /开播|開播|直播中|正在直播|开始直播|開催事|配信開始|now live|going live/i;
// NB: JS \W is not unicode-aware, so an all-CJK sentence would wrongly match
// `\W+` and be dismissed as punctuation. Restrict that branch to ASCII noise.
const NOISE_RE = /^(https?:\/\/\S+|\s*|\d{4,}|[\x00-\x7F]+)$/;

/**
 * Decide whether a clipboard string counts as a QQ message worth keeping.
 * returns { accept: boolean, reason?: string, text, author, group, ts }
 */
function interpretClipboard(text, rules = {}) {
  const raw = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!raw) return { accept: false, reason: 'empty' };
  const minLen = Number(rules.minLen) || 4;
  if (raw.length < minLen) return { accept: false, reason: 'too short' };
  const maxLen = Number(rules.maxLen) || 2000;
  if (raw.length > maxLen) return { accept: false, reason: 'too long (probably not a chat line)' };
  if (NOISE_RE.test(raw)) return { accept: false, reason: 'url/number only' };

  // UI text from this very app: an account label like「やーちゃん · QQ 频道」has no
  // message content and must never be archived as one
  if (/^[^\n]{1,40}\s*·\s*(QQ 频道|B站动态|直播\s*\d+|猫耳FM|YouTube|X \(Twitter\))$/.test(raw)) {
    return { accept: false, reason: 'label text (not a message)' };
  }
  for (const lab of rules.labelPatterns || []) {
    if (lab && raw === String(lab).trim()) return { accept: false, reason: 'label text (not a message)' };
  }

  const ignore = (rules.ignore || []).filter(Boolean);
  for (const ig of ignore) {
    if (raw.toLowerCase().includes(String(ig).toLowerCase())) return { accept: false, reason: `ignored (${ig})` };
  }

  // QQ's "copy message" usually yields  <sender>：<content>   or a group line
  let author = '';
  let body = raw;
  const m = raw.match(/^([^:\n：]{1,30})[：:]\s*\n?([\s\S]*)$/);
  if (m && !/^https?$/i.test(m[1])) {
    author = m[1].trim();
    body = (m[2] || '').trim() || raw;
  }
  // a leading bracketed group name, e.g. “【Ya酱笑声护理协会】…”
  let group = '';
  const g = body.match(/^【([^】]{2,30})】\s*([\s\S]*)$/);
  if (g) {
    group = g[1];
    body = g[2].trim();
  }

  const requireKeyword = rules.requireKeyword !== false;
  const keys = (rules.keywords || []).filter(Boolean).map((k) => String(k).toLowerCase());
  const hay = `${group} ${author} ${body}`.toLowerCase();
  const hit = keys.filter((k) => hay.includes(k));
  const looksLikeChat = !!interp_hint_is_group(raw);
  if (requireKeyword && keys.length && !hit.length && !looksLikeChat) return { accept: false, reason: 'no keyword' };
  if (requireKeyword && keys.length && !hit.length && looksLikeChat) return { accept: false, reason: 'no keyword (group line ignored)' };

  function interp_hint_is_group(txt) {
    return /^[^\n：:]{2,24}[：:]\s*\n?[\s\S]+$/.test(txt) || /^【[^】]{2,24}】/.test(txt);
  }
  const tsMatch = raw.match(/(\d{1,2}:\d{2})|(\d{4}-\d{1,2}-\d{1,2})|(昨天|前天)/);
  return {
    accept: true,
    author,
    group,
    text: body,
    ts: tsMatch ? tsMatch[0] : '',
    matched: hit,
    live: LIVE_RE.test(body) || LIVE_RE.test(raw),
  };
}

/** turn an interpretation into a feed item for the given talent row */
function clipboardToItem(interp, account = {}, meta = {}) {
  const text = interp.text || '';
  const nat = `${interp.group || ''}|${text.slice(0, 48)}|${(meta.hashSeed || '').slice(0, 8)}`;
  return makeItem({
    source: 'qq',
    accountId: account.key || 'qq-main',
    accountLabel: account.label || 'QQ 消息',
    talent: account.talent || null,
    nativeId: meta.id || `clip:${require('./util').hash(nat)}`,
    kind: interp.live ? 'live_start' : 'post',
    live: !!interp.live,
    title: interp.group || interp.author || account.label || 'QQ 消息',
    text,
    url: '',
    author: interp.author || 'QQ',
    ts: toTs(interp.ts) || Date.now(),
    images: [],
    extra: { via: 'clipboard', group: interp.group || '', matched: interp.matched || [] },
  });
}

/** pick a talent row for a captured line: explicit hint > keyword hit > default */
/** every string that can identify a talent/group for matching */
function matchWordsOf(account, talents) {
  const t = (talents || []).find((x) => x.key === account.talent) || {};
  const alias = String(t.name || '')
    .replace(/[()（）]/g, ' ')
    .split(/[\s/·]+/)
    .flatMap((p) => (p && p.length >= 2 ? [p, p.replace(/[\u3041-\u309f\u30a1-\u30ff]+/g, '')] : []))
    .filter((x) => x && x.length >= 2);
  return [
    ...(account.match || []),
    ...(t.qqGroups || []),
    t.name,
    ...alias,
    ...(t.xHandles || []),
    String(t.biliUid || ''),
    String(t.biliRoom || ''),
    account.label,
  ].filter((x) => x && String(x).trim()).map((x) => String(x).toLowerCase().trim());
}

function routeClipboard(talents, accounts, interp) {
  const hay = `${interp.group} ${interp.author} ${interp.text}`.toLowerCase();
  const list = accounts || [];
  let best = null;
  let bestScore = 0;
  for (const a of list) {
    for (const w of matchWordsOf(a, talents)) {
      if (!w || !hay.includes(w)) continue;
      const score = (interp.group ? 2 : 0) + w.length; // a group-name hit counts most
      if (score > bestScore) {
        bestScore = score;
        best = a;
      }
    }
  }
  return best || list[0] || { key: 'qq-main', label: 'QQ 消息' };
}

module.exports = { interpretClipboard, clipboardToItem, routeClipboard, matchWordsOf, LIVE_RE, NOISE_RE };
