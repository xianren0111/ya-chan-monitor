'use strict';
/**
 * Bilibili "WBI" request signing (the signature the web client uses for
 * /x/polymer/web-dynamic/v1/feed/space). Port of the well-known algorithm:
 *  mixin key = shuffle(imgKey + subKey) truncated to 32
 *  w_rid     = md5(query(sorted, filtered) + mixinKey)
 */
const { md5 } = require('./md5'); // pure JS: WebCrypto has no MD5, WebView needs it too

const MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19,
  29, 28, 14, 39, 31, 16, 23, 25, 31, 21, 46, 62, 24, 44, 38, 41, 36, 55, 45, 5, 26, 49, 10,
  52, 40, 11, 29, 37, 55, 26, 3, 30, 38, 54, 49, 40, 30, 7, 41, 51, 43,
];

function mixinKey(imgKey, subKey) {
  const raw = (imgKey + subKey).replace(/-/g, '');
  return MIXIN.map((i) => raw[i]).join('').slice(0, 32);
}

function filterChar(v) {
  return String(v).replace(/[!'()*]/g, '');
}

function sign(params, key) {
  const sorted = Object.keys(params)
    .sort()
    .map((k) => [k, filterChar(params[k])])
    .filter(([, v]) => v !== '');
  const query = sorted.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  const w_rid = md5(query + key);
  return { query: query + `&w_rid=${w_rid}`, w_rid };
}

async function getKeys(http) {
  const res = await http('https://api.bilibili.com/x/web-interface/nav');
  const img = res.json?.data?.wbi_img?.img_url || '';
  const sub = res.json?.data?.wbi_img?.sub_url || '';
  const pick = (u) => (u.split('/').pop() || '').split('.')[0];
  if (!img || !sub) throw new Error('wbi keys unavailable');
  return mixinKey(pick(img), pick(sub));
}

async function getBuvid(http) {
  const res = await http('https://api.bilibili.com/x/frontend/finger/spi');
  const b3 = res.json?.data?.b_3;
  return b3 ? `buvid3=${b3}; b_nut=${Math.floor(Date.now() / 1000)}` : '';
}

module.exports = { mixinKey, sign, getKeys, getBuvid };
