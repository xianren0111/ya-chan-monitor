#!/usr/bin/env node
'use strict';
/**
 * Produce app-web/ : the flat, self-contained web bundle Capacitor packages into
 * the APK (Capacitor wants one directory with a root index.html).
 *   node scripts/build-webui.js
 * It reuses the SAME renderer code as the desktop app — only the script wiring
 * changes (window.yw comes from the engine bundle instead of an Electron preload).
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src', 'renderer');
const OUT = path.join(ROOT, 'app-web');

function ensureEngine() {
  const bundle = path.join(ROOT, 'src', 'web', 'out', 'engine.js');
  if (!fs.existsSync(bundle)) {
    console.log('engine bundle missing → running npm run web:build');
    execSync('node scripts/build-web.js', { cwd: ROOT, stdio: 'inherit' });
  }
  return bundle;
}

function main() {
  const engine = ensureEngine();
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  for (const f of ['app.js', 'timefmt.js', 'styles.css']) fs.copyFileSync(path.join(SRC, f), path.join(OUT, f));
  fs.copyFileSync(engine, path.join(OUT, 'engine.js'));
  fs.copyFileSync(path.join(ROOT, 'src', 'web', 'nativeEngineBridge.js'), path.join(OUT, 'nativeEngineBridge.js'));

  let html = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8');
  html = html
    .replace(/<script src="\.\.\/web\/out\/engine\.js"><\/script>/, '<script src="engine.js"></script>\n<script src="nativeEngineBridge.js"></script>')
    .replace(/<script src="demo\.js"><\/script>/, '') // mock data host is desktop-preview only
    .replace(/<title>[^<]*<\/title>/, '<title>やーちゃん Watch</title>');

  if (!/engine\.js/.test(html)) throw new Error('engine script tag not found in renderer/index.html');

  // Host marker as an external file: the page CSP is script-src 'self', so an
  // inline <script> here would simply be refused by the WebView.
  fs.writeFileSync(path.join(OUT, 'host.js'), 'window.__ywHost = "android";\n');
  html = html.replace('</body>', '  <script src="host.js"></script>\n</body>');

  fs.writeFileSync(path.join(OUT, 'index.html'), html);

  const files = fs.readdirSync(OUT);
  const bytes = files.reduce((n, f) => n + fs.statSync(path.join(OUT, f)).size, 0);
  console.log(`✓ app-web/ → ${files.join(', ')} (${(bytes / 1024).toFixed(1)} kB)`);
  console.log('  capacitor.config.json should use "webDir": "app-web"');
}

main();
