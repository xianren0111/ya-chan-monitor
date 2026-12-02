'use strict';
/**
 * Hidden Chromium sessions used as the "real browser" fallback for sources that
 * block plain HTTP scrapers (X profile timeline, Bilibili dynamics).
 * Each site gets its own persistent partition, so one interactive login is reused
 * by every poll. Reads run in an invisible window: navigate -> wait -> evaluate.
 */
const { BrowserWindow, session } = require('electron');

const PARTITIONS = { x: 'persist:x', bilibili: 'persist:bilibili', twitch: 'persist:twitch', qq: 'persist:qq', missevan: 'persist:missevan' };
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function isLivePlaybackRequest(details) {
  if (details.resourceType === 'media') return true;
  try {
    const url = new URL(details.url);
    const host = url.hostname.toLowerCase();
    if (host === 'usher.ttvnw.net' || host.endsWith('.hls.ttvnw.net')) return true;
    if (url.hostname.toLowerCase() === 'api.live.bilibili.com' &&
        /^\/(?:xlive\/web-room\/v[12]\/index\/getRoomPlayInfo|room\/v1\/Room\/playUrl)$/i.test(url.pathname)) return true;
    return /\.(?:flv|m3u8|m4s|ts)(?:$|\/)/i.test(url.pathname);
  } catch {
    return false;
  }
}

async function applySessionProxy(proxy, log) {
  const sessions = [
    ['default', () => session.defaultSession],
    ...Object.entries(PARTITIONS).map(([key, partition]) => [key, () => session.fromPartition(partition)]),
  ];
  await Promise.all(sessions.map(async ([key, getSession]) => {
    try {
      await getSession().setProxy(proxy ? { mode: 'fixed_servers', proxyRules: proxy } : { mode: 'system' });
    } catch (e) {
      log(`Browser session proxy failed (${key}): ${e.message}`, 'warn');
    }
  }));
}

class BrowserPool {
  constructor(opts = {}) {
    this.windows = new Map(); // partition -> {win, busy}
    this.queues = new Map(); // partition -> tail of the promise chain
    this.lastError = null;
    this.log = opts.log || (() => {});
    this.enabled = opts.enabled !== false;
    this.quitting = false;
  }

  get available() {
    return this.enabled;
  }

  ses(partition) {
    return session.fromPartition(partition || 'persist:bilibili');
  }

