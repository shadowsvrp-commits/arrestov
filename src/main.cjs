'use strict';
// SHADER для Windows: окно приложения SHADER (серверы и голос, документы, памятка, состав, программы).
// Страницы открываются в изолированном виде (без доступа к компьютеру, кроме микрофона для голосовых каналов),
// внешние ссылки — в обычном браузере.

const { app, BrowserWindow, WebContentsView, Menu, ipcMain, shell, session, dialog, net } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createStore } = require('./store.cjs');

const BAR = 40; // высота верхней панели
const BG = '#060607';
const NAME = 'SHADER';
const ROOT = path.join(__dirname, '..');
const UI_FILE = path.join(ROOT, 'ui', 'index.html');
const UI_URL = pathToFileURL(UI_FILE).href;
const PARTITION = 'persist:shader';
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
// Одно приложение, два вида: серверы (каналы и голос) и всё остальное (главная, документы, памятка, состав…).
// Сессия общая (один вход), страницы свои: голос на сервере не обрывается, пока открыты другие разделы.

const SECTIONS = ['main', 'servers'];
const ROOT_PATH = { main: '/shader', servers: '/shader/s' };
const VOICE_MARK = '🔊'; // SHADER ставит его в начало заголовка, пока вы в голосовом канале

/** @type {BrowserWindow | null} */
let win = null;
/** @type {Record<string, WebContentsView | null>} */
const views = { main: null, servers: null };
const freshStatus = () => ({ loaded: false, failed: false, navFailed: false, error: '', failedUrl: '', lastUrl: '', title: '', wasLogin: false });
const status = { main: freshStatus(), servers: freshStatus() };
let active = 'main';
let setupOpen = false;
let storeOpen = false; // экран «Игры» поверх сайта
let htmlFullscreen = false;
let voiceLive = false;

const isSiteUrl = (url) => {
  try {
    return new URL(url).origin === siteOrigin();
  } catch {
    return false;
  }
};

/** Вид для адреса: /shader/s… — серверы, вход (/login) — общий (остаётся там, где открыт), остальное — главный. */
function sectionOf(url) {
  try {
    const { pathname } = new URL(url);
    if (/^\/shader\/s(\/|$)/.test(pathname)) return 'servers';
    if (pathname === '/login') return null;
    return 'main';
  } catch {
    return null;
  }
}

const current = () => views[active];

/**
 * Вход через Discord (привязка аккаунта) идёт прямо в окне: в обычном браузере человек может быть не залогинен
 * в Discord, а вернуться надо сюда же. Только страницы входа и подтверждения — остальное в браузере.
 */
function isDiscordAuth(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === 'discord.com' || u.hostname === 'www.discord.com')
      && /^\/(?:oauth2\/authorize|login|api\/oauth2\/authorize)(?:\/|$)/.test(u.pathname);
  } catch {
    return false;
  }
}

function computeMode() {
  if (!siteOrigin() || setupOpen) return 'setup';
  if (storeOpen) return 'store';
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
    gamesUpdate: !!store?.state().some((g) => g.hasUpdate),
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
  win.setTitle(status[section].title || NAME);
  refresh();
  if (computeMode() === 'site') views[section].webContents.focus();
}

/**
 * Переход из одного вида в другой. На главную вида («Серверы» в меню сайта) — просто показываем его как был:
 * так не теряется открытый канал и голос.
 */
function jump(to, url) {
  const u = new URL(url);
  const home = u.pathname === ROOT_PATH[to] && !u.search && !u.hash;
  show(to, home && views[to] && status[to].loaded ? undefined : url);
}

function reloadActive() {
  const st = status[active];
  const wc = current()?.webContents;
  if (computeMode() === 'site' && wc) wc.reload();
  else loadIn(active, st.failedUrl || st.lastUrl || undefined);
}

