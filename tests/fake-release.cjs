'use strict';
// Поддельный сайт SHADER (магазин игр) и «установщик» для проверки магазина без Windows и без сети.
const crypto = require('node:crypto');
const http = require('node:http');
const { CATALOG } = require('../src/store.cjs');

// Игра из каталога лаунчера (для всех «Скоро»; аккаунтам с доступом её открывает сайт).
const G = CATALOG[0];
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** Скрипт-«установщик»: /S кладёт игру в Programs, игра по --install-info пишет install.json, деинсталлятор удаляет папку. */
function fakeInstaller(version, { localAppData, appData, broken = false }) {
  const path = require('node:path');
  const dir = path.join(localAppData, 'Programs', G.installDirName);
  const exe = path.join(dir, G.exe);
  const game = `
const fs = require('fs'), path = require('path');
if (process.argv.includes('--install-info')) {
  const d = path.join(${JSON.stringify(appData)}, ${JSON.stringify(G.dataDirName)});
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'install.json'), JSON.stringify({ id: 'phantom-cards', version: ${JSON.stringify(version)}, exe: ${JSON.stringify(exe)} }));
} else {
  fs.writeFileSync(path.join(${JSON.stringify(dir)}, 'launched.txt'), process.argv.slice(2).join(' ') + '|' + (process.env.ELECTRON_RUN_AS_NODE || '') + '|' + (process.env.SHADER_LINK || ''));
}`;
  const uninst = `
const fs = require('fs');
if (process.argv.includes('/S')) setTimeout(() => fs.rmSync(${JSON.stringify(dir)}, { recursive: true, force: true }), 300);`;
  const files = { [G.exe]: game, 'resources/app.asar': `asar ${version}`, [G.uninstaller]: uninst };
  return {
    files,
    script: `
const fs = require('fs'), path = require('path');
if (!process.argv.includes('/S')) process.exit(3);
${broken ? 'process.exit(2);' : ''}
const files = ${JSON.stringify(files)};
for (const [rel, body] of Object.entries(files)) {
  const p = path.join(${JSON.stringify(dir)}, ...rel.split('/'));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
}`,
  };
}

function manifestFor(version, installer, files) {
  return {
    format: 'shader-manifest', manifestVersion: 1, id: G.id, name: G.name, version, releasedAt: '2026-12-16T00:00:00Z',
    installer: { file: 'PhantomCards-Setup.exe', size: installer.length, sha256: sha(installer), silentArgs: ['/S'] },
    exe: G.exe, uninstaller: G.uninstaller, notes: `Версия ${version}`,
    files: Object.entries(files).filter(([rel]) => rel !== G.uninstaller).map(([rel, body]) => ({ path: rel, size: Buffer.byteLength(body), sha256: sha(Buffer.from(body)) })),
  };
}

/**
 * Поддельный сайт SHADER: каталог игр по аккаунту, выпуск (манифест + части установщика по временным ссылкам)
 * и одноразовый вход в игру. Аккаунт — по куки sid=test (лаунчер шлёт куки своей сессии).
 */
async function releaseServer({ partSize = 700 } = {}) {
  const rel = new Map();
  let latest = null;
  let tamper = false;
  let account = { nick: 'SHADOWS', tester: true };
  const hits = [];
  const secrets = [];
  const json = (res, code, body) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const signed = /(?:^|;\s*)sid=test(?:;|$)/.test(req.headers.cookie || '');
    hits.push({ method: req.method, path: u.pathname + u.search, cookie: signed });
    const who = signed ? account : null;
    const parts = (r, v) => {
      const out = [];
      for (let at = 0, i = 0; at < r.installer.length; at += partSize, i++) {
        const b = r.installer.subarray(at, at + partSize);
        out.push({ size: b.length, sha256: sha(b), url: `${base}/parts/${v}/${i}?sig=ok` });
      }
      return out;
    };
    if (u.pathname === '/api/games' && req.method === 'GET') {
      const open = who?.tester;
      return json(res, 200, {
        ok: true, signedIn: !!who, nick: who?.nick ?? null,
        games: [open ? { id: G.id, access: 'test', name: 'PHANTOM CARDS', tagline: 'Закрытый тест', about: 'Игра SHADER', version: latest } : { id: G.id, access: 'none', name: 'СКОРО', tagline: 'Новая игра SHADER', about: '' }],
      });
    }
    if (u.pathname === `/api/games/${G.id}/release` && req.method === 'GET') {
      if (!who) return json(res, 401, { ok: false, error: 'Войдите в SHADER' });
      if (!who.tester) return json(res, 403, { ok: false, error: 'Игра в закрытом тесте: доступ у администрации SHADER' });
      const v = u.searchParams.get('v') ?? latest;
      const r = v && rel.get(v);
      if (!r) return json(res, 404, { ok: false, error: 'Выпуск игры ещё не опубликован' });
      const { files, ...head } = r.manifest;
      return json(res, 200, { ok: true, manifest: u.searchParams.get('files') === '1' ? { ...head, files } : head, parts: parts(r, v) });
    }
    if (u.pathname === `/api/games/${G.id}/launch` && req.method === 'POST') {
      if (!who) return json(res, 401, { ok: false, error: 'Войдите в SHADER' });
      if (!who.tester) return json(res, 403, { ok: false, error: 'Игра в закрытом тесте' });
      const secret = crypto.randomBytes(32).toString('base64url');
      secrets.push(secret);
      return json(res, 200, { ok: true, secret, expiresIn: 180, nick: who.nick });
    }
    const m = /^\/parts\/([\d.]+)\/(\d+)$/.exec(u.pathname);
    const r = m && rel.get(m[1]);
    if (r && u.searchParams.get('sig') === 'ok') {
      const i = Number(m[2]);
      let b = r.installer.subarray(i * partSize, (i + 1) * partSize);
      if (!b.length) return res.writeHead(404).end();
      if (tamper && (i + 1) * partSize >= r.installer.length) b = Buffer.concat([b.subarray(0, -1), Buffer.from('X')]);
      return res.end(b);
    }
    // Страницы сайта для окна лаунчера: /login-test входит в аккаунт (куки как у настоящего сайта).
    if (req.method === 'GET' && u.pathname === '/login-test') {
      return res.writeHead(302, { location: '/shader', 'set-cookie': 'sid=test; Path=/; HttpOnly; SameSite=Lax' }).end();
    }
    if (req.method === 'GET' && !u.pathname.startsWith('/api/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><title>SHADER</title><body style="background:#111;color:#eee"><h1>SHADER</h1><a id="g" href="shader://games/phantom-cards">Игры</a></body>');
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return {
    url: base,
    publish(version, ctx) {
      const f = fakeInstaller(version, ctx);
      const installer = Buffer.from(f.script);
      rel.set(version, { installer, manifest: manifestFor(version, installer, f.files) });
      latest = version;
    },
    set tamper(v) { tamper = v; },
    set account(v) { account = v; },
    hits,
    secrets,
    close: () => srv.close(),
  };
}


module.exports = { G, sha, fakeInstaller, manifestFor, releaseServer };
