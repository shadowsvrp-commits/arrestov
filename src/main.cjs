'use strict';
// Лаунчер семьи Arrestov: отдельное окно с сайтом семьи и SHADER (две вкладки одного приложения).
// Сайт открывается в изолированном виде (без доступа к компьютеру, кроме микрофона для голосовых каналов),
// внешние ссылки — в обычном браузере.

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
const UPDATE_EVERY = 2 * 3600_000; // как часто проверять обновления, пока лаунчер открыт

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
// Два раздела одного приложения — два вида: сайт семьи (Arrestov) и SHADER (серверы, голос, программы).
// Сессия общая (один вход), страницы свои: голос в SHADER не обрывается, пока открыт сайт семьи.

const SECTIONS = ['arrestov', 'shader'];
const ROOT_PATH = { arrestov: '/', shader: '/shader' };
const VOICE_MARK = '🔊'; // SHADER ставит его в начало заголовка, пока вы в голосовом канале

/** @type {BrowserWindow | null} */
let win = null;
/** @type {Record<string, WebContentsView | null>} */
const views = { arrestov: null, shader: null };
const freshStatus = () => ({ loaded: false, failed: false, navFailed: false, error: '', failedUrl: '', lastUrl: '', title: '', wasLogin: false });
const status = { arrestov: freshStatus(), shader: freshStatus() };
let active = 'arrestov';
let setupOpen = false;
let htmlFullscreen = false;
let voiceLive = false;

const isSiteUrl = (url) => {
  try {
    return new URL(url).origin === siteOrigin();
  } catch {
    return false;
  }
};

/** Раздел адреса: /shader… — SHADER, вход (/login) — общий (остаётся там, где открыт), остальное — сайт семьи. */
function sectionOf(url) {
  try {
    const { pathname } = new URL(url);
    if (/^\/shader(\/|$)/.test(pathname)) return 'shader';
    if (pathname === '/login') return null;
    return 'arrestov';
  } catch {
    return null;
  }
}

const current = () => views[active];

function computeMode() {
  if (!siteOrigin() || setupOpen) return 'setup';
  const st = status[active];
  if (st.failed) return 'offline';
  if (!st.loaded) return 'loading';
  return 'site';
}

function openExternal(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' || u.protocol === 'http:') void shell.openExternal(u.toString());
  } catch {
    /* игнорируем кривые ссылки */
  }
}

function layout() {
  if (!win) return;
  const [w, h] = win.getContentSize();
  const top = htmlFullscreen ? 0 : BAR;
  const shown = computeMode() === 'site';
  for (const s of SECTIONS) {
    const v = views[s];
    if (!v) continue;
    v.setBounds({ x: 0, y: top, width: w, height: Math.max(0, h - top) });
    v.setVisible(shown && s === active);
  }
}

function sendState() {
  if (!win || win.isDestroyed()) return;
  const wc = current()?.webContents;
  const nav = wc?.navigationHistory;
  win.webContents.send('state', {
    mode: computeMode(),
    section: active,
    error: status[active].error,
    host: siteOrigin() ? new URL(siteOrigin()).host : '',
    canBack: !!nav?.canGoBack(),
    canForward: !!nav?.canGoForward(),
    loading: !!wc?.isLoading(),
    canChangeSite: canChangeSite(),
    version: app.getVersion(),
    platform: process.platform,
    fullscreen: htmlFullscreen,
    voiceLive,
    update,
  });
}

function refresh() {
  layout();
  sendState();
}

/** Открыть адрес в виде раздела (вид создаётся при первом заходе). Без адреса — главная раздела. */
function loadIn(section, url) {
  const origin = siteOrigin();
  if (!origin) return refresh();
  const v = views[section] ?? createView(section);
  const st = status[section];
  if (!st.loaded) st.failed = false; // снова «Подключаемся…», а не прошлая ошибка
  v.webContents.loadURL(url && isSiteUrl(url) ? url : `${origin}${ROOT_PATH[section]}`).catch(() => {
    /* ошибку покажет did-fail-load */
  });
  refresh();
}

