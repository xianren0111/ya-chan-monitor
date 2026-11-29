'use strict';
/**
 * Read-only LAN endpoints so a phone browser (or a Home Assistant / Tasker widget)
 * can show what the desktop engine already knows. Binds 0.0.0.0 only when the
 * user turns it on in 设置; a token is required for anything but /healthz.
 *
 *   GET  /healthz                 -> {ok:true}
 *   GET  /?token=...              -> mobile timeline HTML (server-rendered)
 *   GET  /api/state?token=...     -> {items, live, statuses, talents}
 *   POST /qq?token=...            -> same push endpoint as the local bridge
 */
const http = require('http');
const { htmlEscape } = { htmlEscape: (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])) };

const CSS =
  ":root{color-scheme:dark}body{margin:0;background:#071018;color:#e8f3f4;font:15px/1.5 system-ui,'Noto Sans CJK JP',sans-serif}" +
  'header{position:sticky;top:0;background:#0e1e29;border-bottom:1px solid #1e3646;padding:10px 14px;display:flex;gap:8px;align-items:center}' +
  'h1{font-size:15px;margin:0;flex:1}.pill{font:600 11px/1 monospace;padding:4px 7px;border-radius:6px;background:#14303c;color:#5fe3c0}' +
  '.live{background:#ff5f6d;color:#1a0004}.card{margin:10px 12px;padding:12px 13px;border:1px solid #1e3646;border-radius:12px;background:#0c1a22}' +
  '.card.live{border-color:#ff5f6d66;background:#1b1118}.meta{display:flex;gap:8px;align-items:center;font-size:12px;color:#9fb6bf;margin-bottom:6px;flex-wrap:wrap}' +
  '.tag{font:700 10px/1 monospace;letter-spacing:.06em;padding:4px 6px;border-radius:5px;background:#132c39;text-transform:uppercase}' +
  '.txt{white-space:pre-wrap;word-break:break-word;font-size:14.5px}a{color:#5fe3c0;text-decoration:none}.when{margin-left:auto}' +
  '.imgs{display:flex;gap:6px;margin-top:8px;overflow:auto}.imgs img{height:92px;border-radius:8px}.empty{padding:40px 16px;color:#6c8692;text-align:center}';

class MobileServer {
  constructor({ port, token, getData, onPush, log }) {
    const p = Number(port);
    this.port = Number.isFinite(p) && p >= 0 && p < 65536 ? p : 8790; // 0 = ephemeral (tests)
    this.token = token || '';
    this.getData = getData;
    this.onPush = onPush;
    this.log = log || (() => {});
    this.server = null;
    this.stats = { requests: 0, lastAt: 0, pushes: 0 };
  }

  authorized(req, url) {
    if (!this.token) return true; // loopback-only mode
    const q = (url.split('?')[1] || '').split('&').find((p) => p.startsWith('token='));
    const hdr = req.headers['x-view-token'] || '';
    return (q ? decodeURIComponent(q.slice(6)) : '') === this.token || hdr === this.token;
  }

  start() {
    if (this.server) return Promise.resolve(true);
    this.server = http.createServer((req, res) => this.handle(req, res));
    return new Promise((resolve) => {
      this.server.once('error', (e) => {
        this.stats.lastError = e.code || e.message;
        this.log(`Mobile page startup failed: ${e.code || e.message}`);
        this.server = null;
        resolve(false);
      });
      // 0.0.0.0 so a phone on the same Wi-Fi can reach it; only with a token set
      this.server.listen(this.port, this.token ? '0.0.0.0' : '127.0.0.1', () => {
        this.log(`Mobile page: http://${this.lanAddress()}:${this.port}${this.token ? '/?token=...' : '/'} (${this.token ? 'token protected' : 'localhost only'})`);
        resolve(true);
      });
    });
  }

  lanAddress() {
    const os = require('os');
    for (const arr of Object.values(os.networkInterfaces())) {
      for (const i of arr || []) if (i.family === 'IPv4' && !i.internal) return i.address;
    }
    return '127.0.0.1';
  }

  stop() {
    if (this.server) this.server.close();
    this.server = null;
  }

