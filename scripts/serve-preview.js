#!/usr/bin/env node
'use strict';
/**
 * Serves the renderer on http://localhost:3000 for a quick browser preview.
 * The preload bridge is absent there, so demo.js supplies mock state instead —
 * handy for checking layout/interactions without launching Electron.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const WEB_MODE = process.argv.includes('--web');
const BASE = path.join(__dirname, '..', 'src');
// --web serves the WebView host (src/web) plus the shared renderer assets
const ROOT = BASE;
const PORT = Number(process.env.PORT || 3000);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

http
  .createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]);
    // --web serves the WebView host at /, the desktop UI preview at /renderer/
    if (p === '/' || p === '/index' || p === '/index.html') p = '/renderer/index.html';
    else if (/^\/(app\.js|demo\.js|styles\.css)$/.test(p)) p = '/renderer' + p;
    const file = path.join(ROOT, path.normalize(p).replace(/^(\.\.[\/\\])+/, ''));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('not found: ' + p);
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  })
  .listen(PORT, '127.0.0.1', () =>
    console.log(
      WEB_MODE
        ? `web host: http://localhost:${PORT}/?offline=1  (engine bundle, no Electron)`
        : `preview: http://localhost:${PORT}/ (desktop UI, demo data)`
    )
  );