/** Показать раздел. С адресом — открыть его там; без — раздел остаётся там, где был. */
function show(section, url) {
  if (!SECTIONS.includes(section) || !win) return;
  active = section;
  if (settings.section !== section) {
    settings.section = section;
    saveSettings();
  }
  if (url || !views[section]) loadIn(section, url);
  win.setTitle(status[section].title || 'Arrestov');
  refresh();
  if (computeMode() === 'site') views[section].webContents.focus();
}

/**
 * Переход из одного раздела в другой. На главную раздела (кнопка SHADER на сайте, «← Arrestov») —
 * просто показываем его вкладку как была: так не теряется открытый канал и голос.
 */
function jump(to, url) {
  const u = new URL(url);
  const home = u.pathname === ROOT_PATH[to] && !u.search && !u.hash;
  show(to, home && views[to] && status[to].loaded ? undefined : url);
}

/** Клик по вкладке. Повторный клик — на главную раздела (но не выкидываем из голосового канала). */
function switchTab(section) {
  if (section !== active || computeMode() !== 'site') return show(section);
  if (section === 'shader' && voiceLive) return;
  loadIn(section);
}

function reloadActive() {
  const st = status[active];
  const wc = current()?.webContents;
  if (computeMode() === 'site' && wc) wc.reload();
  else loadIn(active, st.failedUrl || st.lastUrl || undefined);
}

function setupSession() {
  const ses = session.fromPartition(PARTITION);
  // Метка в User-Agent: сайт прячет кнопку «Скачать лаунчер» внутри лаунчера.
  const ua = ses.getUserAgent().replace(/\s?Electron\/\S+/, '').replace(/\s?arrestov-launcher\/\S+/i, '');
  ses.setUserAgent(`${ua} ArrestovLauncher/${app.getVersion()}`);

  // Разрешаем только то, что нужно сайту: вставку скрина из буфера, полноэкранное видео
  // и микрофон для голосовых каналов SHADER. Камеру, экран и всё остальное — нет.
  const allowed = new Set(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen']);
  const audioOnly = (types) => Array.isArray(types) && types.length > 0 && types.every((t) => t === 'audio');
  ses.setPermissionRequestHandler((_wc, permission, cb, details) => {
    if (permission === 'fullscreen') return cb(true);
    if (permission === 'media') return cb(isSiteUrl(details.requestingUrl) && audioOnly(details.mediaTypes));
    cb(allowed.has(permission) && isSiteUrl(details.requestingUrl));
  });
  ses.setPermissionCheckHandler((_wc, permission, origin, details) => {
    if (permission === 'media') return isSiteUrl(origin) && details?.mediaType !== 'video';
    return allowed.has(permission) && (permission === 'fullscreen' || isSiteUrl(origin));
  });
}

/** Сочетания клавиш — и на странице, и на панели лаунчера. Действуют на открытый раздел. */
function handleKeys(e, input) {
  if (input.type !== 'keyDown' || !win) return;
  const ctrl = input.control || input.meta;
  const key = input.key;
  const h = current()?.webContents.navigationHistory;
  if (key === 'F5' || (ctrl && key.toLowerCase() === 'r' && !input.alt)) {
    e.preventDefault();
    reloadActive();
  } else if (ctrl && !input.alt && !input.shift && (key === '1' || key === '2')) {
    e.preventDefault();
    show(key === '1' ? 'arrestov' : 'shader');
  } else if (input.alt && key === 'ArrowLeft') {
    e.preventDefault();
    if (h?.canGoBack()) h.goBack();
  } else if (input.alt && key === 'ArrowRight') {
    e.preventDefault();
    if (h?.canGoForward()) h.goForward();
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
}

function createView(section) {
  const v = new WebContentsView({
    webPreferences: {
      partition: PARTITION,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
      devTools: !app.isPackaged,
      // Голос и чат SHADER живут, пока окно свёрнуто или открыт сайт семьи.
      backgroundThrottling: section !== 'shader',
    },
  });
  v.setBackgroundColor(BG);
  v.setVisible(false);
  win.contentView.addChildView(v);
  views[section] = v;
  const wc = v.webContents;
  const st = status[section];

  // Внутри окна — только сайт семьи. Discord, YouTube и прочее открываются в браузере.
  // Ссылка в другой раздел открывается его вкладкой, а эта страница остаётся как была (голос не рвётся).
  const guard = (e, url) => {
    if (!isSiteUrl(url)) {
      e.preventDefault();
      openExternal(url);
      return;
    }
    const to = sectionOf(url);
    if (to && to !== section) {
      e.preventDefault();
      jump(to, url);
    }
  };
  wc.on('will-navigate', guard);
  wc.on('will-redirect', guard);
  wc.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-attach-webview', (e) => e.preventDefault());

  const navigated = (url) => {
    if (!isSiteUrl(url)) return sendState();
    const to = sectionOf(url);
    if (to && to !== section) {
      // Сайт сам перешёл в другой раздел без смены страницы: показываем его там, а здесь возвращаемся на своё место.
      jump(to, url);
      loadIn(section, st.lastUrl || undefined);
      return;
    }
    if (to) {
      st.lastUrl = url;
      // Вошли в одном разделе — второй тоже должен увидеть аккаунт.
      if (st.wasLogin) for (const o of SECTIONS) if (o !== section && views[o] && status[o].loaded) views[o].webContents.reload();
    }
    st.wasLogin = to === null;
    sendState();
  };
  wc.on('did-navigate', (_e, url) => navigated(url));
  wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
    if (isMainFrame) navigated(url);
  });

  // Страница ошибки Chromium открывается с тем же адресом — её не считаем загруженным сайтом.
  wc.on('did-start-loading', () => {
    st.navFailed = false;
    sendState();
  });
  wc.on('did-stop-loading', sendState);
  wc.on('page-title-updated', (_e, title) => {
    st.title = title;
    if (section === active) win?.setTitle(title || 'Arrestov');
    if (section === 'shader' && title.startsWith(VOICE_MARK) !== voiceLive) {
      voiceLive = !voiceLive;
      sendState();
    }
  });
  wc.on('dom-ready', () => {
    if (st.navFailed || !isSiteUrl(wc.getURL())) return;
    const was = st.loaded && !st.failed;
    st.loaded = true;
    st.failed = false;
    st.error = '';
    if (!was) refresh();
  });
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3: загрузку прервали сами (новый переход)
    st.navFailed = true;
    st.failed = true;
    st.error = describeError(code, desc);
    if (isSiteUrl(url)) st.failedUrl = url;
    if (section === 'shader') voiceLive = false;
    refresh();
  });
  wc.on('render-process-gone', () => {
    st.failed = true;
    st.error = 'Страница закрылась с ошибкой.';
    if (section === 'shader') voiceLive = false;
    refresh();
  });
  wc.on('enter-html-full-screen', () => {
    htmlFullscreen = true;
    win.setFullScreen(true);
    refresh();
  });
  wc.on('leave-html-full-screen', () => {
    htmlFullscreen = false;
    win.setFullScreen(false);
    refresh();
  });
  wc.on('before-input-event', handleKeys);
  wc.setZoomLevel(Number(settings.zoom) || 0);
  return v;
}

