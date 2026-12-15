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
  onState: (cb) => {
    ipcRenderer.removeAllListeners('state');
    ipcRenderer.on('state', (_e, state) => cb(state));
  },
});
