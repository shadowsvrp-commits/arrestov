// Сборка установщика Windows на Linux/macOS без Wine.
//
// electron-builder запускает промежуточный установщик под Wine, чтобы получить
// из него деинсталлятор. Тот же деинсталлятор можно достать из файла напрямую:
// у electron-builder для этого есть UninstallerReader, но включается он только
// на macOS Catalina. Здесь мы включаем его и для остальных систем.
//
// На Windows этот скрипт не нужен: там работает обычный `npm run dist:win`.

const macos = require('app-builder-lib/out/util/macosVersion');
macos.isMacOsCatalina = () => true;

const { build, Platform } = require('electron-builder');

build({
  targets: Platform.WINDOWS.createTarget(['nsis'], require('builder-util').Arch.x64),
  publish: "never",
}).then(
  (files) => {
    for (const f of files) console.log('  ' + f);
  },
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
