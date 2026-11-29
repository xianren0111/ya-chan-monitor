'use strict';
/**
 * QQ 频道 (QQ Channel) monitor.
 * QQ offers no anonymous read API, so two real routes are supported:
 *
 *  mode "bridge" (default, zero credentials)
 *    The app listens on 127.0.0.1:<bridgePort> and accepts pushed messages:
 *      POST /qq  {"text":"...","user":"...","channel":"...","ts":1700000000}
 *    Any forwarder can post there — a QQ bot webhook, a NapCat/LLOneBot/OneBot
 *    bridge, an IFTTT-style script, or a phone automation shortcut.
 *    Optional shared secret via header  x-hook-token  (settings -> bridgeToken).
 *
 *  mode "bot"
 *    Official QQ 开放平台 bot credentials (appid + client secret). The adapter
 *    fetches an access token and polls channel messages with the v2 REST API.
 *    Requires your bot to be a member of the 频道.
 */
const { htmlToText } = require('../core/util');
const { normTs } = require('../core/timefmt');
const { makeItem } = require('../core/item');

const SOURCE = 'qq';
const LIVE_MSG = /开播|開播|直播中|開始直播|now live/i;
const LIVE_RE = /開播|开播|開催事|直播中|生放送|配信開始|開始します|開始です|now live|going live/i;
const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const API = 'https://api.sgroup.qq.com';

async function botToken(ctx) {
  const { cfg, state } = ctx;
  if (state.token && state.tokenExp > Date.now() + 60000) return state.token;
  const res = await ctx.http(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appId: cfg.botAppId, clientSecret: cfg.botSecret }),
    retries: 0,
  });
  const token = res.json?.access_token;
  if (!token) throw new Error(res.json?.error || res.json?.message || `token http ${res.status}`);
  state.token = token;
  state.tokenExp = Date.now() + (Number(res.json.expires_in) || 1800) * 1000;
  return token;
}

async function byBot(ctx) {
  const token = await botToken(ctx);
  const ids = (ctx.cfg.channelIds || []).filter(Boolean);
  if (!ids.length) throw new Error('未填写频道 channel id');
  const out = [];
  for (const ch of ids) {
    const res = await ctx.http(`${API}/channels/${ch}/messages?limit=20`, {
      // verified against api.sgroup.qq.com: the scheme is `QQBot <token>`
      // (`Bot` -> 11242 Token错误, `Bearer` -> 11241 格式错误)
      headers: { authorization: `QQBot ${token}` },
      retries: 0,
    });
    const list = res.json?.messages || (Array.isArray(res.json) ? res.json : null);
    if (!list) {
      ctx.state.lastError = `${ch}: ${res.json?.message || 'http ' + res.status}`;
      continue;
    }
    for (const m of list) {
      out.push(
        makeItem({
          source: SOURCE,
          accountId: m.guild_id || ctx.account.key,
          accountLabel: ctx.account.label || 'QQ 频道',
          nativeId: m.id,
          id: `${SOURCE}:${m.channel_id || ch}:${m.id}`,
          kind: 'post',
          title: m.author?.username ? `${m.author.username}` : 'QQ 频道消息',
          text: htmlToText(m.content || '', 500),
          url: `https://qun.qq.com/channels.html#/channel/${m.channel_id || ch}`,
          ts: m.timestamp || Date.now(),
          images: (m.attachments?.images || []).map((i) => i.url).slice(0, 3),
          author: m.author?.username || m.member?.nick || 'QQ',
          extra: { channelId: m.channel_id || ch, guildId: m.guild_id },
        })
      );
    }
  }
  return out;
}

