'use strict';
/**
 * Every main -> renderer touch has to survive the window being destroyed.
 *
 * Why this file exists: `win?.webContents.send(...)` is NOT safe in Electron —
 * the optional chain only guards a null reference, while reading `.webContents`
 * on a destroyed BrowserWindow *throws* `TypeError: Object has been destroyed`.
 * That crashed users who closed the window while a poll was finishing.
 */

/** true only when the window exists and its webContents are usable */
function alive(getWin) {
  try {
    const win = typeof getWin === 'function' ? getWin() : getWin;
    if (!win || win.isDestroyed()) return false;
    const wc = win.webContents;
    return !!wc && !wc.isDestroyed();
  } catch {
    return false;
  }
}

/** fire-and-forget IPC to the renderer; silently drops if the window is gone */
function send(getWin, channel, payload) {
  try {
    if (!alive(getWin)) return false;
    (typeof getWin === 'function' ? getWin() : getWin).webContents.send(channel, payload);
    return true;
  } catch {
    return false;
  }
}

/** run an action against the live window (show/focus/overlay/…), or no-op */
function withWin(getWin, fn) {
  try {
    if (!alive(getWin)) return undefined;
    return fn(typeof getWin === 'function' ? getWin() : getWin);
  } catch {
    return undefined;
  }
}

/** await an expression against the live webContents (executeJavaScript/capturePage) */
async function wcCall(getWin, fn) {
  try {
    if (!alive(getWin)) throw new Error('window is gone');
    return await fn((typeof getWin === 'function' ? getWin() : getWin).webContents);
  } catch (e) {
    return { __error: e.message };
  }
}

/**
 * Safety net installed by the main process. `Object has been destroyed` is a
 * benign race between a finishing async poll and a window closing — it must not
 * kill a running monitor or pop a modal error at the user.
 * Anything else is re-thrown so real bugs still surface.
 */
function makeDeadObjectGuard(log) {
  const DEAD = /Object has been destroyed|ERR_OBJECT_DESTROYED|webContents/i;
  return function guard(err) {
    const msg = (err && err.message) || String(err);
    if (DEAD.test(msg) && /destroyed/i.test(msg)) {
      log && log(`Ignored a closed-window race: ${msg}`);
      return true; // handled
    }
    return false; // caller should use the default behaviour
  };
}

/**
 * The exact handler shape the main process attaches to every WebContents.
 * Extracted so the "Object has been destroyed" regression is unit-testable:
 * a listener firing on a dying contents must never throw out of the emitter.
 */
function makeNavigateGuard(getWin, openExternal) {
  return function onWillNavigate(ev, url) {
    let isMain = false;
    try {
      isMain = alive(getWin) && ev.sender === (typeof getWin === 'function' ? getWin() : getWin).webContents;
    } catch {
      isMain = false;
    }
    if (!isMain) return false;
    if (typeof url === 'string' && url.startsWith('file://')) return false;
    ev && typeof ev.preventDefault === 'function' && ev.preventDefault();
    try {
      const r = openExternal(url);
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch {}
    return true;
  };
}

module.exports = { alive, send, withWin, wcCall, makeDeadObjectGuard, makeNavigateGuard };
