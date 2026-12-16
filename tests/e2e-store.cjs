'use strict';
// Окно лаунчера: кнопка «Игры», карточка «Скоро», полный цикл на тестовой игре (скачать → проверить → играть →
// обновить → удалить) и ссылка shader://games с сайта. Запуск: DISPLAY=:99 node tests/e2e-store.cjs
const { _electron: electron } = require('playwright');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { G, releaseServer } = require('./fake-release.cjs');

const ROOT = path.join(__dirname, '..');
const BIN = require(path.join(ROOT, 'node_modules', 'electron'));
const SHOTS = process.env.SHOTS || path.join(os.tmpdir(), 'shader-shots');
fs.mkdirSync(SHOTS, { recursive: true });
let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? '  ✓' : '✗ FAIL:'} ${m}`);
  if (!c) fails++;
};

/** Сайт для проверки: страница /shader со ссылкой на магазин игр. */
function fakeSite() {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>SHADER</title><body style="background:#111;color:#eee"><h1>SHADER</h1><a id="g" href="shader://games/phantom-cards">Игры</a></body>');
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ url: `http://localhost:${srv.address().port}`, close: () => srv.close() })));
}

async function launch(env) {
  const app = await electron.launch({
    executablePath: BIN,
    args: ['--no-sandbox', ROOT],
    cwd: ROOT,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ELECTRON_RUN_AS_NODE'))), ...env },
  });
  // Окно лаунчера — локальный ui/index.html; страницы сайта — отдельные виды.
  let page = null;
  for (let i = 0; i < 100 && !page; i++) {
    page = app.windows().find((w) => w.url().endsWith('/ui/index.html')) ?? null;
    if (!page) await new Promise((r) => setTimeout(r, 100));
  }
  if (!page) throw new Error('нет окна лаунчера');
  await page.waitForLoadState('domcontentloaded');
  return { app, page };
}

(async () => {
  const site = await fakeSite();
  const releases = await releaseServer();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shader-e2e-'));
  const ctx = { appData: path.join(root, 'store', 'Roaming'), localAppData: path.join(root, 'store', 'Local') };
  const base = { ARRESTOV_SITE_URL: site.url, ARRESTOV_USER_DATA: path.join(root, 'ud'), SHADER_STORE_ROOT: path.join(root, 'store'), SHADER_STORE_URL: releases.url };
  try {
    // ── 1. Как у игроков сейчас: игра без названия — «Скоро» ──
    let { app, page } = await launch(base);
    await page.locator('#games').click();
    await page.locator('.game').waitFor();
    ok((await page.locator('.game__name').innerText()) === 'СКОРО' && (await page.locator('.game .btn').count()) === 0, 'карточка игры: «Скоро», без кнопок установки');
    ok(releases.hits.length === 0, 'лаунчер не ходит за релизами игры, которая ещё не вышла');
    await page.screenshot({ path: path.join(SHOTS, 'store-soon.png') });
    await page.locator('#games').click();
    await page.waitForFunction(() => document.body.dataset.mode !== 'store');
    ok(true, 'повторный клик по «Играм» возвращает в SHADER');
    await app.close();

    // ── 2. Полный цикл на тестовой игре ──
    releases.publish('1.0.0', ctx);
    ({ app, page } = await launch({ ...base, SHADER_STORE_RELEASED: '1' }));
    await page.locator('#games').click();
    const card = page.locator('.game');
    await card.getByRole('button', { name: /Скачать и установить/ }).waitFor();
    await card.getByRole('button', { name: /Скачать и установить/ }).click();
    await card.locator('.game__ok, .error').first().waitFor({ timeout: 30000 });
    ok(/установлена версия 1\.0\.0/.test(await card.innerText()), `установка: версия 1.0.0 (${(await card.innerText()).replace(/\s+/g, ' ').slice(0, 160)})`);
    const exeDir = path.join(ctx.localAppData, 'Programs', G.installDirName);
    ok(fs.existsSync(path.join(exeDir, G.exe)), 'игра лежит в своей папке, отдельно от SHADER');
    await card.getByRole('button', { name: 'Проверить файлы' }).click();
    await card.locator('.game__ok:has-text("Файлы"), .error').first().waitFor({ timeout: 30000 });
    ok(/Файлы в порядке/.test(await card.innerText()), `проверка файлов: всё в порядке (${(await card.innerText()).replace(/\s+/g, ' ').slice(0, 200)})`);
    await card.getByRole('button', { name: 'Играть' }).click();
    await card.locator('.game__ok', { hasText: /SHADER можно закрыть/ }).waitFor();
    for (let i = 0; i < 40 && !fs.existsSync(path.join(exeDir, 'launched.txt')); i++) await page.waitForTimeout(100);
    ok(fs.existsSync(path.join(exeDir, 'launched.txt')), 'игра запущена отдельным процессом');
    releases.publish('1.1.0', ctx);
    await page.evaluate(() => window.launcher.storeAct('phantom-cards', 'refresh'));
    await card.getByRole('button', { name: 'Обновить до 1.1.0' }).waitFor();
    ok((await page.locator('#games').getAttribute('data-dot')) === 'true', 'на кнопке «Игры» — отметка обновления');
    await page.screenshot({ path: path.join(SHOTS, 'store-update.png') });
    await card.getByRole('button', { name: 'Обновить до 1.1.0' }).click();
    await card.locator('.game__ok:has-text("1.1.0"), .error').first().waitFor({ timeout: 30000 });
    ok(/версия 1\.1\.0/.test(await card.innerText()) && (await card.getByRole('button', { name: /Обновить/ }).count()) === 0, 'обновление поставлено');
    fs.mkdirSync(path.join(ctx.appData, G.dataDirName, 'saves'), { recursive: true });
    fs.writeFileSync(path.join(ctx.appData, G.dataDirName, 'saves', 'slot-1.json'), '{}');
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 0 });
    });
    await card.getByRole('button', { name: 'Удалить' }).click();
    await card.getByRole('button', { name: /Скачать и установить/ }).waitFor({ timeout: 30000 });
    ok(!fs.existsSync(path.join(exeDir, G.exe)), 'игра удалена своим деинсталлятором');
    ok(fs.existsSync(path.join(ctx.appData, G.dataDirName, 'saves', 'slot-1.json')), 'сохранения игры остались');
    await page.screenshot({ path: path.join(SHOTS, 'store-released.png') });

    // ── 3. Ссылка с сайта открывает «Игры» ──
    await page.locator('#games').click();
    await page.waitForFunction(() => document.body.dataset.mode === 'site', null, { timeout: 15000 });
    await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0];
      const v = w.contentView.children.find((c) => c.webContents && c.webContents.getURL().includes('/shader'));
      return v.webContents.executeJavaScript("document.getElementById('g').click()");
    });
    await page.waitForFunction(() => document.body.dataset.mode === 'store', null, { timeout: 5000 });
    ok(true, 'ссылка shader://games на сайте открывает «Игры»');
    await app.close();
  } finally {
    site.close();
    releases.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log(fails ? `\n${fails} FAIL` : '\nALL OK');
  process.exit(fails ? 1 : 0);
})().catch((e) => {
  console.log('ERROR', e);
  process.exit(1);
});
