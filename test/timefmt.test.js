'use strict';
/** date parsing/formatting — the bug that made Bilibili ids into 1998 dates */
const test = require('node:test');
const assert = require('node:assert');
const T = require('../src/core/timefmt');

test('timefmt: never invents a date from an id-sized number', () => {
  assert.equal(T.toTs(880000001), 0, 'a Bilibili dynamic id must not become 1998');
  assert.equal(T.toTs(1), 0);
  assert.equal(T.toTs(0), 0);
  assert.equal(T.toTs(null), 0);
  assert.equal(T.toTs('2020-01-01'), Date.parse('2020-01-01T00:00:00'), 'old but plausible');
  assert.ok(Math.abs(T.toTs(Date.now() + 30 * 86400000) - (Date.now() + 30 * 86400000)) < 2000, 'scheduled premieres up to ~60 days are kept');
  assert.equal(T.toTs(Date.now() + 400 * 86400000), 0, 'absurd future rejected');
  assert.ok(T.toTs(Math.floor(Date.now() / 1000)) > 0, 'seconds accepted');
  assert.ok(T.toTs(Date.now()) > 0, 'ms accepted');
});

test('timefmt: relative labels in JP/CN/EN become timestamps', () => {
  const now = Date.parse('2026-11-27T12:00:00Z');
  assert.equal(T.parseCNDate('刚刚', now), now);
  assert.equal(T.parseCNDate('12分钟前', now), now - 12 * 60000);
  assert.equal(T.parseCNDate('3小时前', now), now - 3 * 3600000);
  assert.equal(T.parseCNDate('20小时前', now), now - 20 * 3600000);
  assert.equal(T.parseCNDate('4 天前', now), now - 4 * 86400000);
  assert.equal(T.parseCNDate('2 週間前', now), now - 14 * 86400000);
  assert.equal(T.parseCNDate('1 か月前', now), now - 30 * 86400000);
  assert.equal(T.parseCNDate('2 年前', now), now - 730 * 86400000);
  const yday = new Date(now - 86400000);
  yday.setHours(21, 4, 0, 0);
  assert.equal(T.parseCNDate('昨天 21:04', now), yday.getTime(), 'day name + clock time (local zone)');
  const dday = new Date(now - 2 * 86400000);
  dday.setHours(9, 0, 0, 0);
  assert.equal(T.parseCNDate('前天 9:00', now), dday.getTime());
  assert.equal(T.parseCNDate('', now), 0);
  assert.equal(T.parseCNDate('转发动态', now), 0);
});

test('timefmt: absolute forms and month-day year rollover', () => {
  const now = Date.parse('2026-11-27T12:00:00Z');
  assert.equal(T.parseCNDate('2026-01-05 21:04', now), new Date(2026, 0, 5, 21, 4).getTime());
  assert.equal(T.parseCNDate('2026/1/5', now), new Date(2026, 0, 5, 0, 0).getTime());
  const jan = T.parseCNDate('01月05日', now);
  assert.equal(new Date(jan).getFullYear(), 2026, 'a past month-day stays in this year');
  const dec = T.parseCNDate('12月28日', now);
  assert.ok(dec < now, '12月28日 seen on 11月27日 means last December, not next');
  assert.equal(new Date(dec).getFullYear(), new Date(now).getFullYear() - 1);
  assert.ok(now - dec < 366 * 86400000, 'never rolls back more than a year');
});

test('timefmt: every date renders as 2026年11月27日 13:04 (fixed format)', () => {
  const t = new Date(2026, 10, 27, 13, 4).getTime();
  assert.match(T.fmtDateTime(t), /^2026年11月27日 13:04$/);
  assert.match(T.fmtShort(t), /^2026年11月27日 13:04$/);
  assert.equal(T.fmtCN(t, false), '2026年11月27日');
  assert.equal(T.fmtCN(1), '未知时间', 'a raw 1 must never render as 1970年1月1日');
  assert.equal(T.fmtCN(880000001), '未知时间', 'ids never render as 1998');
  assert.equal(T.fmtDateTime(0), '未知时间');
  assert.equal(T.fmtShort(0), '时间未知');
  assert.equal(T.dayLabel(Date.now()), '今天');
  assert.equal(T.dayLabel(Date.now() - 86400000), '昨天');
  assert.equal(T.dayLabel(Date.now() - 2 * 86400000), '前天');
  assert.equal(T.dayLabel(0), '时间未知');
  assert.equal(T.rel(Date.now() - 2 * 3600000), '2 小时前');
  assert.equal(T.rel(0), '');
});