function setupSession() {
  const ses = session.fromPartition(PARTITION);
  // Метка в User-Agent: по ней сайт открывает разделы приложения (в браузере — только страница со скачиванием).
  const ua = ses.getUserAgent().replace(/\s?Electron\/\S+/, '').replace(/\s?(?:arrestov-launcher|SHADER)\/\S+/gi, '');
  ses.setUserAgent(`${ua} ShaderApp/${app.getVersion()}`);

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
      // Голос и чат на сервере живут, пока окно свёрнуто или открыт другой раздел.
      backgroundThrottling: section !== 'servers',
    },
  });
  v.setBackgroundColor(BG);
  v.setVisible(false);
  win.contentView.addChildView(v);
  views[section] = v;
  const wc = v.webContents;
  const st = status[section];

  // Внутри окна — только SHADER (и вход через Discord). YouTube и прочее открываются в браузере.
  // Ссылка в другой вид открывается там, а эта страница остаётся как была (голос не рвётся).
  const guard = (e, url) => {
    if (isStoreLink(url)) {
      e.preventDefault();
      openStore();
      return;
    }
    if (isDiscordAuth(url)) return;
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
    if (isStoreLink(url)) openStore();
    else openExternal(url);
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
    if (section === active) win?.setTitle(title || NAME);
    if (section === 'servers' && title.startsWith(VOICE_MARK) !== voiceLive) {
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
    if (section === 'servers') voiceLive = false;
    refresh();
  });
  wc.on('render-process-gone', () => {
    st.failed = true;
    st.error = 'Страница закрылась с ошибкой.';
    if (section === 'servers') voiceLive = false;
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
    return 'Нет связи с SHADER. Проверьте интернет и попробуйте ещё раз.';
  }
  if (code <= -200 && code > -300) return 'Адрес не прошёл проверку безопасности (сертификат). Обратитесь к администрации.';
  return `Не удалось открыть SHADER (${desc || code}).`;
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
    title: NAME,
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
    views.main = null;
    views.servers = null;
  });

  // Открываем тот вид, где были в прошлый раз.
  active = settings.section === 'servers' ? 'servers' : 'main';
  if (siteOrigin()) loadIn(active);
  else refresh();
}

// ───────── Обновления ─────────
// Новая версия выкладывается в GitHub Releases (latest.yml + SHADER-Setup.exe).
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
    fs.writeFileSync(devConfig, `provider: generic\nurl: ${DEV_UPDATE_URL}\nupdaterCacheDirName: shader-updater-dev\n`);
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
    if (manualCheck) notify('У вас последняя версия', `${NAME} ${app.getVersion()}`);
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
  void dialog.showMessageBox(win, { type: 'info', buttons: ['OK'], title: NAME, message, detail });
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

// ───────── Игры ─────────
// Магазин игр SHADER (src/store.cjs): ставит самостоятельные игры и запускает их отдельным процессом.
// Ссылка shader://games/<id> на сайте открывает этот экран.

/** @type {ReturnType<typeof createStore> | null} */
let store = null;
let storeCheckedAt = 0;
const isStoreLink = (url) => /^shader:\/\/games(?:\/[a-z0-9-]*)?$/i.test(String(url));
// Для автотестов без сборки: своя «папка Windows» (игры — скрипты Node).
const DEV_STORE_ROOT = app.isPackaged ? null : process.env.SHADER_STORE_ROOT || null;
const storeSupported = () => process.platform === 'win32' || !!DEV_STORE_ROOT;