  async handle(req, res) {
    const url = req.url || '/';
    const path = url.split('?')[0];
    this.stats.requests++;
    this.stats.lastAt = Date.now();
    const send = (code, type, body) => {
      res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'sniff' });
      res.end(body);
    };
    if (path === '/healthz') return send(200, 'application/json', JSON.stringify({ ok: true, service: 'yachan-watch-mobile' }));
    if (!this.authorized(req, url)) return send(401, 'application/json', JSON.stringify({ ok: false, error: 'unauthorized' }));
    const data = this.getData ? this.getData() : {};
    if (path === '/api/state') return send(200, 'application/json', JSON.stringify({ generatedAt: Date.now(), ...data }));
    if (path === '/qq' && req.method === 'POST') {
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > 2e6) return send(413, 'text/plain', 'too large');
        chunks.push(c);
      }
      let payload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        payload = { text: Buffer.concat(chunks).toString('utf8').slice(0, 800) };
      }
      if (!this.onPush) return send(503, 'application/json', JSON.stringify({ ok: false, error: 'push disabled' }));
      const r = this.onPush(payload);
      this.stats.pushes++;
      return send(200, 'application/json', JSON.stringify({ ok: true, accepted: r && r.ok !== false }));
    }
    if (path === '/' || path === '/index.html') return send(200, 'text/html; charset=utf-8', renderPage(data));
    return send(404, 'text/plain', 'not found');
  }
}

function renderPage(data) {
  const live = (data.live || []).filter((r) => r.live);
  const items = (data.items || []).slice(0, 60);
  const SRC = { twitter: '𝕏 推文', bilibiliDynamic: 'B站动态', bilibiliLive: 'LIVE', youtube: 'YouTube', qq: 'QQ 频道', test: '测试' };
  const body = items
    .map((i) => {
      const isLive = String(i.kind).startsWith('live') || i.live;
      return `<article class="card${isLive ? ' live' : ''}">
        <div class="meta"><span class="tag">${htmlEscape(SRC[i.source] || i.source)}</span>
        <b>${htmlEscape(i.accountLabel || '')}</b>
        <span class="when">${htmlEscape(relTime(i.ts))}</span></div>
        ${i.title ? `<div class="txt"><b>${htmlEscape(i.title)}</b></div>` : ''}
        <div class="txt">${htmlEscape(String(i.text || '').slice(0, 700))}</div>
        ${(i.images || []).filter(isHttp).length ? `<div class="imgs">${i.images.filter(isHttp).slice(0, 4).map((u) => `<img loading="lazy" src="${htmlEscape(u)}" alt="">`).join('')}</div>` : ''}
        ${isHttp(i.url) ? `<div class="meta"><a href="${htmlEscape(i.url)}" rel="noopener noreferrer">打开原文 ↗</a></div>` : ''}
      </article>`;
    })
    .join('');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#071018"><title>やーちゃん Watch · 手机</title>
<style>${CSS}</style></head><body>
<header><h1>やーちゃん Watch</h1>
${live.length ? `<span class="pill live">🔴 ${live.length} 直播中</span>` : '<span class="pill">待播</span>'}
<span class="pill">${items.length} 条</span></header>
${live.length ? live.map((r) => `<article class="card live"><div class="meta"><span class="tag">LIVE</span><b>${htmlEscape(r.label)}</b><span class="when">${r.startedAt ? htmlEscape(relTime(r.startedAt)) + '起' : ''}</span></div><div class="txt">${htmlEscape(r.title || '')}</div><div class="meta"><a href="${htmlEscape(r.url)}">进入直播间 ↗</a></div></article>`).join('') : ''}
${body || '<p class="empty">还没有内容。桌面端首次轮询会静默建立基线。</p>'}
<p class="empty" style="font-size:12px">只读视图 · 刷新获取最新 · 数据仍由桌面端本机处理</p>
</body></html>`;
}

/** only ever emit http(s) links into the page */
const isHttp = (u) => /^https?:\/\//i.test(String(u || ''));
const safeUrl = (u) => (isHttp(u) ? String(u) : '#');

function relTime(ts) {
  const m = Math.round((Date.now() - Number(ts || 0)) / 60000);
  if (!Number.isFinite(m) || m < 0) return '刚刚';
  if (m < 1) return '刚刚';
  if (m < 60) return `${m} 分钟前`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.round(h / 24)} 天前`;
}

module.exports = { MobileServer };