test('bilibili adapter: pub_time used, id never masquerades as a date', () => {
  const dyn = require('../src/adapters/bilibiliDynamic');
  const acc = { key: '1377545740', label: 'やーちゃん · B站动态', mid: 1377545740 };
  const items = [
    { id: 880000001, modules: { module_author: { name: 'a', mid: 1377545740, pub_time: 1764259440 }, module_dynamic: { desc: { type: 'DYNAMIC_TYPE_WORD', text: '有 pub_time' } } } },
    { id: 880000002, modules: { module_author: { name: 'a', mid: 1377545740, pub_time: 0 }, module_dynamic: { desc: { type: 'DYNAMIC_TYPE_WORD', text: '缺 pub_time' } } } },
  ];
  const nav = { code: 0, data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' } } };
  const http = async (url) =>
    url.includes('web-interface/nav')
      ? { ok: true, status: 200, text: '', json: nav, headers: {} }
      : url.includes('finger/spi')
      ? { ok: true, status: 200, text: '', json: { code: 0, data: { b_3: 'B', b_4: 'B4' } }, headers: {} }
      : { ok: true, status: 200, text: '', json: { code: 0, data: { items, offset: 'o', has_more: false } }, headers: {} };
  const out = dyn.__tests__ ? null : null;
  return dyn.check({ source: 'bilibiliDynamic', cfg: { ...require('../src/core/config').DEFAULTS.bilibiliDynamic, account: acc }, account: acc, state: {}, http, browser: { available: false }, log: () => {} }).then((r) => {
    const a = r.items.find((i) => i.nativeId === '880000001');
    const b = r.items.find((i) => i.nativeId === '880000002');
    assert.equal(a.ts, 1764259440000);
    assert.equal(a.extra.timeUnknown, false, 'known time is not flagged');
    assert.ok(b.ts > Date.now() - 60000, 'unknown time falls back to now so it can still alert');
    assert.equal(b.extra.timeUnknown, true, 'but the UI is told it is approximate');
  });
});

test('normTs: repairs the seconds/ms/µs/ns confusion that printed 58876年1月18日', () => {
  const now = Date.now();
  const Y = (t) => (t ? new Date(t).getFullYear() : 0);
  assert.equal(Y(T.normTs(now)), 2026, 'milliseconds');
  assert.equal(Y(T.normTs(Math.floor(now / 1000))), 2026, 'seconds');
  assert.equal(Y(T.normTs(now * 1000)), 2026, 'MICROSECONDS (what QQ NT sends)');
  assert.equal(Y(T.normTs(now * 1e6)), 2026, 'nanoseconds');
  assert.equal(Y(T.normTs(String(now * 1000))), 2026, '16-digit string microseconds');
  assert.equal(Y(T.normTs(String(now))), 2026, 'digit strings parse (used to return 0)');
  assert.equal(Y(T.normTs(String(Math.floor(now / 1000)))), 2026, 'digit-string seconds');
  assert.equal(Y(T.normTs(now / 1000 + 0.4)), 2026, 'fractional seconds (Get-Date -UFormat %s)');
  // all of them must land within a day of now, i.e. no 38 000-year drift
  for (const v of [now, now * 1000, now * 1e6, String(now * 1000)]) {
    assert.ok(Math.abs(T.normTs(v) - now) < 2 * 86400000, `drift check ${v}`);
  }
  assert.equal(T.normTs(880000001), 0, 'a Bilibili dynamic id is still not a date');
  assert.equal(T.normTs(1), 0);
  assert.equal(T.normTs(0), 0);
  assert.equal(T.normTs(''), 0);
  assert.equal(T.normTs(null), 0, 'normTs never returns null');
  assert.equal(T.parseEpochLike('hello'), null, 'the nullable helper signals "not numeric"');
  assert.equal(T.normTs('hello'), 0);
  assert.equal(T.normTs(now + 4000 * 86400000), 0, 'impossible future -> unknown');
});

test('adapters: microsecond and string timestamps normalise before display', () => {
  const qq = require('../src/adapters/qqChannel');
  const acc = { key: 'qq-kanoa', label: '卡诺娅Kanoa · QQ 频道', talent: 'kanoa' };
  const us = Date.now() * 1000; // QQ NT style
  const a = qq.fromBridge({ text: '已经开播啦', user: 'bot', account: 'kanoa', ts: us }, acc);
  assert.equal(new Date(a.ts).getFullYear(), 2026, `got ${a.ts}`);
  const b = qq.fromBridge({ text: '第二条', user: 'bot', ts: String(Date.now()) }, acc);
  assert.ok(Math.abs(b.ts - Date.now()) < 5000);
  const c = qq.fromBridge({ text: '无时间戳', user: 'bot' }, acc);
  assert.ok(c.ts > 0, 'missing ts falls back to now');
  const { mapEvent } = require('../src/core/qqGateway');
  const g = mapEvent('GUILD_MSG_CREATE', { id: 'x', content: '开播', timestamp: String(us), channel_id: 'c' });
  assert.equal(new Date(g.ts).getFullYear(), 2026, 'gateway µs handled too');
});

test('no absurd years can reach the DOM (guard for the 58876年 regression)', () => {
  const T = require('../src/core/timefmt');
  const evil = [Date.now() * 1000, Date.now() * 1e6, '1795797209943000', 880000001 * 1000, 999999999999999999, -5e12];
  for (const v of evil) {
    const s1 = T.fmtCN(v);
    const s2 = T.fmtShort(v);
    const s3 = T.dayLabel(v);
    for (const out of [s1, s2, s3]) {
      const m = String(out).match(/(\d{4,})年/);
      assert.ok(!m || Number(m[1]) <= 2100 || /未知|时间未/.test(out), `absurd year ${m && m[1]} leaked via "${out}" for input ${v}`);
    }
  }
});

test('qq adapter: a rejected supplied timestamp is flagged, not faked as real', () => {
  const qq = require('../src/adapters/qqChannel');
  const acc = { key: 'k', label: 'L', talent: 't' };
  const a = qq.fromBridge({ text: 'x', ts: 880000001 }, acc);
  assert.ok(a.ts > 0, 'still has a usable sort key');
  assert.equal(a.extra.timeUnknown, true, 'UI is told the time is a fallback');
  const b = qq.fromBridge({ text: 'y', ts: Date.now() * 1000 }, acc);
  assert.ok(!b.extra.timeUnknown, 'µs repair yields a real time (unflagged)');
  const c = qq.fromBridge({ text: 'z' }, acc);
  assert.ok(!c.extra.timeUnknown, 'no ts at all = now, unflagged');
});
