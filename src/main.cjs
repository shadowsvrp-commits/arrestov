'use strict';
// Лаунчер семьи Arrestov: отдельное окно с сайтом семьи.
// Сайт открывается в изолированном виде (без доступа к компьютеру), внешние ссылки — в обычном браузере.

const { app, BrowserWindow, WebContentsView, Menu, ipcMain, shell, session, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const BAR = 40; // высота верхней панели
const BG = '#08080A';
const ROOT = path.join(__dirname, '..');
const UI_FILE = path.join(ROOT, 'ui', 'index.html');
const UI_URL = pathToFileURL(UI_FILE).href;
const PARTITION = 'persist:arrestov';

// ───────── Настройки ─────────

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Адрес сайта: только https (http — лишь для localhost при разработке). Возвращает origin или null. */
function normalizeSite(input) {
  let s = String(input ?? '').trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  const local = ['localhost', '127.0.0.1'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  if (u.username || u.password || !u.hostname.includes('.') && !local) return null;
  return u.origin;
}

// Адрес, зашитый при сборке (launcher/config.json), важнее всего: его не поменять из лаунчера.
const BAKED = normalizeSite(readJson(path.join(ROOT, 'config.json'))?.siteUrl);
// Для проверки без сборки: ARRESTOV_SITE_URL=http://localhost:3000 npm start
const DEV_URL = app.isPackaged ? null : normalizeSite(process.env.ARRESTOV_SITE_URL);

let settingsFile;
let settings = {};
function loadSettings() {
  settingsFile = path.join(app.getPath('userData'), 'settings.json');
  settings = readJson(settingsFile) ?? {};
}
function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
  } catch {
    /* не критично */
  }
}
const siteOrigin = () => DEV_URL ?? BAKED ?? normalizeSite(settings.siteUrl);
const canChangeSite = () => !BAKED && !DEV_URL;

// ───────── Окно ─────────

/** @type {BrowserWindow | null} */
let win = null;
/** @type {WebContentsView | null} */
let site = null;
let mode = 'loading'; // loading | site | setup | offline
let lastError = '';
let htmlFullscreen = false;
let loadedOnce = false;
let navFailed = false;

const isSiteUrl = (url) => {
  try {
    return new URL(url).origin === siteOrigin();
  } catch {
    return false;
  }
};

function openExternal(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' || u.protocol === 'http:') void shell.openExternal(u.toString());
  } catch {
    /* игнорируем кривые ссылки */
  }
}

function layout() {
  if (!win || !site) return;
  const [w, h] = win.getContentSize();
  const top = htmlFullscreen ? 0 : BAR;
  site.setBounds({ x: 0, y: top, width: w, height: Math.max(0, h - top) });
  site.setVisible(mode === 'site');
}

function sendState() {
  if (!win || win.isDestroyed()) return;
  const wc = site?.webContents;
  const nav = wc?.navigationHistory;
  win.webContents.send('state', {
    mode,
    error: lastError,
    host: siteOrigin() ? new URL(siteOrigin()).host : '',
    canBack: !!nav?.canGoBack(),
    canForward: !!nav?.canGoForward(),
    loading: !!wc?.isLoading(),
    canChangeSite: canChangeSite(),
    version: app.getVersion(),
    platform: process.platform,
    fullscreen: htmlFullscreen,
  });
}

function setMode(next, error = '') {
  mode = next;
  lastError = error;
  layout();
  sendState();
}

function loadSite(url) {
  const origin = siteOrigin();
  if (!origin) return setMode('setup');
  if (!loadedOnce) setMode('loading');
  site.webContents.loadURL(url && isSiteUrl(url) ? url : `${origin}/`).catch(() => {
    /* ошибку покажет did-fail-load */
  });
}

