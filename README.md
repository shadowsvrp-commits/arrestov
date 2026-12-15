# Лаунчер Arrestov famq

Программа для Windows, в которой открывается сайт семьи Arrestov ([arrestov.vercel.app](https://arrestov.vercel.app)): своё окно, значок на рабочем столе, вход не слетает.

**[Скачать Arrestov-Setup.exe](https://github.com/shadowsvrp-commits/arrestov-launcher/releases/latest/download/Arrestov-Setup.exe)**

Установщик не подписан сертификатом, поэтому Windows при первом запуске покажет «Windows защитила ваш компьютер». Нажмите «Подробнее» → «Выполнить в любом случае».

**Горячие клавиши:** F5 — обновить, Alt + ← / → — назад/вперёд, Ctrl + / − / 0 — масштаб, F11 — во весь экран.

## Как устроен

Electron: сайт открывается в отдельном окне с изоляцией и песочницей, доступа к компьютеру у него нет. Другие сайты (Discord, YouTube) открываются в обычном браузере. Адрес сайта задан в `config.json`.

## Сборка

Установщик собирается сам при каждом изменении в `main` (GitHub Actions) и выкладывается в Releases. Вручную:

- на Windows: `npm install && npm run dist:win`;
- на Linux и macOS (без Wine): `npm install && npm run dist:win-linux`.

Шрифты Oswald, Manrope и Cinzel — SIL Open Font License (`ui/fonts/OFL-*.txt`).
