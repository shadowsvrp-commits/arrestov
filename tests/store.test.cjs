'use strict';
// Магазин игр: манифест, скачивание с проверкой SHA-256, установка, проверка файлов, запуск, обновление, удаление.
// Вместо GitHub — локальный сервер релизов, вместо установщика NSIS — скрипт с тем же поведением.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { CATALOG, createStore, checkManifest, safeJoin, cmpVersion } = require('../src/store.cjs');
const { G, releaseServer } = require('./fake-release.cjs');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'shader-store-'));
}

function setup(server, extra = {}) {
  const root = tmp();
  const ctx = { appData: path.join(root, 'Roaming'), localAppData: path.join(root, 'Local'), temp: path.join(root, 'Temp') };
  const launched = [];
  const runs = [];
  const store = createStore({
    catalog: [G],
    ...ctx,
    fetch: (url, init) => fetch(url, init),
    base: () => `${server.url}/phantom-cards`,
    // «EXE» здесь — скрипты Node: запускаем их через node.
    run: (file, args) => new Promise((resolve, reject) => {
      runs.push([path.basename(file), ...args]);
      const c = spawn(process.execPath, [file, ...args], { stdio: 'ignore', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
      c.once('error', reject);
      c.once('exit', (code) => resolve(code));
    }),
    launch: (file) => launched.push(file),
    ...extra,
  });
  return { root, ctx, store, launched, runs };
}

test('игра без названия — «Скоро»: никаких действий и запросов', async () => {
  let calls = 0;
  const store = createStore({ appData: '/x', localAppData: '/x', temp: os.tmpdir(), fetch: async () => (calls++, new Response('{}')) });
  const [g] = store.state();
  assert.equal(g.soon, true);
  assert.equal(g.name, 'СКОРО');
  for (const act of ['refresh', 'install', 'verify', 'uninstall', 'play']) await assert.rejects(store[act](g.id), /не вышла/);
  assert.equal(calls, 0);
});

test('версии и пути', () => {
  assert.ok(cmpVersion('1.10.0', '1.9.9') > 0);
  assert.equal(cmpVersion('2.0.0', '2.0.0'), 0);
  const d = path.resolve('/games/pc');
  assert.equal(safeJoin(d, 'resources/app.asar'), path.join(d, 'resources', 'app.asar'));
  for (const bad of ['../x', 'a/../../x', '/etc/passwd', 'C:/Windows/x', 'a\\..\\b', '', 'a//b', './a']) assert.equal(safeJoin(d, bad), null, bad);
});

test('манифест: только своя игра и правильные данные', () => {
  const ok = { format: 'shader-manifest', manifestVersion: 1, id: G.id, version: '1.2.3', installer: { file: 'PhantomCards-Setup.exe', size: 10, sha256: 'a'.repeat(64) }, exe: G.exe };
  assert.equal(checkManifest(ok, G).version, '1.2.3');
  const bad = [
    { ...ok, id: 'other' },
    { ...ok, version: '1.2' },
    { ...ok, exe: 'evil.exe' },
    { ...ok, uninstaller: 'x.exe' },
    { ...ok, installer: { ...ok.installer, file: '../../evil.exe' } },
    { ...ok, installer: { ...ok.installer, file: 'setup.bat' } },
    { ...ok, installer: { ...ok.installer, sha256: 'zz' } },
    { ...ok, installer: { ...ok.installer, size: -1 } },
    { ...ok, files: [{ path: 'a', size: 1, sha256: 'x' }] },
    { ...ok, format: 'other' },
    null,
  ];
  for (const m of bad) assert.throws(() => checkManifest(m, G));
});

test('установка, запуск, проверка файлов, обновление, удаление', async () => {
  const server = await releaseServer();
  const { ctx, store, launched, runs } = setup(server);
  try {
    server.publish('1.0.0', ctx);
    let s = await store.refresh(G.id);
    assert.equal(s.installed, null);
    assert.equal(s.latest.version, '1.0.0');
    assert.equal(s.hasUpdate, false);

    const r = await store.install(G.id);
    assert.equal(r.version, '1.0.0');
    s = store.state()[0];
    assert.equal(s.installed.version, '1.0.0');
    assert.equal(s.phase, 'idle');
    assert.deepEqual(runs.slice(0, 2), [['phantom-cards-1.0.0-PhantomCards-Setup.exe', '/S'], [G.exe, '--install-info']]);
    assert.deepEqual(fs.readdirSync(path.join(ctx.temp, 'shader-store')), [], 'установщик удалён после установки');

    await store.play(G.id);
    assert.equal(launched[0], path.join(ctx.localAppData, 'Programs', G.installDirName, G.exe));

    let check = await store.verify(G.id);
    assert.deepEqual(check, { ...check, ok: true, checked: 2, bad: [], missing: [] });
    fs.writeFileSync(path.join(ctx.localAppData, 'Programs', G.installDirName, 'resources', 'app.asar'), 'подменено');
    check = await store.verify(G.id);
    assert.equal(check.ok, false);
    assert.deepEqual(check.bad, ['resources/app.asar']);

    server.publish('1.1.0', ctx);
    s = await store.refresh(G.id);
    assert.equal(s.hasUpdate, true);
    await store.install(G.id);
    s = store.state()[0];
    assert.equal(s.installed.version, '1.1.0');
    assert.equal(s.hasUpdate, false);
    assert.equal((await store.verify(G.id)).ok, true, 'обновление заодно починило файлы');

    // Сохранения игры (папка данных) удаление не трогает.
    const saves = path.join(ctx.appData, G.dataDirName, 'saves');
    fs.mkdirSync(saves, { recursive: true });
    fs.writeFileSync(path.join(saves, 'slot-1.json'), '{}');
    await store.uninstall(G.id);
    assert.equal(store.state()[0].installed, null);
    assert.ok(!fs.existsSync(path.join(ctx.localAppData, 'Programs', G.installDirName)));
    assert.ok(fs.existsSync(path.join(saves, 'slot-1.json')), 'сохранения остались');
    assert.equal(store.detect(G.id), null);
  } finally {
    server.close();
  }
});

test('подменённый установщик не запускается', async () => {
  const server = await releaseServer();
  const { ctx, store, runs } = setup(server);
  try {
    server.publish('1.0.0', ctx);
    server.tamper = true;
    await assert.rejects(store.install(G.id), /контрольная сумма/);
    assert.equal(runs.length, 0);
    assert.equal(store.state()[0].phase, 'error');
    assert.deepEqual(fs.readdirSync(path.join(ctx.temp, 'shader-store')), []);
    server.tamper = false;
    await store.install(G.id);
    assert.equal(store.state()[0].installed.version, '1.0.0');
  } finally {
    server.close();
  }
});

test('ошибки: нет релиза, сбой установщика, игра запущена, двойной клик', async () => {
  const server = await releaseServer();
  const { ctx, store } = setup(server);
  try {
    const s = await store.refresh(G.id);
    assert.equal(s.offline, true);
    assert.match(s.error, /не опубликован/);
    await assert.rejects(store.install(G.id), /не опубликован/);

    server.publish('1.0.1', { ...ctx, broken: true });
    await assert.rejects(store.install(G.id), /код 2/);

    server.publish('1.0.2', ctx);
    const a = store.install(G.id);
    await assert.rejects(store.install(G.id), /Подождите/);
    await a;

    // Игра запущена: ни обновить, ни удалить.
    const busy = createStore({ catalog: [G], ...ctx, fetch: (u, i) => fetch(u, i), base: () => `${server.url}/phantom-cards`, isRunning: () => true, run: async () => 0 });
    await assert.rejects(busy.uninstall(G.id), /Закройте/);
    await assert.rejects(busy.install(G.id), /Закройте/);
  } finally {
    server.close();
  }
});

test('отмена скачивания', async () => {
  const server = await releaseServer();
  const { ctx, store } = setup(server, {
    fetch: (url, init) => {
      if (!url.endsWith('.exe')) return fetch(url, init);
      // Медленный поток: успеваем отменить.
      const body = new ReadableStream({
        async pull(c) {
          await new Promise((r) => setTimeout(r, 50));
          if (init.signal.aborted) return c.error(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          c.enqueue(new Uint8Array(1));
        },
      });
      return Promise.resolve(new Response(body, { status: 200 }));
    },
  });
  try {
    server.publish('1.0.0', ctx);
    const p = store.install(G.id);
    await new Promise((r) => setTimeout(r, 200));
    store.cancel(G.id);
    await assert.rejects(p, /Отменено/);
    assert.equal(store.state()[0].phase, 'idle');
    assert.equal(store.state()[0].error, '');
  } finally {
    server.close();
  }
});
