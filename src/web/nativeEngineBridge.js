'use strict';

/* Native views communicate with the existing engine without exposing manager internals. */
function createNativeEngineBridge(api) {
  const methods = new Set([
    'state', 'feed', 'monitors', 'monitorAdd', 'monitorRemove', 'markRead', 'clearFeed', 'housekeepQQ', 'setSettings',
    'loadOlder', 'resync', 'integrity', 'tgStatus', 'tgTest', 'tgSend',
    'tgSetChat', 'tgStart', 'tgStop', 'tgMute', 'history', 'qqClipTest',
    'qqClipStatus', 'clipCandidates', 'adoptCandidate', 'check',
    'loginBrowser', 'browserStatus', 'inspectTalent', 'addTalent',
    'testForward', 'forwardStats', 'mobileStatus', 'exportJson', 'logTail',
    'pause', 'notifPermission',
  ]);
  const pending = new Map();

  function start(id, method, args) {
    if (typeof id !== 'string' || !id || pending.has(id)) throw new Error('Invalid or duplicate request ID');
    const request = Promise.resolve().then(() => {
      if (!methods.has(method) || typeof api[method] !== 'function') throw new Error('Unsupported engine method');
      if (!Array.isArray(args)) throw new Error('Engine arguments must be an array');
      return api[method](...args);
    }).then((value) => JSON.stringify({ ok: true, value: value === undefined ? null : value }))
      .catch((error) => JSON.stringify({ ok: false, error: String(error && error.message || error) }));
    pending.set(id, { request, result: null });
    request.then((result) => {
      const entry = pending.get(id);
      if (entry && entry.request === request) entry.result = result;
    });
  }

  function take(id) {
    const entry = pending.get(id);
    if (!entry || !entry.result) return null;
    pending.delete(id);
    return entry.result;
  }

  function cancel(id) {
    pending.delete(id);
  }

  return { start, take, cancel };
}

if (typeof module !== 'undefined' && module.exports) module.exports = { createNativeEngineBridge };
if (typeof window !== 'undefined' && window.yw) window.YWNativeEngineBridge = createNativeEngineBridge(window.yw);
