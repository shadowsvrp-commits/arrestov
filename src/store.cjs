'use strict';
// Магазин игр SHADER. Игры самостоятельные: у каждой свой EXE, папка, сохранения и обновления.
// Лаунчер только скачивает их установщик, проверяет SHA-256, ставит тихо, запускает EXE отдельным процессом
// и отпускает его. Удаление SHADER игру не трогает, удаление игры сохранения не трогает.
//
// Договор с игрой — shader-manifest.json (см. phantom-cards/docs/ARCHITECTURE.md). Выпуски игр лежат на сайте SHADER
// в закрытом хранилище: каталог, манифест и временные ссылки на части установщика сайт отдаёт по аккаунту SHADER,
// с которым вошли в лаунчер (закрытый тест — только тем, у кого есть доступ; права проверяет сайт).
// Что ставить и как называется EXE — задано здесь, в каталоге; из манифеста берутся только версия,
// установщик (имя, размер, SHA-256, части), список файлов и «что нового».

const crypto = require('node:crypto');
// В Electron обычный fs показывает .asar как папку; игре нужны настоящие байты файла (app.asar игры тоже проверяется).
const fs = (() => {
  try {
    return require('original-fs');
  } catch {
    return require('node:fs');
  }
})();
const path = require('node:path');
const { spawn } = require('node:child_process');

const CATALOG = Object.freeze([
  Object.freeze({
    id: 'phantom-cards',
    // Пока сайт не ответил — «Скоро». Аккаунтам с доступом сайт открывает название и установку.
    soon: true,
    name: 'СКОРО',
    tagline: 'Новая игра SHADER',
    about: '',
    exe: 'PhantomCards.exe',
    // Так их называет установщик игры (NSIS берёт имя файла программы); сборка игры сверяет это при каждом выпуске.
    uninstaller: 'Uninstall PhantomCards.exe',
    installDirName: 'PhantomCards',
    dataDirName: 'PhantomCards',
  }),
]);

const SEMVER = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const SHA = /^[a-f0-9]{64}$/;
const INSTALLER_RE = /^[A-Za-z0-9._-]{1,80}\.exe$/;
const MAX_INSTALLER = 2 * 1024 ** 3;
const MAX_MANIFEST = 2 * 1024 * 1024;
const MAX_FILES = 20000;
const MAX_PART = 64 * 1024 * 1024;
const MAX_PARTS = 64;
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;

/** Сравнение версий x.y.z: <0, 0, >0. */
function cmpVersion(a, b) {
  const x = String(a).split('.').map(Number);
  const y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
}

const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

/** Проверить манифест игры. Всё, что не сходится с каталогом или выглядит подозрительно, — отказ. */
function checkManifest(raw, game, { needFiles = false } = {}) {
  const m = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  if (!m || m.format !== 'shader-manifest' || m.manifestVersion !== 1) throw new Error('Это не манифест игры SHADER');
  if (m.id !== game.id) throw new Error('Манифест от другой игры');
  if (typeof m.version !== 'string' || !SEMVER.test(m.version)) throw new Error('В манифесте неверная версия');
  const inst = m.installer;
  if (!inst || typeof inst.file !== 'string' || !INSTALLER_RE.test(inst.file) || !isInt(inst.size, 1, MAX_INSTALLER) || typeof inst.sha256 !== 'string' || !SHA.test(inst.sha256)) {
    throw new Error('В манифесте неверные данные установщика');
  }
  if (m.exe !== game.exe || (m.uninstaller !== undefined && m.uninstaller !== game.uninstaller)) throw new Error('Манифест не совпадает с каталогом SHADER');
  let files = null;
  if (needFiles || m.files !== undefined) {
    if (!Array.isArray(m.files) || m.files.length === 0 || m.files.length > MAX_FILES) throw new Error('В манифесте нет списка файлов');
    files = m.files.map((f) => {
      if (!f || typeof f.path !== 'string' || f.path.length > 260 || !isInt(f.size, 0, MAX_INSTALLER) || typeof f.sha256 !== 'string' || !SHA.test(f.sha256)) {
        throw new Error('В манифесте неверный список файлов');
      }
      return { path: f.path, size: f.size, sha256: f.sha256 };
    });
  }
  return {
    version: m.version,
    releasedAt: typeof m.releasedAt === 'string' ? m.releasedAt.slice(0, 40) : '',
    notes: typeof m.notes === 'string' ? m.notes.slice(0, 4000) : '',
    installer: { file: inst.file, size: inst.size, sha256: inst.sha256 },
    files,
  };
}

