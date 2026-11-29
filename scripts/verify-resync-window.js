'use strict';
/**
 * Proves the reported contradiction: 强制同步近 60 天 must actually archive rows between
 * day 8 and day 60. Under the old code the table said 60 天 but the write filter kept
 * settings.general.backfillDays (7), producing 抓取 0 / 窗口外 26 / 新增 0.
 *   node scripts/verify-resync-window.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Manager } = require('../src/core/manager');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-win-'));
const DAY = 864e5;
// 26 tweets in daily order, newest first: 3 days ago .. 28 days ago
const items = Array.from({ length: 26 }, (_, i) => {
  const ts = Date.now() - (3 + i) * DAY;
  const id = String(1000 + i);
  return { id, legacy: { id_str: id, created_at: new Date(ts).toString(), full_text: `推文 ${i} (${Math.round((Date.now() - ts) / DAY)} 天前)`, entities: {}, favorite_count: 1, conversation_count: 0 }, core: { user_results: { result: { rest_id: '7', legacy: { screen_name: 'yahchan88', name: 'やーちゃん' } } } } };
});
const http = async (u) => {
  const s = String(u);
  if (s.includes('UserByScreenName')) return { ok: true, status: 200, json: { data: { user: { result: { rest_id: '777888' } } } }, text: '', headers: {} };
  if (s.includes('UserTweets')) {
    const entries = items.map((t) => ({ entryId: 'tweet-' + t.id, content: { itemContent: { tweet_results: { result: t } } } }));
    entries.push({ entryId: 'cursor-bottom', content: { cursor: { value: 'CB' } } });
    const timeline = { instructions: [{ entries }] };
    const body = { data: { user: { result: { timeline_v2: { timeline } } } } };
    return { ok: true, status: 200, json: body, text: '', headers: {} };
}
  return { ok: false, status: 403, json: null, text: '', headers: {} };
};

const m = new Manager({ dir, browser: { available: false }, onEvent: () => {}, http });
m.settings.general.backfillDays = 7; // the saved setting that used to leak into the filter
m.settings.forward = { enabled: false, provider: 'telegram' };
m.settings.twitter = { ...m.settings.twitter, enabled: true, strategy: 'graphql', authCookie: 'a', ct0: 'c' };
// accounts come from the talent table via deriveAccounts(), so fill the talent properly
m.settings.talents = [{ key: 'y', name: 'やーちゃん', enabled: true, xUser: 'yahchan88' }];
m.settings.twitter.accounts = require('../src/core/talent').deriveAccounts(m.settings.talents).twitter;

(async () => {
  const rep = await m.resync('twitter', { days: 60 });
  const acc = rep.results[0].accounts[0];
  const inside = m.items.filter((i) => i.source === 'twitter').length;
  console.log('表头窗口        :', rep.days, '天（设置里的 backfillDays =', m.settings.general.backfillDays, '）');
  console.log('抓取 / 新增 / 窗口外 :', acc.fetched, '/', acc.added, '/', acc.outside);
  console.log('覆盖到窗口起点      :', acc.covered ? '✓' : '✗', '·', acc.note || '（无说明）');
  console.log('档案里的 X 条目      :', inside);
  const age = (Date.now() - Math.min(...m.items.filter((i) => i.source === 'twitter').map((i) => i.ts))) / DAY;
  console.log('最老一条距今        :', Math.round(age), '天');
  const ok = acc.fetched >= 26 && inside >= 26 && !!acc.note;
  console.log('说明列          :', acc.note);
console.log(ok
  ? '\nOK: 近 60 天抓到 60 天内的内容，且 ✗ 覆盖有了解释（旧代码这里是 抓取 0 / 窗口外 26 / 无说明）'
  : '\nFAILED: the transient window is still being clamped');
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(ok ? 0 : 1);
})();
