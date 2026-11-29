'use strict';
/** Normalized item model + dedup/notification helpers (Electron-free). */
const { hash, toMs } = require('./util');

/**
 * item = {
 *   id,           stable unique id "<source>:<accountId>:<nativeId>"
 *   source,       twitter | bilibiliDynamic | bilibiliLive | youtube | qq
 *   accountId,    config account key (e.g. "yahchan88")
 *   accountLabel, display name of the account
 *   kind,         post | video | live_upcoming | live_start | live_end
 *   title, text, url, author, avatar, images[], ts(ms),
 *   metrics,      { views?, likes?, reposts?, comments?, readers?, online? }
 *   live,         boolean -> should pop a "now live" alert
 *   extra
 * }
 */
function makeItem(partial) {
  const it = {
    id: '',
    source: partial.source || 'unknown',
    accountId: partial.accountId || 'default',
    accountLabel: partial.accountLabel || partial.accountId || 'default',
    kind: partial.kind || 'post',
    title: '',
    text: '',
    url: '',
    author: '',
    avatar: '',
    images: [],
    ts: 0,
    metrics: {},
    live: false,
    extra: {},
    ...partial,
  };
  it.ts = toMs(it.ts) || Date.now();
  if (!it.id) {
    const nat = it.nativeId != null && it.nativeId !== '' ? String(it.nativeId) : hash((it.url || it.text || it.title) + it.ts);
    it.id = `${it.source}:${it.accountId}:${nat}`;
  }
  if (!it.url) it.url = defaultUrl(it);
  it.text = String(it.text || '').trim();
  it.title = String(it.title || '').trim();
  if (Array.isArray(it.images)) it.images = it.images.filter((u) => typeof u === 'string' && u).slice(0, 6);
  return it;
}

function defaultUrl(it) {
  switch (it.source) {
    case 'twitter':
      return `https://x.com/${it.accountId}/status/${it.nativeId || ''}`;
    case 'bilibiliDynamic':
      return `https://t.bilibili.com/${it.nativeId || ''}`;
    case 'bilibiliLive':
      return `https://live.bilibili.com/${it.accountId}`;
    case 'youtube':
      return it.nativeId ? `https://www.youtube.com/watch?v=${it.nativeId}` : 'https://www.youtube.com/@Ya-chan';
    case 'qq':
      return it.url || '';
    default:
      return '';
  }
}

const truncate = (s, n) => (s.length > n ? s.slice(0, n).replace(/\s+\S*$/, '') + '…' : s);

/** Live/streaming keywords across JP / CN / EN used to recognise a stream announcement. */
const LIVE_WORDS = [
  '配信',
  '直播',
  '開播',
  '开播',
  '生放送',
  'LIVE',
  'live',
  '放送中',
  '生配信',
  'on air',
  'onair',
  '開始',
  '始める',
  'はじまる',
];

function mentionsLive(text) {
  const t = String(text || '');
  return LIVE_WORDS.some((w) => t.toLowerCase().includes(w.toLowerCase()));
}

module.exports = { makeItem, truncate, mentionsLive, LIVE_WORDS };