function createSiteView() {
  const ses = session.fromPartition(PARTITION);
  // Метка в User-Agent: сайт прячет кнопку «Скачать лаунчер» внутри лаунчера.
  const ua = ses.getUserAgent().replace(/\s?Electron\/\S+/, '').replace(/\s?arrestov-launcher\/\S+/i, '');
  ses.setUserAgent(`${ua} ArrestovLauncher/${app.getVersion()}`);

  // Разрешаем только то, что нужно сайту: вставку скрина из буфера и полноэкранное видео.
  const allowed = new Set(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen']);
  ses.setPermissionRequestHandler((_wc, permission, cb, details) => {
    if (permission === 'fullscreen') return cb(true);
    cb(allowed.has(permission) && isSiteUrl(details.requestingUrl));
  });
  ses.setPermissionCheckHandler((_wc, permission, origin) => allowed.has(permission) && (permission === 'fullscreen' || isSiteUrl(origin)));

  site = new WebContentsView({
    webPreferences: {
      partition: PARTITION,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  site.setBackgroundColor(BG);
  win.contentView.addChildView(site);
  const wc = site.webContents;

  // Внутри окна — только сайт семьи. Discord, YouTube и прочее открываются в браузере.
  const guard = (e, url) => {
    if (!isSiteUrl(url)) {
      e.preventDefault();
      openExternal(url);
    }
  };
  wc.on('will-navigate', guard);
  wc.on('will-redirect', guard);
  wc.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-attach-webview', (e) => e.preventDefault());

  // Страница ошибки Chromium открывается с тем же адресом — её не считаем загруженным сайтом.
  wc.on('did-start-loading', () => {
    navFailed = false;
    sendState();
  });
  wc.on('did-stop-loading', sendState);
  wc.on('did-navigate', sendState);
  wc.on('did-navigate-in-page', sendState);
  wc.on('page-title-updated', (_e, title) => win?.setTitle(title || 'Arrestov'));
  wc.on('dom-ready', () => {
    if (navFailed || !isSiteUrl(wc.getURL())) return;
    loadedOnce = true;
    if (mode !== 'site') setMode('site');
  });
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3: загрузку прервали сами (новый переход)
    navFailed = true;
    settings.lastUrl = isSiteUrl(url) ? url : settings.lastUrl;
    setMode('offline', describeError(code, desc));
  });
  wc.on('render-process-gone', () => setMode('offline', 'Страница закрылась с ошибкой.'));
  wc.on('enter-html-full-screen', () => {
    htmlFullscreen = true;
    win.setFullScreen(true);
    layout();
    sendState();
  });
  wc.on('leave-html-full-screen', () => {
    htmlFullscreen = false;
    win.setFullScreen(false);
    layout();
    sendState();
  });
  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    const ctrl = input.control || input.meta;
    const key = input.key;
    if (key === 'F5' || (ctrl && key.toLowerCase() === 'r' && !input.alt)) {
      e.preventDefault();
      wc.reload();
    } else if (input.alt && key === 'ArrowLeft') {
      e.preventDefault();
      if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    } else if (input.alt && key === 'ArrowRight') {
      e.preventDefault();
      if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    } else if (ctrl && (key === '=' || key === '+')) {
      e.preventDefault();
      zoom(+1);
    } else if (ctrl && key === '-') {
      e.preventDefault();
      zoom(-1);
    } else if (ctrl && key === '0') {
      e.preventDefault();
      zoom(0);
    } else if (key === 'F11') {
      e.preventDefault();
      win.setFullScreen(!win.isFullScreen());
    }
  });
  wc.setZoomLevel(Number(settings.zoom) || 0);
}

function describeError(code, desc) {
  if ([-105, -106, -109, -118, -137, -21, -100, -101, -102, -7].includes(code)) {
    return 'Нет связи с сайтом. Проверьте интернет и попробуйте ещё раз.';
  }
  if (code <= -200 && code > -300) return 'Сайт не прошёл проверку безопасности (сертификат). Обратитесь к админу семьи.';
  return `Не удалось открыть сайт (${desc || code}).`;
}

function zoom(dir) {
  const wc = site?.webContents;
  if (!wc) return;
  const next = dir === 0 ? 0 : Math.max(-3, Math.min(3, wc.getZoomLevel() + dir * 0.5));
  wc.setZoomLevel(next);
  settings.zoom = next;
  saveSettings();
}