function describeError(code, desc) {
  if ([-105, -106, -109, -118, -137, -21, -100, -101, -102, -7].includes(code)) {
    return 'Нет связи с сайтом. Проверьте интернет и попробуйте ещё раз.';
  }
  if (code <= -200 && code > -300) return 'Сайт не прошёл проверку безопасности (сертификат). Обратитесь к админу семьи.';
  return `Не удалось открыть сайт (${desc || code}).`;
}

function zoom(dir) {
  const wc = current()?.webContents;
  if (!wc) return;
  const next = dir === 0 ? 0 : Math.max(-3, Math.min(3, wc.getZoomLevel() + dir * 0.5));
  for (const s of SECTIONS) views[s]?.webContents.setZoomLevel(next);
  settings.zoom = next;
  saveSettings();
}

function saveWindowState() {
  if (!win || win.isDestroyed()) return;
  settings.maximized = win.isMaximized();
  if (!win.isMaximized() && !win.isFullScreen()) settings.bounds = win.getBounds();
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
  win.webContents.on('before-input-event', handleKeys);
  win.loadFile(UI_FILE);

  setupSession();
  for (const ev of ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) win.on(ev, layout);
  win.once('ready-to-show', () => {
    win.show();
    layout();
  });
  win.on('close', saveWindowState);
  win.on('closed', () => {
    win = null;
    views.arrestov = null;
    views.shader = null;
  });

  // Открываем тот раздел, где были в прошлый раз.
  active = settings.section === 'shader' ? 'shader' : 'arrestov';
  if (siteOrigin()) loadIn(active);
  else refresh();
}

