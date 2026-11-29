#!/usr/bin/env node
'use strict';
/** Push a sample message into the running app's QQ bridge: npm run qq:test */
const port = Number(process.env.QQ_PORT || 8789);
const token = process.env.QQ_TOKEN || '';
const body = {
  text: 'やーちゃん 今から配信開始です🌺 YouTube と Bilibili 同時配信',
  user: 'やーちゃん',
  channel: 'yahchan-channel',
  kind: 'live',
  url: 'https://live.bilibili.com/25760587',
  ts: Math.floor(Date.now() / 1000),
};
fetch(`http://127.0.0.1:${port}/qq`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token ? { 'x-hook-token': token } : {}) },
  body: JSON.stringify(body),
})
  .then(async (r) => console.log(r.status, await r.text()))
  .catch((e) => {
    console.error('bridge not reachable on ' + port + ' — start the app (or `npm run headless`) first.');
    console.error(e.message);
    process.exit(1);
  });
