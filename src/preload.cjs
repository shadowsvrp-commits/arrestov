'use strict';
// Мост только для верхней панели лаунчера (локальный файл). Сайт его не получает.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('launcher', {
  ready: () => ipcRenderer.send('ui:ready'),
  nav: (action) => ipcRenderer.send('ui:nav', String(action)),
  menu: () => ipcRenderer.send('ui:menu'),
  setSite: (url) => ipcRenderer.invoke('ui:setSite', String(url).slice(0, 300)),
  cancelSetup: () => ipcRenderer.send('ui:cancelSetup'),
  update: (action) => ipcRenderer.send('ui:update', String(action)),
  storeReady: () => ipcRenderer.send('store:ready'),
  storeAct: (id, action) => ipcRenderer.invoke('store:act', String(id).slice(0, 40), String(action).slice(0, 20)),
  onStore: (cb) => {
    ipcRenderer.removeAllListeners('store');
    ipcRenderer.on('store', (_e, s) => cb(s));
  },
  onState: (cb) => {
    ipcRenderer.removeAllListeners('state');
    ipcRenderer.on('state', (_e, state) => cb(state));
  },
});
