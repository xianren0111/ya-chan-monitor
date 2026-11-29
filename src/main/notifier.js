'use strict';
/** Electron presentation layer: policy lives in core/notifyRules.js. */
const path = require('path');
const { Notification, shell, nativeImage } = require('electron');
const { decide, titleFor } = require('../core/notifyRules');
const { send: winSend } = require('./safeWin');

const ICON = path.join(__dirname, '..', '..', 'assets', 'icon.png');

class Notifier {
  constructor({ getSettings, getWindow, sound, log }) {
    this.getSettings = getSettings;
    this.getWindow = getWindow;
    this.sound = sound;
    this.log = log || (() => {});
    this.recent = new Map();
    this.muted = false;
  }

  /** tray "暂停通知": keep feeding the in-app timeline, suppress the OS popup */
  setMuted(on) {
    this.muted = !!on;
  }

  /** returns the policy decision; shows an OS notification when it says send */
  handle(item) {
    const dec = decide(item, this.getSettings(), { now: Date.now(), recent: this.recent });
    if (this.muted) dec.send = false;
    // win?.webContents would THROW when the window is destroyed — use the guard
    winSend(this.getWindow, 'feed:new', { item, notify: dec.send, urgent: !!dec.urgent });
    if (!dec.send) return dec;
    const title = titleFor(item);
    const { liveEndLine } = require('../core/notifyRules');
    // a 下播 popup must state the session span, otherwise it reads like a status with no end
    const head = item.kind === 'live_end' ? `${liveEndLine(item)}｜` : '';
    const body = head + (String(item.text || item.title || '').replace(/\n+/g, ' ').slice(0, 200) || item.accountLabel);
    try {
      const img = nativeImage.createFromPath(ICON);
      const n = new Notification({
        title,
        body,
        icon: img.isEmpty() ? undefined : img,
        silent: !this.getSettings().general.sound || !!dec.silent,
        urgency: dec.urgent ? 'critical' : 'normal',
      });
      if (item.url) n.on('click', () => shell.openExternal(item.url));
      n.show();
      if (this.getSettings().general.sound && !dec.silent) this.sound?.(item.kind === 'live_start' ? 'live' : 'ping');
      this.log(`Notification shown: source=${item.source}, kind=${item.kind}, id=${item.id}`);
    } catch (e) {
      this.log(`Desktop notifications unavailable: ${e.message} (in-app notifications remain available)`);
    }
    return dec;
  }
}

module.exports = { Notifier };
