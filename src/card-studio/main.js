'use strict';

const path = require('path');
const fs = require('fs/promises');
const { pathToFileURL } = require('url');
const { app, BrowserWindow, session, ipcMain, dialog, clipboard, nativeImage } = require('electron');
const { BrowserPool } = require('../main/browserSession');
const { renderTelegramCard } = require('../main/telegramCard');
const { shortCaption } = require('../core/telegramCard');
const { fetchPost, postTarget } = require('./posts');

const PAGE = path.join(__dirname, 'index.html');
const SITES = {
  bilibili: { partition: 'persist:card-bilibili', url: 'https://www.bilibili.com/' },
  x: { partition: 'persist:card-x', url: 'https://x.com/i/flow/login' },
  youtube: { partition: 'persist:card-youtube', url: 'https://www.youtube.com/' },
};

async function request(url, options) {
  let response;
  try {
    response = await session.fromPartition(options.partition).fetch(url, {
      credentials: 'include',
      headers: { Referer: options.referer },
      signal: AbortSignal.timeout(20000),
    });
  } catch (error) {
    const blocked = /ERR_BLOCKED_BY_CLIENT/.test(error.message);
    throw new Error(`${blocked ? 'Request blocked by client' : 'Request failed'} (${url}): ${error.message}` +
      (blocked ? '. Check whether your network/domain policy allows this URL.' : ''));
  }
  if (!response.ok) throw new Error(`HTTP ${response.status} (${url})`);
  const type = (response.headers.get('content-type') || '').split(';')[0].trim();
  if (options.image && !/^image\/(?:png|jpeg|webp|gif)$/.test(type)) throw new Error(`Unsupported image type: ${type || 'unknown'}`);
  const limit = options.image ? 10 * 1024 * 1024 : 5 * 1024 * 1024;
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error('Response is too large.');
    chunks.push(Buffer.from(chunk));
  }
  const buffer = Buffer.concat(chunks);
  return options.image ? { type, buffer } : { text: buffer.toString('utf8') };
}

function restrictWindow(win) {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  win.webContents.session.setPermissionCheckHandler(() => false);
}

async function createStudio({ transport = request, browser, renderer = renderTelegramCard, show = true } = {}) {
  const pool = browser || new BrowserPool({ log: message => console.error(message) });
  if (!browser) {
    for (const site of Object.values(SITES)) {
      const entry = pool.win(site.partition);
      restrictWindow(entry.win);
      entry.win.webContents.session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
        callback({ cancel: !!entry.suppressMedia && details.webContentsId === entry.win.webContents.id &&
          details.resourceType === 'media' });
      });
    }
  }
  const win = new BrowserWindow({
    show, width: 1200, height: 880, minWidth: 800, minHeight: 600,
    title: 'Telegram Card Studio', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  restrictWindow(win);
  win.webContents.on('will-navigate', event => event.preventDefault());
  let current = null;
  const handlers = [];
  const handle = (name, action) => {
    handlers.push(name);
    ipcMain.handle(name, async (event, ...args) => {
      if (event.sender !== win.webContents || event.senderFrame?.url !== pathToFileURL(PAGE).href) {
        throw new Error('Untrusted card request.');
      }
      try { return { ok: true, ...(await action(...args)) }; }
      catch (error) {
        console.error(`${name}: ${error.message}`);
        return { ok: false, error: `${name}: ${error.message}` };
      }
    });
  };
  handle('card:fetch', async url => {
    current = null;
    return fetchPost(url, { request: transport, browser: pool });
  });
  handle('card:render', async fields => {
    current = null;
    postTarget(fields.url);
    if (!String(fields.name || '').trim() || (!String(fields.title || fields.text || '').trim() && !fields.coverDataUrl)) {
      throw new Error('Enter an author and card content.');
    }
    const image = await renderer(fields);
    const warnings = [image.coverError && `Cover: ${image.coverError}`, image.avatarError && `Avatar: ${image.avatarError}`,
      ...(image.emojiErrors || [])].filter(Boolean);
    current = { buffer: Buffer.from(image.buffer), caption: shortCaption(fields) };
    return { dataUrl: `data:image/png;base64,${current.buffer.toString('base64')}`, caption: current.caption, warnings };
  });
  const requireCard = () => {
    if (!current) throw new Error('Generate a card before exporting.');
    return current;
  };
  handle('card:save', async () => {
    const card = requireCard();
    const result = await dialog.showSaveDialog(win, { defaultPath: 'telegram-card.png', filters: [{ name: 'PNG image', extensions: ['png'] }] });
    if (result.canceled) return { canceled: true };
    await fs.writeFile(result.filePath, card.buffer);
    return { path: result.filePath };
  });
  handle('card:copy-image', async () => {
    const image = nativeImage.createFromBuffer(requireCard().buffer);
    if (image.isEmpty()) throw new Error('Generated PNG could not be decoded.');
    clipboard.writeImage(image);
    return {};
  });
  handle('card:copy-caption', async () => {
    clipboard.writeText(requireCard().caption);
    return {};
  });
  handle('card:login', async site => {
    const config = SITES[site];
    if (!config) throw new Error('Unsupported login site.');
    const login = new BrowserWindow({
      width: 1080, height: 800, title: `Card Studio - ${site}`, autoHideMenuBar: true,
      webPreferences: { partition: config.partition, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    restrictWindow(login);
    login.webContents.setAudioMuted(true);
    try { await login.loadURL(config.url); }
    catch (error) { login.destroy(); throw error; }
    return {};
  });
  win.on('closed', () => {
    for (const name of handlers) ipcMain.removeHandler(name);
    pool.destroy?.();
    for (const other of BrowserWindow.getAllWindows()) other.destroy();
  });
  await win.loadFile(PAGE);
  return win;
}

if (require.main === module) {
  app.setName('Telegram Card Studio');
  app.setPath('userData', path.join(app.getPath('appData'), 'yachan-card-studio'));
  app.whenReady().then(() => createStudio()).catch(error => {
    console.error(error);
    dialog.showErrorBox('Card Studio failed to start', error.message);
    app.exit(1);
  });
  app.on('window-all-closed', () => app.quit());
}

module.exports = { createStudio, request };