// ───────── Обновления ─────────
// Новая версия выкладывается в GitHub Releases (latest.yml + Arrestov-Setup.exe).
// Лаунчер сам её находит, скачивает в фоне и ставит: по кнопке «Перезапустить» или сам при закрытии.

/** @type {{ state: 'idle' | 'checking' | 'downloading' | 'ready' | 'updated', version?: string, percent?: number }} */
let update = { state: 'idle' };
let updater = null;
let updateTimer = null;
let manualCheck = false;

function setUpdate(next) {
  update = next;
  sendState();
}

/** Адрес для проверки без сборки: ARRESTOV_UPDATE_URL=http://localhost:8080 npm start (только для тестов). */
const DEV_UPDATE_URL = app.isPackaged ? null : process.env.ARRESTOV_UPDATE_URL || null;

function setupUpdates() {
  // Ставить обновления умеет только установленная программа (NSIS на Windows).
  if (!(app.isPackaged && process.platform === 'win32') && !DEV_UPDATE_URL) return;
  try {
    ({ autoUpdater: updater } = require('electron-updater'));
  } catch {
    return;
  }
  if (DEV_UPDATE_URL) {
    // Без сборки нет app-update.yml — пишем его сами в папку данных.
    const devConfig = path.join(app.getPath('userData'), 'dev-app-update.yml');
    fs.writeFileSync(devConfig, `provider: generic\nurl: ${DEV_UPDATE_URL}\nupdaterCacheDirName: arrestov-launcher-updater-dev\n`);
    updater.forceDevUpdateConfig = true;
    updater.updateConfigPath = devConfig;
  }
  // В тестовом режиме пишем журнал в консоль, в установленной программе — молчим.
  updater.logger = DEV_UPDATE_URL ? console : null;
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;
  // Имя файла не меняется от версии к версии, поэтому качаем установщик целиком (около 100 МБ, один раз).
  updater.disableDifferentialDownload = true;

  updater.on('checking-for-update', () => {
    if (update.state === 'idle') setUpdate({ state: 'checking' });
  });
  updater.on('update-not-available', () => {
    if (update.state === 'checking') setUpdate({ state: 'idle' });
    if (manualCheck) notify('У вас последняя версия', `Arrestov ${app.getVersion()}`);
    manualCheck = false;
  });
  updater.on('update-available', (info) => {
    manualCheck = false;
    setUpdate({ state: 'downloading', version: info.version, percent: 0 });
  });
  updater.on('download-progress', (p) => {
    const percent = Math.max(0, Math.min(100, Math.round(p.percent || 0)));
    if (update.state === 'downloading' && percent !== update.percent) setUpdate({ ...update, percent });
  });
  updater.on('update-downloaded', (info) => setUpdate({ state: 'ready', version: info.version }));
  updater.on('error', () => {
    // Нет интернета или GitHub недоступен — тихо попробуем позже.
    if (update.state === 'checking' || update.state === 'downloading') setUpdate({ state: 'idle' });
    if (manualCheck) notify('Не удалось проверить обновления', 'Проверьте интернет и попробуйте позже.');
    manualCheck = false;
  });

  const check = () => {
    if (canCheck()) runCheck();
  };
  setTimeout(check, 3000);
  updateTimer = setInterval(check, UPDATE_EVERY);
}

/** Пока идёт проверка или загрузка, второй раз не начинаем. */
const canCheck = () => update.state === 'idle' || update.state === 'updated';

function checkUpdatesNow() {
  if (!updater) return notify('Обновления', 'Проверка работает в установленной программе.');
  if (update.state === 'ready') return installUpdate();
  if (!canCheck()) return;
  manualCheck = true;
  runCheck();
}

/** Ошибки проверки и загрузки приходят событием 'error', промисы просто гасим. */
function runCheck() {
  updater
    .checkForUpdates()
    .then((r) => r?.downloadPromise?.catch(() => {}))
    .catch(() => {});
}

