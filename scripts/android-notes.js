#!/usr/bin/env node
'use strict';
/**
 * Android readiness report: what is already built for a WebView APK, what is
 * missing, and the exact next commands. Run: npm run android:prepare
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const g = (s) => `\x1b[1m${s}\x1b[0m`;
const ok = (s) => `\x1b[32m✓\x1b[0m ${s}`;
const warn = (s) => `\x1b[33m•\x1b[0m ${s}`;
const has = (p) => fs.existsSync(path.join(ROOT, p));
const dep = (n) => {
  try {
    return !!require(path.join(ROOT, 'node_modules', n, 'package.json')).version;
  } catch {
    return false;
  }
};

console.log(g('\nやーちゃん Watch — Android readiness\n'));

console.log(has('src/web/out/engine.js') ? ok('web bundle present: src/web/out/engine.js') : warn('no web bundle yet → npm run web:build'));
console.log(has('src/web/engine.js') ? ok('web host: src/web/engine.js (WebStore + injectable HTTP + ntfy forwarder)') : '✗ src/web/engine.js missing');
console.log(has('src/renderer/index.html') ? ok('shared UI: src/renderer/index.html works with or without the Electron preload') : '✗ renderer missing');
console.log(has('docs/android.md') ? ok('build guide: docs/android.md') : '• docs/android.md missing');

const caps = ['@capacitor/core', '@capacitor/cli', '@capacitor/android', '@capacitor/local-notifications'];
const missingCaps = caps.filter((c) => !dep(c));
if (missingCaps.length) console.log(warn('not installed yet: ' + missingCaps.join(', ')));
else console.log(ok('Capacitor packages installed'));
console.log(has('android') ? ok('android/ project exists') : warn('no android/ project yet'));

console.log(
  g('\nNext steps (needs JDK 17 + Android Studio — cannot run inside this sandbox)\n') +
    [
      'npm i @capacitor/core @capacitor/android @capacitor/local-notifications',
      'npm i -D @capacitor/cli',
      'npm run web:build',
      'npx cap init "やーちゃん Watch" ai.qwenwork.yachanwatch --web-dir src',
      'npx cap add android',
      'npx cap sync android && npx cap open android',
    ]
      .map((c, i) => `  ${i + 1}. ${c}`)
      .join('\n') +
    `\n\nTwo things to fix in that project (details in docs/android.md):` +
    `\n  • enable CapacitorHttp so api.bilibili.com / x.com / YouTube are not blocked by CORS` +
    `\n  • Android suspends background JS, so 秒开播 alerts should still come from the desktop or` +
    `    a headless box (npm run headless) forwarding to ntfy — that path is already built and tested.\n`
);