function fromBridge(raw, account) {
  const body = raw || {};
  account = account || { key: 'qq-main', label: 'QQ 频道' };
  const text = body.text || body.content || body.message || '';
  const chan = body.channel || body.channel_id || body.group || '';
  // QQ desktop sends 16-digit MICROSECOND stamps; normTs resolves s/ms/µs/ns
  const parsedTs = normTs(body.ts);
  // if a ts was supplied but rejected (an id-shaped number, say), keep the item
  // usable but tell the UI the time is not real
  const ts = parsedTs || Date.now();
  const tsUnknown = !parsedTs && body.ts != null && body.ts !== '';
  const id = body.msg_id || body.id || `${chan}|${ts}|${String(text).slice(0, 40)}`;
  return makeItem({
    source: SOURCE,
    accountId: account.key,
    accountLabel: body.account_label || account.label || 'QQ 频道',
    nativeId: String(id),
    id: `${SOURCE}:${chan || 'bridge'}:${id}`,
    kind: body.kind === 'live' || body.kind === 'live_start' || LIVE_RE.test(String(text)) ? 'live_start' : 'post',
    title: body.title || (body.user ? `${body.user}` : 'QQ 频道消息'),
    text: htmlToText(text, 800),
    url: body.url || '',
    author: body.user || 'QQ',
    images: Array.isArray(body.images) ? body.images : [],
    ts,
    live: body.kind === 'live' || LIVE_RE.test(String(text)),
    extra: { via: 'bridge', channel: String(chan), talent: account.talent || null, timeUnknown: tsUnknown },
  });
}

function hintForBot(e) {
  if (e && (e.code === 11244 || /AccessToken/i.test(e.message || ''))) return 'access_token 无效或过期：检查 AppID / AppSecret。';
  if (e && (e.code === 11252 || /no permission|权限/i.test(e.message || ''))) return '机器人未获得该频道的消息权限（开放平台需申请「消息能力」）。';
  if (e && /http 404/i.test(e.message || '')) return '接口未开放给该应用：改用 gateway 模式（推送）。';
  return '';
}

/**
 * Third direct route: the user's own logged-in session on QQ's web 频道 client
 * (pd.qq.com). Needed because an official bot can only be added to channels you
 * control — for a streamer's channel you are a member of, your own session is
 * the only thing that can see it. DOM-first with several selector sets, and if
 * nothing matches it returns a DOM sample so the selector list can be extended.
 */
const SCRAPE = `(() => {
  const out = [];
  const SELS = [
    '[data-msg-id]', '[class*="message-item"]', '[class*="msg-item"]', '[class*="feed-item"]',
    '[class*="channel-msg"] li', '[class*="MsgElement"]', 'li[class*="msg"]', '[class*="msg-content"]',
  ];
  const seen = new Set();
  for (const sel of SELS) {
    document.querySelectorAll(sel).forEach((el) => {
      if (seen.has(el)) return;
      seen.add(el);
      const txt = (el.innerText || '').trim();
      if (!txt || txt.length > 800) return;
      const imgs = [...el.querySelectorAll('img[src^="https"]')].map((i) => i.src).slice(0, 3);
      const time = (el.querySelector('[class*="time"],[class*="date"],time') || {}).innerText || '';
      const author = (el.querySelector('[class*="author"],[class*="name"],[class*="nickname"],[class*="user-name"]') || {}).innerText || '';
      out.push({ id: el.getAttribute('data-msg-id') || '', text: txt.slice(0, 1200), author: (author || '').trim().slice(0, 60), time: (time || '').trim().slice(0, 40), images: imgs });
    });
    if (out.length >= 5) break;
  }
  const body = document.body ? document.body.innerText.slice(0, 200) : '';
  const classes = [...document.querySelectorAll('[class]')].map((e) => e.className).filter((c) => typeof c === 'string' && /msg|feed|chat|conv/i.test(c)).slice(0, 12);
  return JSON.stringify({ out, url: location.href, title: document.title, needLogin: /扫码|登录|login/i.test(body + document.title), bodySample: body, classes });
})()`;