/** Части установщика от сайта: размеры складываются в установщик, ссылки — только https (в автотестах — 127.0.0.1). */
function checkParts(raw, total) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PARTS) throw new Error('Сайт прислал неверный список частей');
  let sum = 0;
  const parts = raw.map((p) => {
    if (!p || !isInt(p.size, 1, MAX_PART) || typeof p.sha256 !== 'string' || !SHA.test(p.sha256) || typeof p.url !== 'string') throw new Error('Сайт прислал неверную часть установщика');
    let u;
    try {
      u = new URL(p.url);
    } catch {
      throw new Error('Неверная ссылка на часть установщика');
    }
    if (!(u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')))) throw new Error('Неверная ссылка на часть установщика');
    sum += p.size;
    return { size: p.size, sha256: p.sha256, url: u.toString() };
  });
  if (sum !== total) throw new Error('Части не складываются в установщик');
  return parts;
}

/** Путь файла из манифеста внутри папки игры. Абсолютные пути и выход из папки — null. */
function safeJoin(dir, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\') || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) return null;
  if (rel.split('/').some((s) => s === '..' || s === '.' || s === '')) return null;
  const root = path.resolve(dir);
  const full = path.resolve(root, ...rel.split('/'));
  return full.startsWith(root + path.sep) ? full : null;
}

async function sha256File(file, onBytes) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) {
    hash.update(chunk);
    onBytes?.(chunk.length);
  }
  return hash.digest('hex');
}

/** Окружение для игры: без переменных Electron лаунчера, чтобы игра запустилась как обычная программа. */
function cleanEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(ELECTRON_|NODE_OPTIONS$|CHROME_|SHADER_LINK$)/.test(k)) env[k] = v;
  return env;
}

