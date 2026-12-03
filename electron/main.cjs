'use strict';

const { app, BrowserWindow, ipcMain, Notification, shell, Menu, desktopCapturer } = require('electron');
const path = require('node:path');
const { setupUpdater } = require('./updater.cjs');

const DEV_URL = process.env.PLEXUS_DEV_URL || '';
const ALLOW_MULTI = process.env.PLEXUS_ALLOW_MULTI === '1';
const APP_ID = 'app.plexus.messenger';
const ICON_PATH = app.isPackaged
  ? path.join(process.resourcesPath, 'icon.png')
  : path.join(__dirname, '..', 'build', 'icon.png');

app.setName('Plexus');

if (process.env.PLEXUS_USER_DATA) {
  app.setPath('userData', process.env.PLEXUS_USER_DATA);
}

app.setAppUserModelId(APP_ID);

/** @type {BrowserWindow | null} */
let mainWindow = null;

if (!ALLOW_MULTI) {
  const hasLock = app.requestSingleInstanceLock();
  if (!hasLock) {
    app.quit();
  } else {
    app.on('second-instance', () => {
      if (!mainWindow) return;
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    });
  }
}

function notifyMaximized(window) {
  if (!window.isDestroyed()) {
    window.webContents.send('plexus:maximized', window.isMaximized());
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 600,
    show: false,
    frame: false,
    backgroundColor: '#f3f6fb',
    title: 'Plexus',
    icon: ICON_PATH,
    roundedCorners: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });

  Menu.setApplicationMenu(null);

  mainWindow.webContents.session.setPermissionRequestHandler(
    (_webContents, permission, callback) => {
      callback(
        permission === 'media' ||
          permission === 'display-capture' ||
          permission === 'notifications',
      );
    },
  );

  mainWindow.webContents.session.setDisplayMediaRequestHandler(
    async (_request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({
          types: ['screen', 'window'],
          thumbnailSize: { width: 0, height: 0 },
        });
        const screen = sources.find((source) => source.id.startsWith('screen:')) ?? sources[0];
        callback(screen ? { video: screen } : {});
      } catch {
        callback({});
      }
    },
  );
  mainWindow.webContents.session.setPermissionCheckHandler(
    (_webContents, permission) =>
      permission === 'media' ||
      permission === 'display-capture' ||
      permission === 'notifications',
  );

  if (DEV_URL) {
    void mainWindow.loadURL(DEV_URL);
  } else {
    void mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  mainWindow.once('ready-to-show', () => {
    if (mainWindow) mainWindow.show();
  });

  mainWindow.on('maximize', () => notifyMaximized(mainWindow));
  mainWindow.on('unmaximize', () => notifyMaximized(mainWindow));
  mainWindow.on('enter-full-screen', () => notifyMaximized(mainWindow));
  mainWindow.on('leave-full-screen', () => notifyMaximized(mainWindow));
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowed =
      url.startsWith('file://') || (DEV_URL && url.startsWith(DEV_URL));
    if (allowed) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
  });

  mainWindow.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
}

app.whenReady().then(() => {
  createWindow();
  setupUpdater({ getWindow: () => mainWindow });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.handle('plexus:window-action', (event, action) => {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window) return false;
  switch (action) {
    case 'minimize':
      window.minimize();
      break;
    case 'maximize':
      if (window.isMaximized()) window.unmaximize();
      else window.maximize();
      break;
    case 'close':
      window.close();
      break;
    case 'isMaximized':
      return window.isMaximized();
    default:
      return window.isMaximized();
  }
  return window.isMaximized();
});

ipcMain.handle('plexus:notify', (_event, payload) => {
  if (!Notification.isSupported()) return false;
  const title = typeof payload?.title === 'string' ? payload.title.slice(0, 120) : 'Plexus';
  const body = typeof payload?.body === 'string' ? payload.body.slice(0, 240) : '';
  try {
    const notification = new Notification({
      title,
      body,
      silent: true,
      icon: ICON_PATH,
    });
    notification.on('click', () => {
      if (!mainWindow) return;
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    });
    notification.show();
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle('plexus:open-external', (_event, url) => {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
  void shell.openExternal(url);
  return true;
});

ipcMain.handle('plexus:app-info', () => ({
  version: app.getVersion(),
  platform: process.platform,
  electron: process.versions.electron,
}));