async function bySession(ctx) {
  if (!ctx.browser || !ctx.browser.available) throw new Error('内置浏览器会话不可用（桌面端才有）');
  // pd.qq.com is QQ's official 频道 web client (verified: it serves
  // 「腾讯频道｜让热爱找到组织」). With ?join= style deep links, users can point the
  // session straight at the channel they follow.
  const url = (ctx.cfg.sessionUrl || 'https://pd.qq.com/').trim();
  const res = await ctx.browser.read(url, {
    waitSelector: '[class*="msg"], [class*="feed"], [data-msg-id], [class*="conv"], [class*="channel"]',
    script: SCRAPE,
    partition: 'persist:qq',
    scroll: 2,
    timeoutMs: 45000,
  });
  if (!res || res.error) throw new Error((res && res.error) || 'QQ 页面读取失败');
  if (res.needLogin && !(res.out || []).length) {
    const e = new Error('未登录 QQ 频道网页版');
    e.needLogin = true;
    throw e;
  }
  if (!(res.out || []).length) {
    const e = new Error('页面已加载但没抓到消息节点');
    e.sample = { url: res.url, title: res.title, classes: res.classes || [], body: res.bodySample || '' };
    throw e;
  }
  const acc = ctx.account || {};
  const talentKey = acc.talent || null;
  return (res.out || []).map((o) =>
    makeItem({
      source: SOURCE,
      accountId: acc.key || 'qq-main',
      accountLabel: acc.label || 'QQ 频道',
      talent: talentKey,
      nativeId: o.id || ('s:' + (ctx.account && ctx.account.key) + ':' + (o.time || '') + ':' + String(o.text || '').slice(0, 40)),
      kind: LIVE_MSG.test(o.text) ? 'live_start' : 'post',
      live: LIVE_MSG.test(o.text),
      title: o.author || acc.label || 'QQ 频道',
      text: htmlToText(o.text, 800),
      url: o.url || '',
      images: o.images || [],
      author: o.author || 'QQ',
      ts: o.time ? Date.parse(o.time) || Date.now() : Date.now(),
      extra: { via: 'session', page: res.url },
    })
  );
}

/** QQ 消息回溯：bot REST 模式用 msg_id 游标向更早取；推送类模式没有历史 */
async function loadOlder(ctx) {
  const { cfg, state, http, account } = ctx;
  if (cfg.mode !== 'bot') {
    return {
      items: [],
      hasMore: false,
      unsupported:
        cfg.mode === 'gateway'
          ? '官方网关只推送新消息，不提供历史；要回溯请在开放平台用「消息翻页」接口或改用 REST 模式'
          : '本地推送桥只收实时消息，历史无法回补',
    };
  }
  const ids = (cfg.channelIds && cfg.channelIds.length ? cfg.channelIds : (account && account.channelId ? [account.channelId] : [])).filter(Boolean);
  if (!ids.length) throw new Error('未填写频道 channel id');
  const token = await botToken(ctx);
  const prior = state.historyOlderThan || state.lastMsgId || null;
  const out = [];
  let hasMore = false;
  for (const ch of ids) {
    let pages = 0;
    let before = prior;
    do {
      const q = before ? `?limit=50&msg_id=${encodeURIComponent(before)}` : '?limit=50';
      const res = await http(`${API}/channels/${ch}/messages${q}`, { headers: { authorization: `QQBot ${token}` }, retries: 1 });
      const list = res.json && (res.json.messages || (Array.isArray(res.json) ? res.json : null));
      if (!list) {
        if (!out.length) {
          const e = new Error(res.json?.message || `http ${res.status}`);
          e.code = res.json?.code;
          throw e;
        }
        break;
      }
      const items = list.map((m) => fromBridge({ text: m.content, user: (m.author && m.author.username) || (m.member && m.member.nick) || 'QQ', channel: ch, ts: m.timestamp, msg_id: m.id, kind: /开播|开播|直播中|now live/i.test(m.content || '') ? 'live' : 'post' }, account || { key: ch, label: 'QQ 频道' }));
      out.push(...items);
      hasMore = list.length >= 50;
      before = list.length ? items[items.length - 1].nativeId : before;
      pages++;
    } while (hasMore && pages < 4);
    if (before) state.historyOlderThan = before;
  }
  state.lastMsgId = out.length ? out[0].nativeId : state.lastMsgId;
  state.coveredFromTs = Math.min(state.coveredFromTs || Date.now(), ...out.map((i) => Number(i.ts) || Date.now()));
  return { items: out, hasMore, mode: 'bot' };
}