function setupStore() {
  const local = DEV_STORE_ROOT ? path.join(DEV_STORE_ROOT, 'Local') : process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  store = createStore({
    appData: DEV_STORE_ROOT ? path.join(DEV_STORE_ROOT, 'Roaming') : app.getPath('appData'),
    localAppData: local,
    temp: DEV_STORE_ROOT ? path.join(DEV_STORE_ROOT, 'Temp') : app.getPath('temp'),
    // Каталог и выпуски игр — с сайта SHADER, от имени аккаунта, с которым вошли в лаунчер (куки его сессии).
    site: () => siteOrigin() ?? '',
    siteFetch: (url, init) => session.fromPartition(PARTITION).fetch(url, init),
    // Части установщика — по временным ссылкам хранилища, без куки.
    fetch: (url, init) => net.fetch(url, init),
    // В автотестах «EXE» — скрипты Node.
    ...(DEV_STORE_ROOT ? { run: devRun, launch: (file, o) => void devRun(file, [], o?.env) } : {}),
    onChange: (games) => {
      if (win && !win.isDestroyed()) win.webContents.send('store', { games, supported: storeSupported() });
      sendState();
    },
  });
  // Раз в пару часов смотрим, не вышли ли обновления игр (точка на кнопке «Игры»).
  if (storeSupported()) {
    setTimeout(() => void refreshGames(true), 8000);
    setInterval(() => void refreshGames(true), UPDATE_EVERY);
  }
}

function devRun(file, args, env = {}) {
  return new Promise((resolve) => {
    const { spawn } = require('node:child_process');
    const c = spawn(process.execPath, [file, ...args], { stdio: 'ignore', env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ASAR: '1' } });
    c.once('error', () => resolve(-1));
    c.once('exit', (code) => resolve(code ?? -1));
  });
}

/**
 * Каталог с сайта (что открыто этому аккаунту — вошли, вышли, дали доступ), затем версии открытых игр:
 * только что открытых — сразу, остальных — не чаще раза в 30 с.
 */
async function refreshGames(force = false) {
  if (!store) return;
  const before = new Set(store.catalog.filter((g) => store.isOpen(g.id)).map((g) => g.id));
  await store.sync().catch(() => {});
  if (!storeSupported()) return;
  const stale = force || Date.now() - storeCheckedAt > 30_000;
  if (stale) storeCheckedAt = Date.now();
  for (const g of store.catalog) if (store.isOpen(g.id) && (stale || !before.has(g.id))) void store.refresh(g.id).catch(() => {});
}

function openStore() {
  if (!win || !siteOrigin()) return;
  storeOpen = true;
  setupOpen = false;
  win.setTitle(`Игры — ${NAME}`);
  refresh();
  void refreshGames();
}

function closeStore() {
  if (!storeOpen) return;
  storeOpen = false;
  win?.setTitle(status[active].title || NAME);
  refresh();
  if (computeMode() === 'site') current()?.webContents.focus();
  else if (!views[active]) loadIn(active);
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
  else if (action === 'voice') {
    closeStore();
    show('servers');
  } else if (action === 'games') {
    if (storeOpen) closeStore();
    else openStore();
  }
});

ipcMain.on('store:ready', (e) => {
  if (fromUi(e) && store) win.webContents.send('store', { games: store.state(), supported: storeSupported() });
});

