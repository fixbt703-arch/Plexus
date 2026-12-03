'use strict';

const { app, ipcMain, shell } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const OWNER = 'fixbt703-arch';
const REPO = 'Plexus';
const RELEASES = `https://github.com/${OWNER}/${REPO}/releases`;
const ASSETS = `https://github.com/${OWNER}/${REPO}/releases/download`;

let getWindow = () => null;
let state = { state: 'idle' };
let checked = false;

function isPortable() {
  return Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
}

function send(patch) {
  state = { ...state, ...patch };
  const window = getWindow();
  if (window && !window.isDestroyed()) {
    window.webContents.send('plexus:update-status', state);
  }
  return state;
}

function compareVersions(a, b) {
  const parse = (value) =>
    String(value)
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((part) => Number(part) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function githubLatest() {
  const response = await fetch(`${RELEASES}/latest`, {
    redirect: 'manual',
    headers: { 'User-Agent': 'Plexus-Updater' },
  });
  let location = response.headers.get('location') || '';
  if (response.status === 200) {
    const html = await response.text();
    const match = html.match(/\/releases\/tag\/([^"'/]+)/);
    if (match) location = `${RELEASES}/tag/${match[1]}`;
  }
  if (!location) throw new Error(`GitHub ${response.status}`);
  const tag = decodeURIComponent(location.split('/').pop() || '');
  const version = tag.replace(/^v/i, '');
  if (!version) throw new Error('В релизе нет версии');
  return { tag, version, page: location };
}

async function check(manual = false) {
  if (!app.isPackaged) {
    return send({ state: 'unsupported', error: 'Обновления доступны в собранной версии.' });
  }
  available = null;
  downloaded = null;
  send({ state: 'checking', error: undefined });
  try {
    const release = await githubLatest();
    const version = release.version;
    if (compareVersions(version, app.getVersion()) <= 0) {
      return send({
        state: 'none',
        version,
        current: app.getVersion(),
        notes: '',
        manual,
      });
    }
    const assetName = isPortable()
      ? `Plexus-${version}-portable.exe`
      : `Plexus-Setup-${version}.exe`;
    const asset = {
      name: assetName,
      browser_download_url: `${ASSETS}/${encodeURIComponent(release.tag)}/${encodeURIComponent(assetName)}`,
    };
    const sums = {
      name: 'SHA256SUMS.txt',
      browser_download_url: `${ASSETS}/${encodeURIComponent(release.tag)}/SHA256SUMS.txt`,
    };
    available = {
      version,
      asset,
      sums,
      notes: '',
      page: release.page,
    };
    return send({
      state: 'available',
      version,
      current: app.getVersion(),
      notes: '',
      page: release.page,
      manual,
    });
  } catch (error) {
    return send({
      state: 'error',
      error: error instanceof Error ? error.message : 'Не удалось проверить обновления',
      manual,
    });
  }
}

let available = null;
let downloaded = null;

async function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function expectedHash(filename) {
  if (!available?.sums?.browser_download_url) {
    throw new Error('В релизе нет SHA256SUMS.txt');
  }
  const response = await fetch(available.sums.browser_download_url, {
    headers: { 'User-Agent': 'Plexus-Updater' },
  });
  if (!response.ok) throw new Error('Не удалось скачать контрольные суммы');
  const text = await response.text();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([0-9a-f]{64})\s+(.+?)(?:\s+\(|$)/i);
    if (match && match[2].trim() === filename) return match[1].toLowerCase();
  }
  throw new Error(`Нет контрольной суммы для ${filename}`);
}

async function download() {
  if (!available) {
    await check(true);
    if (!available) return state;
  }
  const { asset, version } = available;
  const target = path.join(os.tmpdir(), `Plexus-${version}-${Date.now()}-${asset.name}`);
  send({ state: 'downloading', version, percent: 0, error: undefined });
  try {
    const response = await fetch(asset.browser_download_url, {
      headers: { 'User-Agent': 'Plexus-Updater' },
    });
    if (!response.ok || !response.body) throw new Error(`Скачивание ${response.status}`);
    const total = Number(response.headers.get('content-length')) || Number(asset.size) || 0;
    const file = fs.createWriteStream(target);
    const reader = response.body.getReader();
    let received = 0;
    let last = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      received += chunk.length;
      if (!file.write(chunk)) {
        await new Promise((resolve) => file.once('drain', resolve));
      }
      const now = Date.now();
      if (now - last > 180) {
        last = now;
        send({
          state: 'downloading',
          version,
          percent: total ? Math.min(99, Math.round((received / total) * 100)) : 0,
          received,
          total,
        });
      }
    }
    await new Promise((resolve, reject) => {
      file.end(() => resolve());
      file.on('error', reject);
    });
    const hash = await sha256(target);
    const expected = await expectedHash(asset.name);
    if (hash !== expected) {
      fs.rmSync(target, { force: true });
      throw new Error('Контрольная сумма не совпала');
    }
    downloaded = target;
    return send({ state: 'ready', version, percent: 100, error: undefined });
  } catch (error) {
    fs.rmSync(target, { force: true });
    return send({
      state: 'error',
      error: error instanceof Error ? error.message : 'Не удалось скачать обновление',
      manual: true,
    });
  }
}

function quote(value) {
  return `"${String(value).replace(/"/g, '')}"`;
}

function install() {
  if (!downloaded || !state.version) return false;
  const current = isPortable()
    ? process.env.PORTABLE_EXECUTABLE_FILE || process.execPath
    : process.execPath;
  const script = path.join(os.tmpdir(), `plexus-update-${Date.now()}.cmd`);
  let content;
  if (isPortable()) {
    content = [
      '@echo off',
      'ping 127.0.0.1 -n 3 >nul',
      `copy /y ${quote(downloaded)} ${quote(current)} >nul`,
      `start "" ${quote(current)}`,
      `del ${quote(downloaded)} >nul 2>&1`,
      `del "%~f0" >nul 2>&1`,
    ].join('\r\n');
  } else {
    content = [
      '@echo off',
      'ping 127.0.0.1 -n 3 >nul',
      `start /wait "" ${quote(downloaded)} /S`,
      `start "" ${quote(current)}`,
      `del ${quote(downloaded)} >nul 2>&1`,
      `del "%~f0" >nul 2>&1`,
    ].join('\r\n');
  }
  try {
    fs.writeFileSync(script, content, 'utf8');
    const child = spawn('cmd.exe', ['/c', script], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    setTimeout(() => app.quit(), 350);
    return true;
  } catch {
    send({ state: 'error', error: 'Не удалось запустить установку', manual: true });
    return false;
  }
}

function setupUpdater(options) {
  getWindow = options.getWindow;
  ipcMain.handle('plexus:update-status', () => state);
  ipcMain.handle('plexus:update-check', () => check(true));
  ipcMain.handle('plexus:update-download', () => download());
  ipcMain.handle('plexus:update-install', () => install());
  ipcMain.handle('plexus:update-open-page', () => {
    if (available?.page) void shell.openExternal(available.page);
    return true;
  });
  if (app.isPackaged) {
    setTimeout(() => {
      if (checked) return;
      checked = true;
      void check(false);
    }, 7000);
  }
}

module.exports = { setupUpdater };
