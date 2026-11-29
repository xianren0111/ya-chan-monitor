'use strict';
/**
 * Core utilities shared by all adapters — deliberately Electron-free so the
 * same monitoring engine can run headless (scripts/headless.js) and be probed
 * from the CLI (scripts/probe.js).
 */

/**
 * Which proxy (if any) to use. Precedence: explicit opts.proxy (from 设置→网络) then the
 * usual environment variables. Bilibili/X/YouTube are all blocked or unstable in some
 * regions, and Node's global fetch ignores system proxy settings entirely - that is why
 * "my browser opens x.com fine but the app gets nothing".
 */
let configuredProxy = '';
function logText(value) {
  // Preserve upstream messages and identifiers without relying on console encoding.
  return String(value).replace(/[^\x00-\x7f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

/** set from 设置 → 网络代理; '' = direct. The host keeps its own connection cache. */
function setProxy(url) {
  configuredProxy = String(url || '').trim();
  return configuredProxy;
}
function getProxy() {
  return configuredProxy;
}

function envProxy(url) {
  if (typeof process === 'undefined' || !process.env) return '';
  const secure = /^https:/i.test(String(url));
  return (
    (secure ? process.env.HTTPS_PROXY || process.env.https_proxy : '') || process.env.HTTP_PROXY || process.env.http_proxy || ''
  );
}

/** describe a low-level failure in Chinese so the status line is actionable */
function netReason(e) {
  const code = (e && (e.code || (e.cause && e.cause.code))) || '';
  const msg = String((e && (e.message || '')) + ' ' + ((e && e.cause && e.cause.message) || ''));
  if (/ENOTFOUND|EAI_AGAIN/.test(code + msg)) return 'DNS 解析失败（域名被污染或无网络）';
  if (/ECONNREFUSED/.test(code + msg)) return '连接被拒绝（代理未监听？请检查 设置 → 网络代理）';
  if (/EPROXYREFUSE/.test(code + msg)) return msg;
  if (/UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|timeout|AbortError/.test(code + msg)) return '连接超时（该域名在当前网络不可达，需要代理）';
  if (/ECONNRESET|EPIPE|socket hang up|other side closed/i.test(code + ' ' + msg)) return '连接被中断（典型的中断/阻断特征，通常走代理可解决）';
  if (/CERT|self-signed|unable to verify/i.test(code + msg)) return 'TLS 证书校验失败（代理设备证书？）';
  if (/fetch failed/.test(msg)) return '无法建立连接（当前网络多为需要代理）';
  return msg.slice(0, 90) || '网络错误';
}

/**
 * Proxies are implemented by the HOST, never here: this file is bundled into the
 * browser/WebView engine where require('http'/'tls') does not exist. Electron injects a
 * net.request-based transport (which honours session.setProxy); the WebView keeps using
 * fetch, and Chromium routes that through the system proxy on its own.
 */
let hostRaw = null;
function setRawRequest(fn) {
  hostRaw = typeof fn === 'function' ? fn : null;
  return !!hostRaw;
}
function hasRawRequest() {
  return !!hostRaw;
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** fetch with timeout + bounded retries; never throws network errors, returns {ok,...} */
async function http(url, opts = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = 20000,
    retries = 2,
  } = opts;

  let lastErr;
  const proxy = opts.noProxy ? '' : opts.proxy || configuredProxy || envProxy(url);
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (proxy && hostRaw) {
      // host transport (Electron net + configured proxy). Without it we fall through to
      // fetch, which still works for direct networks and system-proxy browsers.
      try {
        const r = await hostRaw(url, { ...opts, proxy });
        const status = (r && r.status) || 0;
        if (opts.raw && r && r.body != null) {
          const buf = Buffer.isBuffer(r.body) ? r.body : Buffer.from(r.body);
          return { ok: status >= 200 && status < 300, status, body: buf, headers: (r && r.headers) || {}, proxied: true };
        }
        const text = String((r && r.text) || '');
        if (status >= 200 && status < 300) {
          return { ok: true, status, text, json: safeJson(text), headers: (r && r.headers) || {}, proxied: true };
        }
        const out = { ok: false, status, text, json: safeJson(text), headers: (r && r.headers) || {}, proxied: true };
        out.error = status ? `HTTP ${status}` : ((r && r.error) || '代理请求失败');
        if (status >= 400 && status < 500 && status !== 429) return out;
        lastErr = Object.assign(new Error(out.error), { status });
        if (attempt < retries) await sleep(400 * (attempt + 1));
        continue;
      } catch (e) {
        lastErr = e;
        if (attempt < retries) await sleep(400 * (attempt + 1));
        continue;
      }
    }
    // A proxy was configured but this host cannot tunnel: say so on every result instead
    // of silently making the direct connection the user asked us to avoid.
    if (proxy && !hostRaw) {
      const note = `已配置代理 ${proxy}，但当前运行环境不支持代理通道，本次为直连`;
      try {
        const direct = await fetch(url.replace(/^/, ''), { method: opts.method || 'GET', headers: { 'user-agent': UA, ...(opts.headers || {}) }, body: opts.body, signal: AbortSignal.timeout(opts.timeoutMs || 20000), redirect: 'follow' });
        const text = await direct.text();
        const out = { ok: direct.ok, status: direct.status, text, json: safeJson(text), headers: hdrsOf(direct), proxyIgnored: true, note };
        if (!direct.ok) out.error = `HTTP ${direct.status}`;
        return out;
      } catch (e) {
        const err = new Error(`${netReason(e)}（${note}）`);
        err.proxyIgnored = true;
        throw err;
      }
      function hdrsOf(res) {
        const h = {};
        try { res.headers.forEach((v, k) => { h[k] = v; }); } catch { /* ignore */ }
        return h;
      }
    }
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        headers: { 'user-agent': UA, ...headers },
        body,
        signal: ac.signal,
        redirect: 'follow',
      });
      clearTimeout(t);
      const buf = Buffer.from(await res.arrayBuffer());
      // images must not be decoded as utf8 and re-encoded: Telegram uploads need bytes
      if (opts.raw) {
        return { ok: res.ok, status: res.status, body: buf, headers: hdrs(res) };
      }
      const text = buf.toString('utf8');
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status}`);
        lastErr.status = res.status;
        lastErr.body = text.slice(0, 400);
        // 4xx (except 429) will not fix itself -> stop retrying
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          const out = { ok: false, status: res.status, text, json: safeJson(text), headers: hdrs(res) };
          out.error = lastErr.message;
          return out;
          out.error = lastErr.message;
          return out;
        }
        continue;
      }
      return {
        ok: true,
        status: res.status,
        text,
        // always attempt JSON (these APIs are JSON-first; a few reply with the
        // right content-type but a wrong body, so fall back based on content too)
        json: safeJson(text),
        headers: hdrs(res),
      };
    } catch (e) {
      clearTimeout(t);
      lastErr = e;
      if (attempt < retries) await sleep(400 * (attempt + 1));
    }
  }
  if (lastErr && lastErr.__httpRes) return lastErr.__httpRes;
  const err = new Error(lastErr ? netReason(lastErr) : 'request failed');
  if (configuredProxy && !hostRaw) err.message += '（已设置代理，但当前运行环境未启用代理通道）';
  err.causeCode = (lastErr && (lastErr.code || (lastErr.cause && lastErr.cause.code))) || '';
  err.network = true;
  err.status = lastErr && lastErr.status;
  throw err;

  function hdrs(res) {
    const h = {};
    res.headers.forEach((v, k) => (h[k] = v));
    return h;
  }
}

function safeJson(t) {
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Bilibili-style "get JSON payload, tolerate both code:0 and code:0-but-empty" */
function biliData(res, key = null) {
  if (!res || !res.json) return null;
  if (res.json.code !== 0) return null;
  return key ? res.json.data?.[key] ?? null : res.json.data;
}

/** Very small XML helpers for YouTube RSS / generic RSS (avoids an XML dep). */
function xmlItems(xml) {
  const out = [];
  const re = /<entry[\s>][\s\S]*?<\/entry>|<item[\s>][\s\S]*?<\/item>/g;
  let m;
  while ((m = re.exec(xml))) out.push(m[0]);
  return out;
}
function xmlTag(block, ...names) {
  for (const n of names) {
    const m =
      block.match(new RegExp(`<${n}[^>]*>([\\s\\S]*?)</${n}>`)) ||
      block.match(new RegExp(`<${n}([^>]*)/>`));
    if (m) return decodeEntities(m[1] === undefined ? '' : m[1]);
  }
  return '';
}
function xmlAttr(block, tagName, attr) {
  const re = new RegExp(`<${tagName}[^>]*>`, 'g');
  const m = block.match(re);
  if (!m) return '';
  const a = m[0].match(new RegExp(`${attr}="([^"]*)"`));
  return a ? decodeEntities(a[1]) : '';
}
function decodeEntities(s) {
  if (!s) return '';
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** strip tags from RSS/HTML descriptions, collapse whitespace */
function htmlToText(html, maxLen = 600) {
  if (!html) return '';
  const txt = decodeEntities(String(html))
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return txt.length > maxLen ? txt.slice(0, maxLen) + '…' : txt;
}

function imgsFromHtml(html, limit = 4) {
  const out = [];
  if (!html) return out;
  const re = /<img[^>]+src="([^"]+)"/g;
  let m;
  while ((m = re.exec(html)) && out.length < limit) {
    const src = decodeEntities(m[1]);
    if (src.startsWith('//')) out.push('https:' + src);
    else if (/^https?:/.test(src)) out.push(src);
  }
  return out;
}

const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
const nowSec = () => Math.floor(Date.now() / 1000);

/** stable-ish hash for ids built from free text */
function hash(str) {
  let h = 5381;
  for (let i = 0; i < String(str).length; i++) h = ((h << 5) + h + String(str).charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/** Relative-time friendly parse: returns ms epoch or 0 */
function toMs(value) {
  // delegates to timefmt.normTs: handles seconds / ms / µs / ns and digit strings
  const { normTs } = require('./timefmt');
  const n = normTs(value);
  if (n) return n;
  if (!value && value !== 0) return 0;
  if (typeof value === 'string') {
    const { parseCNDate } = require('./timefmt');
    const p = parseCNDate(value);
    if (p) return p;
  }
  const t = Date.parse(value);
  return Number.isNaN(t) ? 0 : t;
}

module.exports = {
  UA,
  logText,
  http,
  setProxy,
  setRawRequest,
  hasRawRequest,
  getProxy,
  envProxy,
  netReason,
  sleep,
  biliData,
  xmlItems,
  xmlTag,
  xmlAttr,
  decodeEntities,
  htmlToText,
  imgsFromHtml,
  clamp,
  nowSec,
  hash,
  toMs,
};
