'use strict';
// Поддельный сервер релизов и «установщик» для проверки магазина без Windows и без GitHub.
const crypto = require('node:crypto');
const http = require('node:http');
const { CATALOG } = require('../src/store.cjs');

// Каталог как будет после выхода игры (сейчас она в магазине «Скоро»).
const G = Object.freeze({ ...CATALOG[0], soon: false, name: 'PHANTOM CARDS' });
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
  fs.writeFileSync(path.join(${JSON.stringify(dir)}, 'launched.txt'), process.argv.slice(2).join(' ') + '|' + (process.env.ELECTRON_RUN_AS_NODE || ''));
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

/** Сервер релизов: /phantom-cards/latest/download/... и /phantom-cards/download/v<версия>/... */
async function releaseServer() {
  const rel = new Map();
  let latest = null;
  let tamper = false;
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    const m = /^\/phantom-cards\/(?:latest\/download|download\/v([\d.]+))\/(.+)$/.exec(req.url);
    const v = m && (m[1] ?? latest);
    const r = v && rel.get(v);
    if (!r) return res.writeHead(404).end();
    if (m[2] === 'shader-manifest.json') return res.end(JSON.stringify(r.manifest));
    if (m[2] === 'PhantomCards-Setup.exe') return res.end(tamper ? Buffer.concat([r.installer.subarray(0, -1), Buffer.from('X')]) : r.installer);
    res.writeHead(404).end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${srv.address().port}`,
    publish(version, ctx) {
      const f = fakeInstaller(version, ctx);
      const installer = Buffer.from(f.script);
      rel.set(version, { installer, manifest: manifestFor(version, installer, f.files) });
      latest = version;
    },
    set tamper(v) { tamper = v; },
    hits,
    close: () => srv.close(),
  };
}


module.exports = { G, sha, fakeInstaller, manifestFor, releaseServer };
