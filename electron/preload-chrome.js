'use strict';
// Preload for the browser-chrome view ONLY (tabs + address bar). It never loads in remote tabs.
// Exposes a fixed set of named functions; ipcRenderer itself is never exposed.
const { contextBridge, ipcRenderer } = require('electron');

const send = (channel, ...args) => ipcRenderer.send(channel, ...args);
const on = (channel, cb) => { ipcRenderer.on(channel, (_e, data) => cb(data)); };

contextBridge.exposeInMainWorld('wp', {
  go: url => send('nav:go', String(url)),
  back: () => send('nav:back'),
  forward: () => send('nav:forward'),
  reload: () => send('nav:reload'),
  stop: () => send('nav:stop'),
  newTab: () => send('tab:new'),
  closeTab: id => send('tab:close', Number(id)),
  switchTab: id => send('tab:switch', Number(id)),
  togglePanel: () => send('panel:toggle'),
  getState: () => ipcRenderer.invoke('state:get'),
  onState: cb => on('state', cb),
  onToast: cb => on('toast', cb),
  onFocusAddress: cb => on('focus-address', cb),
});
