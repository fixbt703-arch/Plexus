'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const bridge = {
  platform: process.platform,
  version: process.env.PLEXUS_VERSION || '',
  window: {
    minimize: () => ipcRenderer.invoke('plexus:window-action', 'minimize'),
    toggleMaximize: () => ipcRenderer.invoke('plexus:window-action', 'maximize'),
    close: () => ipcRenderer.invoke('plexus:window-action', 'close'),
    isMaximized: () => ipcRenderer.invoke('plexus:window-action', 'isMaximized'),
    onMaximized: (callback) => {
      const handler = (_event, value) => callback(Boolean(value));
      ipcRenderer.on('plexus:maximized', handler);
      return () => ipcRenderer.removeListener('plexus:maximized', handler);
    },
  },
  notify: (title, body) => ipcRenderer.invoke('plexus:notify', { title, body }),
  openExternal: (url) => ipcRenderer.invoke('plexus:open-external', url),
  appInfo: () => ipcRenderer.invoke('plexus:app-info'),
  updates: {
    status: () => ipcRenderer.invoke('plexus:update-status'),
    check: () => ipcRenderer.invoke('plexus:update-check'),
    download: () => ipcRenderer.invoke('plexus:update-download'),
    install: () => ipcRenderer.invoke('plexus:update-install'),
    openPage: () => ipcRenderer.invoke('plexus:update-open-page'),
    onStatus: (callback) => {
      const handler = (_event, status) => callback(status);
      ipcRenderer.on('plexus:update-status', handler);
      return () => ipcRenderer.removeListener('plexus:update-status', handler);
    },
  },
};

contextBridge.exposeInMainWorld('plexusDesktop', bridge);
