'use strict';
// Окно лаунчера: кнопка «Игры»; без доступа — карточка «Скоро»; после входа аккаунтом с доступом (закрытый тест)
// — полный цикл (скачать частями → проверить → играть со входом → обновить → удалить) и ссылка shader://games.
// Сайт SHADER подменён локальным (tests/fake-release.cjs). Запуск: DISPLAY=:99 node tests/e2e-store.cjs
const { _electron: electron } = require('playwright');
const fs = require('node:fs');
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
/** Выполнить код на странице сайта (вид с /shader). */
const inSite = (app, js) =>
  app.evaluate(({ BrowserWindow }, code) => {
    const w = BrowserWindow.getAllWindows()[0];
    const v = w.contentView.children.find((c) => c.webContents && /\/(shader|login-test)/.test(c.webContents.getURL()));
    return v ? v.webContents.executeJavaScript(code) : null;
  }, js);

(async () => {
  const site = await releaseServer();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shader-e2e-'));
  const ctx = { appData: path.join(root, 'store', 'Roaming'), localAppData: path.join(root, 'store', 'Local') };
  const base = { ARRESTOV_SITE_URL: site.url, ARRESTOV_USER_DATA: path.join(root, 'ud'), SHADER_STORE_ROOT: path.join(root, 'store') };
  try {
    site.publish('1.0.0', ctx);
    // ── 1. Не вошли в SHADER: игра — «Скоро» ──
    let { app, page } = await launch(base);
    await page.locator('#games').click();
    await page.locator('.game').waitFor();
    await page.waitForTimeout(800);
    ok((await page.locator('.game__name').innerText()) === 'СКОРО' && (await page.locator('.game .btn').count()) === 0, 'без входа: карточка «Скоро», без кнопок установки');
    ok(site.hits.some((h) => h.path === '/api/games') && !site.hits.some((h) => h.path.includes('/release') || h.path.startsWith('/parts/')), 'лаунчер спросил каталог, но не выпуск');
    await page.screenshot({ path: path.join(SHOTS, 'store-soon.png') });
    await page.locator('#games').click();
    await page.waitForFunction(() => document.body.dataset.mode !== 'store');
    ok(true, 'повторный клик по «Играм» возвращает в SHADER');

    // ── 2. Вошли аккаунтом с доступом (админ 5+): полный цикл ──
    await page.waitForFunction(() => document.body.dataset.mode === 'site', null, { timeout: 15000 });
    await inSite(app, "location.href = '/login-test'");
    await page.waitForTimeout(1500);
    await page.locator('#games').click();
    const card = page.locator('.game');
    await card.getByRole('button', { name: /Скачать и установить/ }).waitFor({ timeout: 15000 });
    ok((await card.locator('.game__name').innerText()) === 'PHANTOM CARDS' && /^закрытый тест$/i.test(await card.locator('.game__badge').innerText()), 'после входа: PHANTOM CARDS с отметкой «Закрытый тест»');
    await page.screenshot({ path: path.join(SHOTS, 'store-tester.png') });
    await card.getByRole('button', { name: /Скачать и установить/ }).click();
    await card.locator('.game__ok, .error').first().waitFor({ timeout: 30000 });
    ok(/установлена версия 1\.0\.0/.test(await card.innerText()), `установка: версия 1.0.0 (${(await card.innerText()).replace(/\s+/g, ' ').slice(0, 160)})`);
    const parts = site.hits.filter((h) => h.path.startsWith('/parts/1.0.0/'));
    ok(parts.length >= 2 && parts.every((h) => !h.cookie), `установщик скачан частями (${parts.length}) по временным ссылкам`);
    ok(site.hits.some((h) => h.path.startsWith(`/api/games/${G.id}/release`) && h.cookie), 'выпуск запрошен с куки аккаунта');
    const exeDir = path.join(ctx.localAppData, 'Programs', G.installDirName);
    ok(fs.existsSync(path.join(exeDir, G.exe)), 'игра лежит в своей папке, отдельно от SHADER');
    await card.getByRole('button', { name: 'Проверить файлы' }).click();
    await card.locator('.game__ok:has-text("Файлы"), .error').first().waitFor({ timeout: 30000 });
    ok(/Файлы в порядке/.test(await card.innerText()), `проверка файлов: всё в порядке (${(await card.innerText()).replace(/\s+/g, ' ').slice(0, 200)})`);
    await card.getByRole('button', { name: 'Играть' }).click();
    await card.locator('.game__ok', { hasText: /аккаунтом SHADER/ }).waitFor();
    for (let i = 0; i < 40 && !fs.existsSync(path.join(exeDir, 'launched.txt')); i++) await page.waitForTimeout(100);
    const launched = fs.existsSync(path.join(exeDir, 'launched.txt')) ? fs.readFileSync(path.join(exeDir, 'launched.txt'), 'utf8') : '';
    ok(!!launched, 'игра запущена отдельным процессом');
    ok(site.secrets.length === 1 && launched.split('|')[2] === site.secrets[0], 'игра получила одноразовый вход тем же аккаунтом (в окружении)');
    ok(!launched.split('|')[0].includes(site.secrets[0]), 'секрета нет в командной строке');
    site.publish('1.1.0', ctx);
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
    await inSite(app, "document.getElementById('g').click()");
    await page.waitForFunction(() => document.body.dataset.mode === 'store', null, { timeout: 5000 });
    ok(true, 'ссылка shader://games на сайте открывает «Игры»');

    // ── 4. Доступ закрыли — снова «Скоро» ──
    site.account = { nick: 'SHADOWS', tester: false };
    await page.locator('#games').click();
    await page.waitForFunction(() => document.body.dataset.mode === 'site', null, { timeout: 15000 });
    await page.locator('#games').click();
    await page.locator('.game[data-soon="true"]').waitFor({ timeout: 10000 });
    ok(true, 'без доступа игра снова «Скоро»');
    await app.close();
  } finally {
    site.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log(fails ? `\n${fails} FAIL` : '\nALL OK');
  process.exit(fails ? 1 : 0);
})().catch((e) => {
  console.log('ERROR', e);
  process.exit(1);
});
