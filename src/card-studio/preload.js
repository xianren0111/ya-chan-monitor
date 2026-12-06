'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cardStudio', {
  fetch: url => ipcRenderer.invoke('card:fetch', url),
  render: fields => ipcRenderer.invoke('card:render', fields),
  save: () => ipcRenderer.invoke('card:save'),
  copyImage: () => ipcRenderer.invoke('card:copy-image'),
  copyCaption: () => ipcRenderer.invoke('card:copy-caption'),
  login: site => ipcRenderer.invoke('card:login', site),
});