  win(partition) {
    if (this.quitting) throw new Error('应用正在退出');
    const key = partition || 'persist:bilibili';
    if (this.windows.has(key)) {
      const e = this.windows.get(key);
      if (e.win.isDestroyed()) {
        this.windows.delete(key);
      } else return e;
    }
    const win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 900,
      webPreferences: {
        partition: key,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        offscreen: false,
        backgroundThrottling: false,
      },
    });
    win.webContents.setUserAgent(UA);
    win.webContents.setAudioMuted(true);
    const entry = { win, busy: false, suppressMedia: false };
    if (key === PARTITIONS.bilibili || key === PARTITIONS.twitch) {
      const webContentsId = win.webContents.id;
      win.webContents.session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
        callback({ cancel: entry.suppressMedia && details.webContentsId === webContentsId && isLivePlaybackRequest(details) });
      });
    }
    this.windows.set(key, entry);
    return entry;
  }

  /**
   * Load `url`, wait for `waitSelector` or `waitExpression`, then evaluate `script`
   * (must return a JSON string or a plain value). Optionally scroll N times.
   * `captureEachScroll` evaluates the script before scrolling and after each pass,
   * so scripts can accumulate rows from virtualized timelines.
   * `scrollViewport` advances through visible cards instead of jumping to the bottom.
   */
  async read(url, opts = {}) {
    if (!this.enabled) return { error: 'browser session disabled' };
    const key = opts.partition || 'persist:bilibili';
    // one document at a time per partition: concurrent polls queue instead of failing
    const run = () => this._read(url, opts, key);
    const prev = this.queues.get(key) || Promise.resolve();
    const next = prev.then(run, run);
    const tail = next.then(() => {}, () => {});
    this.queues.set(key, tail);
    tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return next;
  }

  async _read(url, opts, key) {
    let entry;
    try {
      entry = this.win(key);
    } catch (e) {
      return { error: e.message };
    }
    if (entry.busy) return { error: 'browser session busy' };
    entry.busy = true;
    entry.suppressMedia = !!opts.preventPlayback;
    const wc = entry.win.webContents;
    const timeout = setTimeout(() => {
      try {
        wc.stop();
      } catch {}
    }, opts.timeoutMs || 45000);
    try {
      // hidden windows often report ERR_ABORTED on a redirect chain (locale /
      // login redirects) while the page actually loads, so treat it as soft
      await wc.loadURL(url, { userAgent: UA, extraHeaders: 'accept-language: ja,en;q=0.8\r\n' }).catch((e) => {
        if (!/ERR_ABORTED/.test(e.message)) throw e;
      });
      if (wc.isDestroyed()) throw new Error('browser window was closed');
      if (opts.waitSelector || opts.waitExpression) {
        await waitFor(wc, opts.waitSelector, opts.waitMs || 20000, opts.waitExpression).catch((e) => {
          throw new Error(`selector not found: ${opts.waitSelector || 'page condition'} (${e.message})`);
        });
      }
      if (opts.captureEachScroll && opts.script) {
        await new Promise((r) => setTimeout(r, 900));
        await wc.executeJavaScript(opts.script, true);
      }
      for (let i = 0; i < (opts.scroll || 0); i++) {
        await wc.executeJavaScript(opts.scrollViewport
          ? 'window.scrollBy(0, window.innerHeight * 0.8); "ok"'
          : 'window.scrollTo(0, document.body.scrollHeight); "ok"');
        await new Promise((r) => setTimeout(r, 900));
        if (opts.captureEachScroll && opts.script) await wc.executeJavaScript(opts.script, true);
      }
      if (!opts.script) return { html: await wc.executeJavaScript('document.documentElement.outerHTML') };
      const raw = await wc.executeJavaScript(opts.script, true);
      if (typeof raw === 'string') {
        try {
          return JSON.parse(raw);
        } catch {
          return { raw };
        }
      }
      return raw || {};
    } catch (e) {
      this.lastError = e.message;
      return { error: e.message };
    } finally {
      clearTimeout(timeout);
      let releaseFailed = false;
      if (opts.preventPlayback && !wc.isDestroyed()) {
        let releaseTimer;
        try {
          await Promise.race([
            wc.loadURL('about:blank'),
            new Promise((_, reject) => { releaseTimer = setTimeout(() => reject(new Error('timeout')), 5000); }),
          ]);
        } catch (e) {
          releaseFailed = true;
          this.log(`Browser session could not release live page: ${e.message}`, 'warn');
        } finally {
          clearTimeout(releaseTimer);
        }
      }
      entry.suppressMedia = releaseFailed;
      entry.busy = false;
    }
  }

  /** Visible window so the user can log in once (X / Bilibili). Resolves when closed. */
  openLogin(partitionKey, url, onDone) {
    const partition = PARTITIONS[partitionKey] || 'persist:bilibili';
    const win = new BrowserWindow({
      width: 1080,
      height: 800,
      title: `登录 ${partitionKey}`,
      autoHideMenuBar: true,
      webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    win.webContents.setUserAgent(UA);
    win.loadURL(url);
    win.on('closed', () => onDone && onDone(partition));
    return win;
  }

  async cookieHeader(partitionKey) {
    const partition = PARTITIONS[partitionKey] || 'persist:bilibili';
    try {
      const cookies = await this.ses(partition).cookies.get({});
      return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    } catch {
      return '';
    }
  }

  async loggedIn(partitionKey, url, probe) {
    const r = await this.read(url, { waitSelector: probe.selector, script: probe.script, timeoutMs: 25000 });
    return r && !r.error ? r : { error: (r && r.error) || 'not logged in' };
  }

  async destroy() {
    this.quitting = true;
    for (const { win } of this.windows.values()) {
      try {
        win.destroy();
      } catch {}
    }
    this.windows.clear();
  }
}

function waitFor(wc, selector, ms, expression) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const found = await wc.executeJavaScript(
          expression ? `Boolean(${expression})` : `!!document.querySelector(${JSON.stringify(selector)})`,
          true
        );
        if (found) return resolve(true);
      } catch {}
      if (Date.now() - start > ms) return reject(new Error('timeout'));
      setTimeout(tick, 500);
    };
    tick();
  });
}

module.exports = { BrowserPool, PARTITIONS, applySessionProxy };