module.exports = {
  source: SOURCE,
  label: 'QQ 频道',
  kind: 'push',
  icon: '🐧',
  pushOnly: true,
  history: true, // 仅 bot 模式；推送模式返回 unsupported 说明
  historyHow: 'REST 模式用 msg_id 游标向更早翻页；桥/网关模式只有实时消息',
  loadOlder,
  async check(ctx) {
    const { cfg } = ctx;
    if (cfg.mode === 'session') {
      try {
        const items = await bySession(ctx);
        return { items, ok: true, strategy: 'session', detail: `${items.length} 条消息（QQ 网页会话）`, hint: '' };
      } catch (e) {
        return {
          items: [],
          ok: false,
          strategy: 'session',
          detail: `会话抓取失败：${e.message}`,
          hint: e.needLogin
            ? '请在 设置 → QQ 频道 → 「登录 QQ 网页版」里扫码一次（会话会持久保存在本机）。'
            : e.sample
            ? `页面能打开但选择器没匹配上，把下面的 DOM 样本发回来即可补齐选择器：${JSON.stringify(e.sample).slice(0, 200)}`
            : '如果持续失败，改用官方网关或本地推送桥。',
        };
      }
    }
    if (cfg.mode === 'gateway' || cfg.mode === 'bot') {
      const gw = ctx.gateway || null;
      if (cfg.mode === 'bot') {
        // legacy REST polling: /channels/{id}/messages is a real (auth-gated) route,
        // but it needs 消息权限 approved; prefer gateway mode (push) when possible
        try {
          const items = await byBot(ctx);
          return { items, ok: true, detail: `${items.length} 条消息 (REST)`, strategy: 'bot' };
        } catch (e) {
          return { items: [], ok: false, detail: `REST 失败：${e.message}`, hint: hintForBot(e), strategy: 'bot' };
        }
      }
      if (!gw) return { items: [], ok: false, detail: 'gateway 未启动', hint: '填写 AppID / AppSecret 后保存设置。', strategy: 'gateway' };
      const s = gw.state;
      const liveish = s === 'ready' || s === 'resumed';
      return {
        items: [],
        ok: liveish || s === 'opening' || s === 'connecting',
        push: true,
        detail: liveish
          ? `官方网关已连接 · 事件 ${gw.stats ? gw.stats.events : 0} / 消息 ${gw.stats ? gw.stats.msgs : 0}` + (gw.stats && gw.stats.lastAt ? ` · 最近 ${new Date(gw.stats.lastAt).toLocaleTimeString()}` : '')
          : `网关 ${s}${gw.error ? '：' + gw.error : ''}`,
        hint: liveish ? '' : gw.error ? `${gw.error}  （检查 AppID/AppSecret、机器人是否已加入该频道、是否开通了消息权限）` : '正在连接官方网关…',
        strategy: 'gateway',
      };
    }
    const st = ctx.state || {};
    if (cfg.mode === 'clipboard') {
      const c = ctx.clip || null;
      const last = st.clip && st.clip.lastAt ? new Date(st.clip.lastAt).toLocaleTimeString() : '';
      return {
        items: [],
        push: true,
        ok: c ? !!c.running : true,
        detail: c && c.running
          ? `剪贴板捕获中 · 每 ${c.pollMs || 1200}ms${last ? ` · 最近收录 ${last}` : ''}`
          : '选择「剪贴板捕获」后自动运行（复制一条 QQ 消息即可入库）',
        hint: c && !c.running ? '未运行：把接入方式设为 clipboard 并保存。' : (st.clip && st.clip.lastText ? `最近收录：${String(st.clip.lastText).slice(0, 40)}` : ''),
        strategy: 'clipboard',
      };
    }
    const port = Number(cfg.bridgePort) || 8789;
    const live = ctx.qqBridge || null; // actual listener, reported by the host
    const lastAt = (live && live.stats && live.stats.lastAt) || (st.bridge && st.bridge.lastAt) || 0;
    const rejected = (live && live.stats && live.stats.rejected) || 0;
    let detail;
    if (live && live.running) {
      detail = `监听中 127.0.0.1:${port} · 收到 ${live.stats ? live.stats.received : '?'} 条` + (lastAt ? ` · 最近 ${new Date(lastAt).toLocaleTimeString()}` : '');
    } else if (live && live.error) {
      detail = `未监听：${live.error}`;
    } else {
      detail = `等待推送 → POST http://127.0.0.1:${port}/qq`;
    }
    return {
      // messages arrive throughManager.ingest() straight from the bridge, so a
      // poll only reports listener health
      items: [],
      push: true,
      ok: !live || !!live.running,
      detail,
      hint: live && !live.running
        ? '端口可能被占用：换一个 bridgePort，或先停掉占用程序后重新保存设置。'
        : rejected
        ? `最近 ${rejected} 次推送因 token 不符被拒绝`
        : st.bridge && st.bridge.error
        ? `最近一次推送被拒：${st.bridge.error}`
        : '',
      strategy: 'bridge',
    };
  },
  fromBridge,
};
