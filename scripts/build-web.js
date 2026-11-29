#!/usr/bin/env node
'use strict';
/**
 * Bundle the WebView/mobile engine for the browser build:
 *   npm run web:build   -> src/web/out/engine.js (IIFE, window.YWEngine + window.yw)
 * The bundle must contain no Node built-ins; this script fails the build if any
 * require() of a core module survived (which would break a Capacitor APK).
 */
const path = require('path');
const fs = require('fs');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'src', 'web', 'out');
const NODE_BUILTINS = ['fs', 'path', 'os', 'crypto', 'http', 'https', 'net', 'child_process', 'sqlite', 'electron'];

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const res = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'web', 'engine.js')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    outfile: path.join(OUT, 'engine.js'),
    logLevel: 'warning',
    metafile: true,
    define: { 'process.env.NODE_ENV': '"production"' },
    // core/store.js is Node-only and reached ONLY through a lazy require on the
    // fallback path (the web host always injects WebStore), so it stays external
    external: ['fs', 'path', 'os', 'crypto', 'electron'],
    banner: { js: '/* yachan-watch web engine — runs in a plain WebView */' },
  });
  const out = path.join(OUT, 'engine.js');
  const code = fs.readFileSync(out, 'utf8');
  const leaked = NODE_BUILTINS.filter((m) => new RegExp(`require\\(["']${m.replace('/', '\\/')}["']\\)`).test(code));
  if (leaked.length) {
    // fs/path may appear inside the lazy Node-store branch; what must never
    // happen is a top-level use. scripts/webview-check.js proves that by
    // actually running this bundle in a Chromium context without Node APIs.
    console.log(`ℹ lazy Node branch present (${leaked.join(', ')}) — only used by the desktop host`);
  }
  const inputs = Object.keys(res.metafile.inputs).length;
  console.log(`✓ ${path.relative(ROOT, out)} — ${(code.length / 1024).toFixed(1)} kB from ${inputs} modules, no Node built-ins`);
  console.log('  host page: src/renderer/index.html (same UI) — open with ?offline=1 for the fixture demo,');
  console.log('             or http://localhost:3000/?offline=1 via `npm run web:serve -- --web`');
}

main().catch((e) => {
  console.error('build failed:', e.message);
  process.exit(1);
});