/** Запустить программу и дождаться её завершения. Код возврата; по таймауту — процесс останавливается. */
function defaultRun(file, args, { timeoutMs = 600_000, wine = false } = {}) {
  return new Promise((resolve, reject) => {
    const [cmd, argv] = wine ? ['wine', [file, ...args]] : [file, args];
    const child = spawn(cmd, argv, { cwd: path.dirname(file), env: cleanEnv(), stdio: 'ignore', windowsHide: true });
    const t = setTimeout(() => {
      child.kill();
      reject(new Error('Программа не ответила вовремя'));
    }, timeoutMs);
    child.once('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
    child.once('exit', (code) => {
      clearTimeout(t);
      resolve(code ?? -1);
    });
  });
}

/**
 * Запустить игру отдельным процессом и отпустить: SHADER можно закрыть, игра останется.
 * Вход в игру (одноразовый секрет) передаётся в окружении, а не в командной строке: её видят другие программы.
 */
function defaultLaunch(file, { wine = false, env = {} } = {}) {
  const [cmd, argv] = wine ? ['wine', [file]] : [file, []];
  const child = spawn(cmd, argv, { cwd: path.dirname(file), env: { ...cleanEnv(), ...env }, detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  return child.pid;
}

/** Запущена ли игра: в Windows работающий EXE нельзя открыть на запись. */
function defaultIsRunning(exe) {
  if (process.platform !== 'win32') return false;
  try {
    fs.closeSync(fs.openSync(exe, 'r+'));
    return false;
  } catch (e) {
    return ['EBUSY', 'EPERM', 'EACCES'].includes(e.code);
  }
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {{
 *   appData: string, localAppData: string, temp: string,
 *   site: string | (() => string),
 *   siteFetch: (url: string, init?: object) => Promise<Response>,
 *   fetch: (url: string, init?: object) => Promise<Response>,
 *   run?: typeof defaultRun, launch?: typeof defaultLaunch, isRunning?: typeof defaultIsRunning,
 *   wine?: boolean, onChange?: (state: object[]) => void, catalog?: readonly object[],
 * }} o
 */
function createStore(o) {
  const catalog = o.catalog ?? CATALOG;
  // Адрес сайта можно сменить в настройках лаунчера — читаем его при каждом запросе.
  const siteUrl = () => String((typeof o.site === 'function' ? o.site() : o.site) ?? '').replace(/\/+$/, '');
  // Запросы к сайту — с аккаунтом SHADER (куки лаунчера); части установщика — по временным ссылкам, без куки.
  const siteFetch = o.siteFetch ?? o.fetch;
  const run = o.run ?? defaultRun;
  const launch = o.launch ?? defaultLaunch;
  const isRunning = o.isRunning ?? defaultIsRunning;
  const onChange = o.onChange ?? (() => {});
  const wine = !!o.wine;
  const tempDir = path.join(o.temp, 'shader-store');

  /** Состояние для окна: фаза операции, прогресс, установленная и последняя версии, итог проверки файлов. */
  const st = new Map(catalog.map((g) => [g.id, { phase: 'idle', percent: 0, error: '', installed: null, latest: null, offline: false, check: null, launchedAt: 0 }]));
  const aborts = new Map();
  /** Что сайт открыл этому аккаунту: id → { name, tagline, about, stage }. Нет записи — игра «Скоро». */
  const open = new Map();
  let account = { signedIn: false, nick: '' };
  const view = (g) => {
    const a = open.get(g.id);
    // Значок «Закрытый тест» — только если сайт так и говорит (stage: 'test'); открытой игре значок не нужен.
    return a ? { ...g, soon: false, name: a.name, tagline: a.tagline, about: a.about, badge: a.stage === 'open' ? '' : 'Закрытый тест' } : { ...g, badge: '' };
  };

  const publicState = () =>
    catalog.map(view).map((g) => {
      const s = st.get(g.id);
      const latest = s.latest && { version: s.latest.version, size: s.latest.installer.size, notes: s.latest.notes, releasedAt: s.latest.releasedAt };
      return {
        id: g.id,
        soon: !!g.soon,
        name: g.name,
        tagline: g.tagline,
        about: g.about,
        badge: g.badge,
        phase: s.phase,
        percent: s.percent,
        error: s.error,
        offline: s.offline,
        installed: s.installed && { version: s.installed.version, dir: s.installed.dir },
        latest,
        hasUpdate: !!(s.installed?.version && latest && cmpVersion(latest.version, s.installed.version) > 0),
        check: s.check,
        launchedAt: s.launchedAt,
      };
    });
  let lastSent = '';
  const emit = () => {
    const snap = publicState();
    const key = JSON.stringify(snap);
    if (key === lastSent) return;
    lastSent = key;
    onChange(snap);
  };
  const patch = (id, p) => {
    Object.assign(st.get(id), p);
    emit();
  };

  const gameOf = (id) => {
    const g = catalog.find((x) => x.id === id);
    if (!g) throw new Error('Такой игры нет в каталоге');
    const v = view(g);
    if (v.soon) throw new Error('Игра ещё не вышла');
    return v;
  };

  /** Запрос к сайту SHADER от имени аккаунта лаунчера. Ошибка несёт status (0 — нет связи). */
  async function siteJson(pathname, init = {}) {
    const site = siteUrl();
    if (!/^https?:\/\//.test(site)) throw Object.assign(new Error('Сайт SHADER не задан'), { status: 0 });
    let res;
    try {
      res = await siteFetch(site + pathname, { cache: 'no-store', credentials: 'include', redirect: 'error', ...init, headers: { accept: 'application/json', ...(init.headers ?? {}) } });
    } catch (e) {
      if (init.signal?.aborted) throw e;
      throw Object.assign(new Error('Нет связи с SHADER'), { status: 0 });
    }
    const text = await res.text();
    if (text.length > MAX_MANIFEST + 200_000) throw Object.assign(new Error('Слишком большой ответ сайта'), { status: res.status });
    let j = null;
    try {
      j = JSON.parse(text);
    } catch {
      /* не JSON */
    }
    if (!res.ok || !j || j.ok !== true) {
      const msg =
        res.status === 401 ? 'Войдите в SHADER, чтобы скачать игру'
        : res.status === 403 ? (typeof j?.error === 'string' ? j.error.slice(0, 200) : 'Нет доступа к игре')
        : res.status === 404 ? (typeof j?.error === 'string' ? j.error.slice(0, 200) : 'Выпуск игры ещё не опубликован')
        : res.status === 429 ? 'Слишком много запросов — подождите немного'
        : `Сайт SHADER ответил ${res.status}`;
      throw Object.assign(new Error(msg), { status: res.status || 500 });
    }
    return j;
  }

  /** Обновить каталог: какие игры открыты этому аккаунту. Без связи — остаётся как было. */
  async function sync() {
    const j = await siteJson('/api/games');
    account = { signedIn: j.signedIn === true, nick: typeof j.nick === 'string' ? j.nick.slice(0, 32) : '' };
    const games = Array.isArray(j.games) ? j.games : [];
    for (const g of catalog) {
      const a = games.find((x) => x && x.id === g.id);
      const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
      // access 'test' — «этому аккаунту можно ставить и играть» (слово осталось с закрытого теста).
      if (a && a.access === 'test' && str(a.name, 60)) open.set(g.id, { name: str(a.name, 60), tagline: str(a.tagline, 120), about: str(a.about, 600), stage: a.stage === 'open' ? 'open' : 'test' });
      else open.delete(g.id);
    }
    emit();
    return account;
  }

  /** Выпуск с сайта: манифест и части. v — конкретная версия (со списком файлов для проверки). */
  async function fetchRelease(g, v, { files = false, signal } = {}) {
    const q = [v ? `v=${encodeURIComponent(v)}` : '', files ? 'files=1' : ''].filter(Boolean).join('&');
    const j = await siteJson(`/api/games/${g.id}/release${q ? `?${q}` : ''}`, { signal });
    const m = checkManifest(j.manifest, g, { needFiles: files });
    if (v && m.version !== v) throw new Error('Сайт прислал другую версию');
    return { ...m, parts: checkParts(j.parts, m.installer.size) };
  }
  const fetchLatest = (g) => fetchRelease(g);
  const fetchVersion = (g, v) => fetchRelease(g, v, { files: true });

  // ── Где стоит игра ──
  const defaultExe = (g) => path.join(o.localAppData, 'Programs', g.installDirName, g.exe);
  function detect(g) {
    const info = readJson(path.join(o.appData, g.dataDirName, 'install.json'));
    if (info && info.id === g.id && typeof info.exe === 'string' && sameName(path.win32.basename(info.exe), g.exe) && fs.existsSync(info.exe)) {
      return { exe: info.exe, dir: path.dirname(info.exe), version: typeof info.version === 'string' && SEMVER.test(info.version) ? info.version : null };
    }
    const exe = defaultExe(g);
    return fs.existsSync(exe) ? { exe, dir: path.dirname(exe), version: null } : null;
  }
  /** Игра сама пишет install.json при запуске; --install-info — только записать и выйти. */
  async function probe(g) {
    const found = detect(g);
    if (!found) return null;
    try {
      await run(found.exe, ['--install-info'], { timeoutMs: 90_000, wine });
    } catch {
      /* старая версия без --install-info: версию узнаем при следующем запуске игры */
    }
    return detect(g) ?? found;
  }

  async function refresh(id) {
    const g = gameOf(id);
    const s = st.get(id);
    let installed = detect(g);
    if (installed && !installed.version && s.phase === 'idle') installed = await probe(g);
    patch(id, { installed });
    try {
      const latest = await fetchLatest(g);
      patch(id, { latest, offline: false, error: s.phase === 'idle' ? '' : s.error });
    } catch (e) {
      patch(id, { offline: true, error: s.phase === 'idle' ? String(e.message || e) : s.error });
    }
    return publicState().find((x) => x.id === id);
  }

  /** Одна операция с игрой за раз. */
  async function exclusive(id, phase, fn) {
    const s = st.get(id);
    if (s.phase !== 'idle' && s.phase !== 'error') throw new Error('Подождите, пока закончится текущее действие');
    patch(id, { phase, percent: 0, error: '' });
    try {
      const r = await fn();
      patch(id, { phase: 'idle', percent: 0 });
      return r;
    } catch (e) {
      const msg = e.name === 'AbortError' || aborts.get(id)?.signal.aborted ? 'Отменено' : String(e.message || e);
      patch(id, { phase: msg === 'Отменено' ? 'idle' : 'error', percent: 0, error: msg === 'Отменено' ? '' : msg });
      throw new Error(msg);
    } finally {
      aborts.delete(id);
    }
  }

  /** Одна часть установщика — в файл с её места, с проверкой размера и SHA-256 части. */
  async function fetchPart(url, p, at, fd, signal, onBytes) {
    let res;
    try {
      res = await o.fetch(url, { signal, cache: 'no-store', redirect: 'follow' });
    } catch (e) {
      if (signal.aborted) throw e;
      throw Object.assign(new Error('Обрыв связи при скачивании'), { retry: true });
    }
    if (!res.ok || !res.body) throw Object.assign(new Error(`Не удалось скачать установщик (${res.status})`), { retry: true });
    const hash = crypto.createHash('sha256');
    let got = 0;
    const reader = res.body.getReader();
    for (;;) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (e) {
        if (signal.aborted) throw e;
        throw Object.assign(new Error('Обрыв связи при скачивании'), { retry: true });
      }
      if (chunk.done) break;
      const value = chunk.value;
      if (got + value.length > p.size) throw new Error('Файл больше, чем указано в манифесте');
      hash.update(value);
      await new Promise((ok, bad) => fs.write(fd, value, 0, value.length, at + got, (e) => (e ? bad(e) : ok())));
      got += value.length;
      onBytes(got);
    }
    if (got !== p.size) throw Object.assign(new Error('Установщик скачался не полностью'), { retry: true });
    if (hash.digest('hex') !== p.sha256) throw new Error('Установщик повреждён: контрольная сумма не совпала');
  }

  async function download(g, m) {
    fs.mkdirSync(tempDir, { recursive: true });
    const target = path.join(tempDir, `${g.id}-${m.version}-${m.installer.file}`);
    // Уже скачан и цел (например, установку прервали) — не качаем заново.
    if (fs.existsSync(target) && fs.statSync(target).size === m.installer.size && (await sha256File(target)) === m.installer.sha256) return target;
    const part = `${target}.part`;
    const ctl = new AbortController();
    aborts.set(g.id, ctl);
    const total = m.installer.size;
    let shown = -1;
    let urls = m.parts.map((p) => p.url);
    const fd = fs.openSync(part, 'w');
    try {
      let at = 0;
      for (let i = 0; i < m.parts.length; i++) {
        const p = m.parts[i];
        for (let attempt = 1; ; attempt++) {
          try {
            await fetchPart(urls[i], p, at, fd, ctl.signal, (got) => {
              const pct = Math.floor(((at + got) / total) * 100);
              if (pct !== shown) patch(g.id, { percent: (shown = pct) });
            });
            break;
          } catch (e) {
            if (ctl.signal.aborted || !e.retry || attempt >= 3) throw e;
            await sleep(1500 * attempt);
            // Ссылки временные (на час): на повторе берём свежие.
            urls = (await fetchRelease(g, m.version, { signal: ctl.signal }).catch(() => null))?.parts.map((x) => x.url) ?? urls;
          }
        }
        at += p.size;
      }
      fs.closeSync(fd);
    } catch (e) {
      try {
        fs.closeSync(fd);
      } catch {
        /* уже закрыт */
      }
      fs.rmSync(part, { force: true });
      throw e;
    }
    if (fs.statSync(part).size !== total) {
      fs.rmSync(part, { force: true });
      throw new Error('Установщик скачался не полностью');
    }
    if ((await sha256File(part)) !== m.installer.sha256) {
      fs.rmSync(part, { force: true });
      throw new Error('Установщик повреждён: контрольная сумма не совпала');
    }
    fs.renameSync(part, target);
    return target;
  }

  /** Скачать и поставить последнюю версию (и для первой установки, и для обновления, и для починки). */
  async function install(id) {
    const g = gameOf(id);
    return exclusive(id, 'downloading', async () => {
      const m = await fetchLatest(g);
      patch(id, { latest: m, offline: false });
      const before = detect(g);
      if (before && isRunning(before.exe)) throw new Error(`Закройте ${g.name} и попробуйте снова`);
      const file = await download(g, m);
      patch(id, { phase: 'installing', percent: 0 });
      const code = await run(file, ['/S'], { timeoutMs: 15 * 60_000, wine });
      if (code !== 0) throw new Error(`Установщик завершился с ошибкой (код ${code})`);
      const after = await probe(g);
      if (!after) throw new Error('Игра не найдена после установки');
      if (after.version && after.version !== m.version) throw new Error(`После установки версия ${after.version}, а ожидалась ${m.version}`);
      fs.rmSync(file, { force: true });
      patch(id, { installed: after, check: null });
      return { version: after.version ?? m.version, dir: after.dir };
    });
  }

  /** Сверить установленные файлы с манифестом своей версии. */
  async function verify(id) {
    const g = gameOf(id);
    return exclusive(id, 'verifying', async () => {
      const inst = (await probe(g)) ?? null;
      if (!inst) throw new Error('Игра не установлена');
      if (!inst.version) throw new Error('Не удалось узнать версию игры — запустите её один раз');
      const m = await fetchVersion(g, inst.version);
      const total = m.files.reduce((n, f) => n + f.size, 0) || 1;
      let done = 0;
      let shown = -1;
      const bad = [];
      const missing = [];
      for (const f of m.files) {
        const full = safeJoin(inst.dir, f.path);
        if (!full) throw new Error('В манифесте недопустимый путь файла');
        if (!fs.existsSync(full)) {
          missing.push(f.path);
          done += f.size;
          continue;
        }
        const size = fs.statSync(full).size;
        const sum = size === f.size ? await sha256File(full, (n) => {
          done += n;
          const pct = Math.floor((done / total) * 100);
          if (pct !== shown) patch(id, { percent: (shown = pct) });
        }) : '';
        if (size !== f.size) done += f.size;
        if (sum !== f.sha256) bad.push(f.path);
      }
      const check = { ok: !bad.length && !missing.length, checked: m.files.length, bad: bad.slice(0, 50), missing: missing.slice(0, 50), version: inst.version, at: Date.now() };
      patch(id, { installed: inst, check });
      return check;
    });
  }

  /** Удалить игру её собственным деинсталлятором. Сохранения в %APPDATA% остаются. */
  async function uninstall(id) {
    const g = gameOf(id);
    return exclusive(id, 'uninstalling', async () => {
      const inst = detect(g);
      if (!inst) throw new Error('Игра не установлена');
      if (isRunning(inst.exe)) throw new Error(`Закройте ${g.name} и попробуйте снова`);
      const un = path.join(inst.dir, g.uninstaller);
      if (!fs.existsSync(un)) throw new Error('Не найден деинсталлятор игры — удалите её через «Приложения» Windows');
      const code = await run(un, ['/S'], { timeoutMs: 5 * 60_000, wine });
      if (code !== 0) throw new Error(`Деинсталлятор завершился с ошибкой (код ${code})`);
      // Деинсталлятор NSIS перезапускает себя из временной папки и сразу выходит — ждём, пока EXE исчезнет.
      for (let i = 0; i < 240 && fs.existsSync(inst.exe); i++) await sleep(500);
      if (fs.existsSync(inst.exe)) throw new Error('Игра не удалилась до конца');
      patch(id, { installed: null, check: null });
      return { ok: true };
    });
  }

  /**
   * Запустить игру и отпустить. Аккаунт игры — тот же, что в SHADER: сайт выдаёт одноразовый секрет входа,
   * игра при запуске меняет его на свой ключ. Без связи игра входит сохранённым ключом.
   */
  async function play(id) {
    const g = gameOf(id);
    const inst = detect(g);
    if (!inst) throw new Error('Игра не установлена');
    let secret = '';
    try {
      const j = await siteJson(`/api/games/${g.id}/launch`, { method: 'POST' });
      if (typeof j.secret === 'string' && SECRET_RE.test(j.secret)) secret = j.secret;
    } catch (e) {
      if (e.status === 401 || e.status === 403) throw e; // вышли из SHADER или доступ закрыли
    }
    launch(inst.exe, { wine, env: secret ? { SHADER_LINK: secret } : {} });
    patch(id, { launchedAt: Date.now(), installed: inst });
    return { ok: true, linked: !!secret };
  }

  function cancel(id) {
    aborts.get(id)?.abort();
  }

  return {
    state: publicState,
    sync,
    account: () => account,
    isOpen: (id) => open.has(id),
    refresh,
    install,
    verify,
    uninstall,
    play,
    cancel,
    detect: (id) => detect(gameOf(id)),
    catalog,
  };
}

module.exports = { CATALOG, createStore, checkManifest, checkParts, safeJoin, cmpVersion };
