'use strict';
/**
 * Reproduces the screenshot: 强制同步近 60 天 where the embedded browser only renders the
 * latest screenful (~12 tweets) but cookies exist, so the sweep must continue past it via the
 * GraphQL cursor chain instead of stopping at 「browser 不支持向更早翻页」.
 *   node scripts/verify-x-resync-depth.js
 */
const fs = require('fs'), os = require('os'), path = require('path');
const { Manager } = require('../src/core/manager');
const tw = require('../src/adapters/twitter');
const DAY = 864e5;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yw-xdepth-'));

function result(id, ts) {
  return {
    legacy: { id_str: String(id), created_at: new Date(ts).toString(), full_text: `第 ${id} 条推文（${Math.round((Date.now() - ts) / DAY)} 天前）`, entities: {}, favorite_count: 2, conversation_count: 1 },
    core: { user_results: { result: { rest_id: '777', legacy: { screen_name: 'yahchan88', name: 'やーちゃん' } } } },
  };
}
// graphql: two pages (20-33d, 41-55d); browser session: one screenful of the last 5 days
function page(pairs, cursor) {
  const entries = pairs.map((p) => ({
    entryId: 'tweet-' + p[0],
    content: { itemContent: { tweet_results: { result: result(p[0], p[1]) } } },
  }));
  if (cursor) entries.push({ entryId: 'cursor-bottom', content: { cursor: { value: cursor } } });
  const instructions = [{ entries }];
  const timeline = { instructions };
  const result2 = { rest_id: '777', timeline_v2: { timeline } };
  return { data: { user: { result: result2 } } };
}
const GQ1 = page([[20, Date.now() - 20 * DAY], [33, Date.now() - 33 * DAY]], 'C2');
const GQ2 = page([[41, Date.now() - 41 * DAY], [55, Date.now() - 55 * DAY]], null);

const seen = [];
const http = async (u) => {
  const s = String(u);
  if (s.includes('UserByScreenName')) { seen.push('restId'); return { ok: true, status: 200, json: { data: { user: { result: { rest_id: '777' } } } }, text: '', headers: {} }; }
  if (s.includes('UserTweets')) {
    const vm = s.match(/[?&]variables=([^&]*)/);
    const vars = vm ? JSON.parse(decodeURIComponent(vm[1])) : {};
    const which = vars.cursor === 'C2' ? 'page2' : 'page1';
    seen.push('tweets:' + which);
    return { ok: true, status: 200, json: which === 'page2' ? GQ2 : GQ1, text: '', headers: {} };
  }
  return { ok: false, status: 403, json: null, text: '', headers: {} };
};

const m = new Manager({ dir, browser: { available: false }, onEvent: () => {}, http });
m.settings.general.backfillDays = 7;
m.settings.twitter = { ...m.settings.twitter, enabled: true, strategy: 'auto', authCookie: 'a', ct0: 'c' };
m.settings.talents = [{ key: 'y', name: 'やーちゃん', enabled: true, xHandles: ['yahchan88'] }];
m.settings.twitter.accounts = require('../src/core/talent').deriveAccounts(m.settings.talents).twitter;
m.runtime.xHasAuth = true;
// the poll path: embedded browser renders only what fits on screen
const tw2 = tw; // module kept for reference
const ywBrowser = { available: true, read: async () => ({ out: Array.from({ length: 12 }, (_, i) => ({
  id: String(100 + i), url: `https://x.com/yahchan88/status/${100 + i}`, text: `最近 ${i} 天内的推文`,
  when: new Date(Date.now() - i * 8 * 3600e3).toISOString(), user: 'やーちゃん', images: [], likes: '3', rt: '', replies: '',
})), needLogin: false }) };
m.browser = ywBrowser;

(async () => {
  const rep = await m.resync('twitter', { days: 60 });
  const acc = rep.results[0].accounts[0];
  const ages = m.itemsFor('twitter').map((i) => Math.round((Date.now() - i.ts) / DAY)).sort((a, b) => a - b);
  console.log('窗口 (本次请求)   :', rep.days, '天 · 设置 backfillDays =', m.settings.general.backfillDays);
  console.log('抓取 / 新增 / 窗口外 / 翻页 :', acc.fetched, '/', acc.added, '/', acc.outside, '/', acc.pages);
  console.log('覆盖到窗口起点    :', acc.covered ? '✓' : '✗', '·', acc.note || '（无说明）');
  console.log('graphql 请求序列  :', seen.join(' → '));
  console.log('档案条目龄期(天)   :', ages.join(', '));
  const graphqlUsed = seen.some((x) => x.startsWith('tweets:'));
  const ok = graphqlUsed && acc.pages >= 2 && acc.added >= 16 && acc.covered && ages[ages.length - 1] >= 50;
  console.log(ok
    ? '\nOK: 浏览器先给最新一屏，随后 GraphQL 游标把 60 天窗口填满（旧行为：翻页 1 · 新增 12 · 「不支持向更早翻页」）'
    : '\nFAILED: backfill is still blocked by the poll strategy');
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(ok ? 0 : 1);
})();
