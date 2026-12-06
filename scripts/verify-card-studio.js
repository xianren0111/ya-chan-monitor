'use strict';

const assert = require('assert/strict');
const path = require('path');
const fs = require('fs/promises');
const { app, BrowserWindow, clipboard, dialog, nativeImage } = require('electron');
const { createStudio } = require('../src/card-studio/main');

const saved = path.join(process.env.TEMP, `card-studio-check-${process.pid}.png`);
const originalSave = dialog.showSaveDialog;
app.setPath('userData', path.join(process.env.TEMP, `card-studio-check-${process.pid}`));
let win;
let remote;

app.whenReady().then(async () => {
  const png = nativeImage.createFromBuffer(Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')).toPNG();
  remote = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  win = await createStudio({
    show: false,
    transport: async (_url, options) => {
      if (options.image) return { type: 'image/png', buffer: png };
      return { text: JSON.stringify({ code: 0, data: { bvid: 'BV1xx411c7mD', title: 'Fixture video', desc: 'Body',
        pic: 'https://fixture.test/cover.png', owner: { name: 'Fixture author' }, pubdate: 1795867200 } }) };
    },
    browser: {
      read: async (_url, options) => {
        const html = options.partition === 'persist:card-x' ? `<article data-testid="tweet">
          <div data-testid="User-Name">X author</div><div data-testid="UserAvatar"><img src="https://fixture.test/avatar.png"></div>
          <div data-testid="tweetText">Exact X post</div><a href="https://x.com/person/status/123456789">
          <time datetime="2026-11-28T12:00:00Z"></time></a></article>
          <article data-testid="tweet"><div data-testid="tweetText">Wrong reply</div>
          <a href="https://x.com/person/status/999"><time datetime="2026-11-28T12:00:00Z"></time></a></article>` :
          `<script>window.ytInitialPlayerResponse = ${JSON.stringify({ videoDetails: {
            videoId: 'abcdefghijk', title: 'YouTube fixture', author: 'YT author', shortDescription: 'YT body',
          }, microformat: { playerMicroformatRenderer: { publishDate: '2026-11-28' } } })}</script>`;
        await remote.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
        assert.equal(await remote.webContents.executeJavaScript(`Boolean(${options.waitExpression})`), true);
        return remote.webContents.executeJavaScript(options.script);
      },
    },
  });
  const errors = [];
  win.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message); });
  const execute = code => win.webContents.executeJavaScript(code, true);
  const wait = async expression => {
    for (let i = 0; i < 100; i++) {
      if (await execute(expression)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out: ${expression}; status=${await execute("document.getElementById('status').textContent")}`);
  };
  const fetch = async url => {
    await execute(`document.getElementById('url').value = ${JSON.stringify(url)};
      document.getElementById('fetch-form').requestSubmit();`);
    await wait("!document.getElementById('preview').hidden && !document.getElementById('copy-image').disabled");
  };
  assert.equal(await execute('typeof require'), 'undefined');
  await fetch('https://www.bilibili.com/video/BV1xx411c7mD');
  assert.equal(await execute("document.getElementById('name').value"), 'Fixture author');
  assert.equal(await execute("document.getElementById('preview').naturalWidth"), 900);
  await execute("document.getElementById('copy-image').click()");
  await wait("document.getElementById('status').textContent.startsWith('Image copied')");
  assert.equal(clipboard.readImage().getSize().width, 900);
  await execute("document.getElementById('copy-caption').click()");
  await wait("document.getElementById('status').textContent.startsWith('Caption and')");
  assert.match(clipboard.readText(), /Fixture author\nhttps:\/\/www.bilibili.com\/video\/BV1xx411c7mD/);
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: saved });
  await execute("document.getElementById('save').click()");
  await wait("document.getElementById('status').textContent === 'PNG saved.'");
  assert.equal(nativeImage.createFromBuffer(await fs.readFile(saved)).getSize().width, 900);
  await execute(`const input = document.getElementById('text'); input.value = 'Edited body';
    input.dispatchEvent(new Event('input', { bubbles: true }));`);
  assert.equal(await execute("document.getElementById('save').disabled"), true);
  await execute("document.getElementById('edit-form').requestSubmit()");
  await wait("!document.getElementById('save').disabled");
  await fetch('https://x.com/person/status/123456789');
  assert.equal(await execute("document.getElementById('text').value"), 'Exact X post');
  assert.ok(await execute("document.getElementById('time').value.length > 0"));
  await fetch('https://youtu.be/abcdefghijk');
  assert.equal(await execute("document.getElementById('title').value"), 'YouTube fixture');
  await execute(`document.getElementById('url').value = 'https://unsupported.test/post';
    document.getElementById('fetch-form').requestSubmit();`);
  await wait("document.getElementById('status').classList.contains('error') && !document.getElementById('fetch').disabled");
  assert.equal(await execute("document.getElementById('save').disabled"), true);
  assert.deepEqual(errors, []);
  console.log('Card Studio verified: exact post extraction, 900px PNG preview/save/clipboard, caption, edits, and error handling.');
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  dialog.showSaveDialog = originalSave;
  for (const window of BrowserWindow.getAllWindows()) window.destroy();
  try { await fs.unlink(saved); }
  catch (error) { if (error.code !== 'ENOENT') { console.error(error); process.exitCode = 1; } }
  app.exit(process.exitCode || 0);
});