function createWindow() {
  const b = settings.bounds ?? {};
  win = new BrowserWindow({
    width: b.width ?? 1280,
    height: b.height ?? 820,
    x: b.x,
    y: b.y,
    minWidth: 400,
    minHeight: 560,
    show: false,
    title: 'Arrestov',
    backgroundColor: BG,
    icon: path.join(ROOT, 'build', 'icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: process.platform === 'darwin' ? true : { color: BG, symbolColor: '#C9CDD3', height: BAR },
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  Menu.setApplicationMenu(null);
  if (settings.maximized) win.maximize();

  // Панель лаунчера — локальный файл; уйти с него нельзя.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.loadFile(UI_FILE);

  createSiteView();
  for (const ev of ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) win.on(ev, layout);
  win.once('ready-to-show', () => {
    win.show();
    layout();
  });
  win.on('close', () => {
    settings.maximized = win.isMaximized();
    if (!win.isMaximized() && !win.isFullScreen()) settings.bounds = win.getBounds();
    saveSettings();
  });
  win.on('closed', () => {
    win = null;
    site = null;
  });

  loadSite();
}

// ───────── Связь с панелью ─────────

/** Команды принимаем только от своей панели (локальный файл), не от сайта. */
const fromUi = (e) => win && e.sender === win.webContents && e.senderFrame?.url === UI_URL;

ipcMain.on('ui:ready', (e) => {
  if (fromUi(e)) sendState();
});

ipcMain.on('ui:nav', (e, action) => {
  if (!fromUi(e) || !site) return;
  const wc = site.webContents;
  const h = wc.navigationHistory;
  if (action === 'back' && h.canGoBack()) h.goBack();
  else if (action === 'forward' && h.canGoForward()) h.goForward();
  else if (action === 'reload') mode === 'site' ? wc.reload() : loadSite(settings.lastUrl);
  else if (action === 'home') loadSite();
});

ipcMain.on('ui:menu', (e) => {
  if (!fromUi(e) || !win) return;
  const wc = site?.webContents;
  const items = [
    { label: 'Обновить', accelerator: 'F5', click: () => wc?.reload() },
    { label: 'Крупнее', accelerator: 'CmdOrCtrl+=', click: () => zoom(+1) },
    { label: 'Мельче', accelerator: 'CmdOrCtrl+-', click: () => zoom(-1) },
    { label: 'Обычный размер', accelerator: 'CmdOrCtrl+0', click: () => zoom(0) },
    { label: 'Во весь экран', accelerator: 'F11', click: () => win.setFullScreen(!win.isFullScreen()) },
    { type: 'separator' },
    { label: 'Открыть в браузере', enabled: !!siteOrigin(), click: () => openExternal(wc?.getURL() || siteOrigin()) },
  ];
  if (canChangeSite()) items.push({ label: 'Сменить адрес сайта…', click: () => setMode('setup') });
  items.push(
    { type: 'separator' },
    {
      label: 'Выйти из всех аккаунтов в лаунчере',
      click: async () => {
        const { response } = await dialog.showMessageBox(win, {
          type: 'question',
          buttons: ['Выйти', 'Отмена'],
          defaultId: 1,
          cancelId: 1,
          title: 'Arrestov',
          message: 'Выйти из всех аккаунтов в лаунчере?',
          detail: 'Сохранённые аккаунты пропадут, войти можно будет заново по нику и паролю.',
        });
        if (response !== 0) return;
        await session.fromPartition(PARTITION).clearStorageData();
        loadSite();
      },
    },
    { label: `Arrestov ${app.getVersion()}`, enabled: false },
  );
  Menu.buildFromTemplate(items).popup({ window: win });
});

ipcMain.handle('ui:setSite', (e, value) => {
  if (!fromUi(e)) return { ok: false, error: 'Нет доступа' };
  if (!canChangeSite()) return { ok: false, error: 'Адрес задан при сборке лаунчера' };
  const origin = normalizeSite(value);
  if (!origin) return { ok: false, error: 'Нужен адрес сайта, например arrestov.vercel.app' };
  settings.siteUrl = origin;
  delete settings.lastUrl;
  saveSettings();
  loadedOnce = false;
  loadSite();
  return { ok: true };
});

ipcMain.on('ui:cancelSetup', (e) => {
  if (fromUi(e) && siteOrigin()) loadSite();
});

// ───────── Запуск ─────────

// Для автотестов без сборки: отдельная папка данных.
if (!app.isPackaged && process.env.ARRESTOV_USER_DATA) app.setPath('userData', process.env.ARRESTOV_USER_DATA);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  // Никаких других окон и встроенных <webview> из приложения.
  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-attach-webview', (ev) => ev.preventDefault());
  });
  app.whenReady().then(() => {
    loadSettings();
    createWindow();
  });
  app.on('window-all-closed', () => app.quit());
}