function installUpdate() {
  if (!updater || update.state !== 'ready') return;
  clearInterval(updateTimer);
  saveWindowState();
  // Тихая установка поверх старой версии и сразу запуск новой.
  setImmediate(() => updater.quitAndInstall(true, true));
}

function notify(message, detail) {
  if (!win || win.isDestroyed()) return;
  void dialog.showMessageBox(win, { type: 'info', buttons: ['OK'], title: 'Arrestov', message, detail });
}

/** После обновления один раз показываем «Обновлено до …». */
function markVersion() {
  const prev = settings.lastVersion;
  if (prev && prev !== app.getVersion()) update = { state: 'updated', version: app.getVersion() };
  if (prev !== app.getVersion()) {
    settings.lastVersion = app.getVersion();
    saveSettings();
  }
}

// ───────── Связь с панелью ─────────

/** Команды принимаем только от своей панели (локальный файл), не от сайта. */
const fromUi = (e) => win && e.sender === win.webContents && e.senderFrame?.url === UI_URL;

ipcMain.on('ui:ready', (e) => {
  if (fromUi(e)) sendState();
});

ipcMain.on('ui:nav', (e, action) => {
  if (!fromUi(e) || !win) return;
  const h = current()?.webContents.navigationHistory;
  if (action === 'back' && h?.canGoBack()) h.goBack();
  else if (action === 'forward' && h?.canGoForward()) h.goForward();
  else if (action === 'reload') reloadActive();
  else if (action === 'home') loadIn(active);
  else if (action === 'arrestov' || action === 'shader') switchTab(action);
  else if (action === 'voice') show('shader');
});

ipcMain.on('ui:menu', (e) => {
  if (!fromUi(e) || !win) return;
  const wc = current()?.webContents;
  const items = [
    { label: 'Сайт семьи', accelerator: 'CmdOrCtrl+1', type: 'checkbox', checked: active === 'arrestov', click: () => show('arrestov') },
    { label: voiceLive ? 'SHADER — вы в голосе' : 'SHADER', accelerator: 'CmdOrCtrl+2', type: 'checkbox', checked: active === 'shader', click: () => show('shader') },
    { type: 'separator' },
    { label: 'Обновить', accelerator: 'F5', click: reloadActive },
    { label: 'Крупнее', accelerator: 'CmdOrCtrl+=', click: () => zoom(+1) },
    { label: 'Мельче', accelerator: 'CmdOrCtrl+-', click: () => zoom(-1) },
    { label: 'Обычный размер', accelerator: 'CmdOrCtrl+0', click: () => zoom(0) },
    { label: 'Во весь экран', accelerator: 'F11', click: () => win.setFullScreen(!win.isFullScreen()) },
    { type: 'separator' },
    { label: 'Открыть в браузере', enabled: !!siteOrigin(), click: () => openExternal(wc?.getURL() || siteOrigin()) },
  ];
  if (canChangeSite()) {
    items.push({
      label: 'Сменить адрес сайта…',
      click: () => {
        setupOpen = true;
        refresh();
      },
    });
  }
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
        for (const s of SECTIONS) if (views[s]) loadIn(s);
      },
    },
    {
      label: update.state === 'ready' ? `Установить обновление ${update.version}` : 'Проверить обновления',
      enabled: canCheck() || update.state === 'ready',
      click: checkUpdatesNow,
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
  setupOpen = false;
  voiceLive = false;
  for (const s of SECTIONS) {
    Object.assign(status[s], freshStatus()); // объект держат обработчики вида — меняем на месте
    if (views[s]) loadIn(s);
  }
  if (!views[active]) loadIn(active);
  return { ok: true };
});

ipcMain.on('ui:update', (e, action) => {
  if (!fromUi(e)) return;
  if (action === 'install') installUpdate();
  else if (action === 'dismiss' && update.state === 'updated') setUpdate({ state: 'idle' });
});

ipcMain.on('ui:cancelSetup', (e) => {
  if (!fromUi(e) || !siteOrigin()) return;
  setupOpen = false;
  if (!views[active] || !status[active].loaded) loadIn(active);
  else refresh();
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
    markVersion();
    createWindow();
    setupUpdates();
  });
  app.on('window-all-closed', () => app.quit());
}