ipcMain.handle('store:act', async (e, id, action) => {
  if (!fromUi(e) || !store) return { ok: false, error: 'Нет доступа' };
  const game = store.catalog.find((g) => g.id === id);
  if (!game) return { ok: false, error: 'Такой игры нет' };
  if (!store.isOpen(id)) return { ok: false, error: 'Игра скоро выйдет' };
  if (!storeSupported()) return { ok: false, error: 'Игры ставятся в SHADER для Windows' };
  try {
    if (action === 'refresh') return { ok: true, game: await store.refresh(id) };
    if (action === 'install') return { ok: true, ...(await store.install(id)) };
    if (action === 'verify') return { ok: true, check: await store.verify(id) };
    if (action === 'play') return await store.play(id);
    if (action === 'cancel') {
      store.cancel(id);
      return { ok: true };
    }
    if (action === 'folder') {
      const dir = store.detect(id)?.dir;
      if (dir) void shell.openPath(dir);
      return { ok: !!dir };
    }
    if (action === 'uninstall') {
      const g = { ...store.catalog.find((x) => x.id === id), name: store.state().find((x) => x.id === id)?.name };
      const { response } = await dialog.showMessageBox(win, {
        type: 'question',
        buttons: ['Удалить', 'Отмена'],
        defaultId: 1,
        cancelId: 1,
        title: NAME,
        message: `Удалить ${g.name}?`,
        detail: `Сохранения останутся в папке %APPDATA%\\${g.dataDirName}: если поставить игру снова, прогресс вернётся.`,
      });
      if (response !== 0) return { ok: false, canceled: true };
      return await store.uninstall(id);
    }
    return { ok: false, error: 'Неизвестное действие' };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.on('ui:menu', (e) => {
  if (!fromUi(e) || !win) return;
  const items = [
    { label: storeOpen ? 'Вернуться в SHADER' : 'Игры', click: () => (storeOpen ? closeStore() : openStore()) },
    { type: 'separator' },
    { label: 'Обновить', accelerator: 'F5', click: reloadActive },
    { label: 'Крупнее', accelerator: 'CmdOrCtrl+=', click: () => zoom(+1) },
    { label: 'Мельче', accelerator: 'CmdOrCtrl+-', click: () => zoom(-1) },
    { label: 'Обычный размер', accelerator: 'CmdOrCtrl+0', click: () => zoom(0) },
    { label: 'Во весь экран', accelerator: 'F11', click: () => win.setFullScreen(!win.isFullScreen()) },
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
      label: 'Выйти из всех аккаунтов',
      click: async () => {
        const { response } = await dialog.showMessageBox(win, {
          type: 'question',
          buttons: ['Выйти', 'Отмена'],
          defaultId: 1,
          cancelId: 1,
          title: NAME,
          message: 'Выйти из всех аккаунтов в SHADER?',
          detail: 'Сохранённые аккаунты пропадут, войти можно будет заново по нику и паролю.',
        });
        if (response !== 0) return;
        await session.fromPartition(PARTITION).clearStorageData();
        for (const s of SECTIONS) if (views[s]) loadIn(s);
        void refreshGames(); // игры закрытого теста снова «Скоро»
      },
    },
    {
      label: update.state === 'ready' ? `Установить обновление ${update.version}` : 'Проверить обновления',
      enabled: canCheck() || update.state === 'ready',
      click: checkUpdatesNow,
    },
    { label: `${NAME} ${app.getVersion()}`, enabled: false },
  );
  Menu.buildFromTemplate(items).popup({ window: win });
});

ipcMain.handle('ui:setSite', (e, value) => {
  if (!fromUi(e)) return { ok: false, error: 'Нет доступа' };
  if (!canChangeSite()) return { ok: false, error: 'Адрес задан при сборке лаунчера' };
  const origin = normalizeSite(value);
  if (!origin) return { ok: false, error: 'Нужен адрес сайта, например shaderapp.vercel.app' };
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
else carryOldSettings();

/**
 * До 1.3 программа называлась иначе и хранила настройки в своей папке. Переносим размер окна и масштаб
 * (вход не переносим: у SHADER новый адрес, войти нужно один раз заново).
 */
function carryOldSettings() {
  try {
    const now = path.join(app.getPath('userData'), 'settings.json');
    const old = path.join(app.getPath('appData'), 'Arrestov', 'settings.json');
    if (fs.existsSync(now) || !fs.existsSync(old)) return;
    const prev = readJson(old) ?? {};
    const keep = {};
    for (const k of ['bounds', 'maximized', 'zoom', 'lastVersion']) if (k in prev) keep[k] = prev[k];
    fs.mkdirSync(path.dirname(now), { recursive: true });
    fs.writeFileSync(now, JSON.stringify(keep, null, 2));
  } catch {
    /* не критично */
  }
}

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
    setupStore();
    setupUpdates();
  });
  app.on('window-all-closed', () => app.quit());
}
