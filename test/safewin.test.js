'use strict';
/**
 * Regression tests for the crash the user hit:
 * "Uncaught Exception: TypeError: Object has been destroyed" (Windows, portable build).
 */
const test = require('node:test');
const assert = require('node:assert');
const { alive, send, withWin, wcCall, makeDeadObjectGuard } = require('../src/main/safeWin');

// an Electron BrowserWindow that has been destroyed: .webContents getter THROWS
const destroyedWindow = {
  isDestroyed: () => true,
  get webContents() {
    throw new TypeError('Object has been destroyed');
  },
};
// a live window
const posted = [];
const liveWindow = {
  isDestroyed: () => false,
  webContents: { isDestroyed: () => false, send: (c, p) => posted.push([c, p]), executeJavaScript: async () => 'ok' },
};
// a pathological window: reports alive but its webContents is already gone
const torn = {
  isDestroyed: () => false,
  get webContents() {
    throw new TypeError('Object has been destroyed');
  },
};

test('alive(): false for null, destroyed, and throwing windows — never rethrows', () => {
  assert.equal(alive(() => null), false);
  assert.equal(alive(() => undefined), false);
  assert.equal(alive(() => destroyedWindow), false, 'destroyed window must not throw out of alive()');
  assert.equal(alive(() => torn), false, 'a getter that throws is treated as dead');
  assert.equal(alive(() => liveWindow), true);
  assert.equal(alive(liveWindow), true, 'accepts a raw window too');
});

test('send(): silently drops when the window is gone (the old code crashed here)', () => {
  assert.equal(send(() => destroyedWindow, 'feed:new', { a: 1 }), false);
  assert.equal(send(() => torn, 'engine:status', {}), false);
  assert.equal(send(() => null, 'x', 1), false);
  assert.equal(posted.length, 0, 'nothing was delivered');
  assert.equal(send(() => liveWindow, 'feed:new', { item: 5 }), true);
  assert.deepEqual(posted[0], ['feed:new', { item: 5 }]);
});

test('withWin()/wcCall(): no-op on dead windows, work on live ones', async () => {
  assert.equal(withWin(() => destroyedWindow, (w) => w.webContents.send('q')), undefined, 'no throw, no action');
  assert.equal(withWin(() => liveWindow, (w) => (w.webContents.send('ran', 1), 'ran')), 'ran');
  const dead = await wcCall(() => destroyedWindow, async () => 'x');
  assert.equal(dead.__error, 'window is gone', 'dead window resolves with an error marker instead of throwing');
  const res = await wcCall(() => liveWindow, async (wc) => wc.executeJavaScript('1'));
  assert.equal(res, 'ok');
  const err = await wcCall(() => torn, async () => 'never');
  assert.match(err.__error, /window is gone|Object has been destroyed/, 'torn window treated as dead either way');
});

test('dead-object guard: swallows only the destroy race, not real bugs', () => {
  const logs = [];
  const guard = makeDeadObjectGuard((m) => logs.push(m));
  assert.equal(guard(new TypeError('Object has been destroyed')), true, 'handled');
  assert.equal(guard(new Error('ERR_OBJECT_DESTROYED')), true);
  assert.equal(logs.length, 2, 'both logged');
  assert.equal(guard(new TypeError('Cannot read properties of undefined (reading "x")')), false, 'real bug still surfaces');
  assert.equal(guard(null), false);
});

test('navigate guard: the reported crash cannot escape the WebContents listener', () => {
  const { makeNavigateGuard } = require('../src/main/safeWin');
  const EventEmitter = require('events');
  const opened = [];

  // pre-fix reproduction: a stale reference to a destroyed window
  const staleWin = {
    isDestroyed: () => true,
    get webContents() {
      throw new TypeError('Object has been destroyed');
    },
  };
  const contents = new EventEmitter();
  const handler = makeNavigateGuard(() => staleWin, (u) => opened.push(u));
  contents.on('will-navigate', handler);

  const ev = { sender: {}, preventDefault() { this.prevented = true; } };
  assert.doesNotThrow(() => contents.emit('will-navigate', ev, 'https://x.com/yahchan88'), 'emitting must not throw in the main process');
  assert.equal(ev.prevented, undefined, 'a dead window never hijacks navigation');
  assert.deepEqual(opened, []);

  // healthy main window: external links get opened, file:// stays put
  const wcMain = { isDestroyed: () => false, send() {} };
  const goodWin = { isDestroyed: () => false, webContents: wcMain };
  const opened2 = [];
  const h2 = makeNavigateGuard(() => goodWin, async (u) => (opened2.push(u), true));
  const ev2 = { sender: wcMain, preventDefault() { this.prevented = true; } };
  assert.equal(h2(ev2, 'https://space.bilibili.com/1377545740/dynamic'), true);
  assert.equal(ev2.prevented, true);
  assert.deepEqual(opened2, ['https://space.bilibili.com/1377545740/dynamic']);
  const ev3 = { sender: wcMain, preventDefault() { this.prevented = true; } };
  assert.equal(h2(ev3, 'file:///app/index.html'), false, 'internal file loads are not blocked');
  assert.equal(ev3.prevented, undefined);

  // window vanished between the event and the handler body
  const flaky = { isDestroyed: () => false, get webContents() { throw new TypeError('Object has been destroyed'); } };
  assert.doesNotThrow(() => makeNavigateGuard(() => flaky, () => {})({ sender: {}, preventDefault() {} }, 'https://x.com/'));

  // openExternal itself rejecting (no network / policy) must not surface
  const ev4 = { sender: wcMain, preventDefault() {} };
  assert.doesNotThrow(() => makeNavigateGuard(() => goodWin, () => Promise.reject(new Error('denied')))(ev4, 'https://x.com/'));
});
