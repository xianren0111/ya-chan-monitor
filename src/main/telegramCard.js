'use strict';

const { BrowserWindow } = require('electron');
const { cardFields, drawCard, dataUrlBytes } = require('../core/telegramCard');

async function renderTelegramCard(fields) {
  const win = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  try {
    await win.loadURL('data:text/html;charset=utf-8,%3C!doctype%20html%3E%3Ctitle%3EAlert%3C%2Ftitle%3E');
    const data = JSON.stringify(cardFields(fields)).replace(/</g, '\\u003c');
    const image = await win.webContents.executeJavaScript(`(${drawCard.toString()})(${data})`);
    return { buffer: dataUrlBytes(image), type: 'image/png' };
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

module.exports = { renderTelegramCard };
