'use strict';
// Верхняя панель и экраны лаунчера. Связь с главным процессом — только через window.launcher.

const api = window.launcher;
const $ = (sel) => document.querySelector(sel);
const body = document.body;
let state = {};

let updatedTimer = null;

/** Плашка обновления в панели: скачивается → «Перезапустить» → после запуска «Обновлено до …». */
function renderUpdate(u = { state: 'idle' }) {
  const btn = $('#upd');
  const text = $('#upd-text');
  btn.dataset.state = u.state;
  btn.hidden = !['downloading', 'ready', 'updated'].includes(u.state);
  btn.disabled = u.state !== 'ready';
  if (u.state === 'downloading') {
    text.textContent = `Обновление ${u.percent ?? 0}%`;
    btn.title = `Скачивается версия ${u.version}`;
    $('#upd-bar').style.width = `${u.percent ?? 0}%`;
  } else if (u.state === 'ready') {
    text.textContent = 'Перезапустить';
    btn.title = `Установить версию ${u.version} и перезапустить. Если не нажать — обновится при закрытии.`;
  } else if (u.state === 'updated') {
    text.textContent = `Обновлено до ${u.version}`;
    btn.title = '';
    // Плашка висит 8 секунд с момента появления, а не с последней перерисовки.
    updatedTimer ??= setTimeout(() => api.update('dismiss'), 8000);
  }
  btn.setAttribute('aria-label', btn.title || text.textContent);
}

function render(s) {
  state = s;
  renderUpdate(s.update);
  body.dataset.mode = s.mode;
  body.dataset.loading = String(!!s.loading);
  body.dataset.platform = s.platform;
  body.dataset.section = s.section || 'main';
  $('#host').textContent = s.host || '';
  // «Назад» работает и с экрана ошибки: например, если не открылся вход через Discord.
  $('[data-nav="back"]').disabled = !s.canBack || !['site', 'offline'].includes(s.mode);
  $('[data-nav="forward"]').disabled = !s.canForward || s.mode !== 'site';
  // Вы в голосовом канале, а открыт другой раздел: кнопка «В голосе» возвращает на сервер.
  body.dataset.voice = String(!!s.voiceLive);
  $('#mic').hidden = !(s.voiceLive && s.section !== 'servers');
  $('#offline-text').textContent = s.error || '';
  $('#games').setAttribute('aria-pressed', String(s.mode === 'store'));
  $('#games').dataset.dot = String(!!s.gamesUpdate);
  $('#change-site').hidden = !s.canChangeSite;
  $('#setup-cancel').hidden = !s.host;
  if (s.mode === 'setup') {
    const input = $('#site');
    if (!input.value && s.host) input.value = s.host;
    setTimeout(() => input.focus(), 50);
  }
}

document.querySelectorAll('[data-nav]').forEach((b) => b.addEventListener('click', () => api.nav(b.dataset.nav)));
$('#mic').addEventListener('click', () => api.nav('voice'));
$('#games').addEventListener('click', () => api.nav('games'));
$('#menu').addEventListener('click', () => api.menu());
$('#upd').addEventListener('click', () => {
  if (state.update?.state === 'ready') api.update('install');
});
$('#retry').addEventListener('click', () => api.nav('reload'));
$('#change-site').addEventListener('click', () => render({ ...state, mode: 'setup' }));
$('#setup-cancel').addEventListener('click', () => api.cancelSetup());

$('#setup').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.submitter ?? $('#setup .btn');
  const err = $('#setup-error');
  err.textContent = '';
  btn.disabled = true;
  try {
    const res = await api.setSite($('#site').value);
    if (!res.ok) err.textContent = res.error;
  } finally {
    btn.disabled = false;
  }
});

// ───────── Игры ─────────
// Карточки строятся через DOM (textContent), без вставки HTML: тексты приходят из манифестов игр.

const PHASE = { downloading: 'Скачивание', verifying: 'Проверка файлов', installing: 'Установка', uninstalling: 'Удаление' };
const mb = (n) => `${(n / 1048576).toFixed(n < 10 * 1048576 ? 1 : 0)} МБ`;
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
let games = { games: [], supported: true };
const flash = {};

function button(label, cls, onClick, disabled = false) {
  const b = el('button', `btn ${cls}`, label);
  b.type = 'button';
  b.disabled = disabled;
  b.addEventListener('click', onClick);
  return b;
}

async function act(id, action) {
  const r = await api.storeAct(id, action);
  if (r?.ok && action === 'play') {
    flash[id] = r.linked ? 'Игра запущена с вашим аккаунтом SHADER — лаунчер можно закрыть.' : 'Игра запущена отдельно — SHADER можно закрыть.';
    setTimeout(() => {
      delete flash[id];
      renderStore();
    }, 6000);
  }
  if (r?.ok && action === 'install') flash[id] = `Готово: установлена версия ${r.version}.`;
  if (!r?.ok && r?.error && !r.canceled) flash[id] = '';
  renderStore();
}

function cover(g) {
  const c = el('div', 'game__cover');
  ['soon-c', 'soon-a', 'soon-b'].forEach((n, i) => {
    const img = el('img', `game__hero game__hero--${i}`);
    img.src = `games/${n}.webp`;
    img.alt = '';
    c.append(img);
  });
  c.append(el('span', 'game__name', g.name));
  if (g.badge) c.append(el('span', 'game__badge', g.badge));
  return c;
}

function gameCard(g) {
  const card = el('article', 'game');
  card.dataset.phase = g.phase;
  card.dataset.soon = String(g.soon);
  card.append(cover(g));
  const body = el('div', 'game__body');
  card.append(body);
  body.append(el('p', 'game__tag', g.tagline));
  if (g.soon) {
    body.append(el('p', 'muted', 'Здесь появится новая игра. Следите за новостями SHADER.'));
    return card;
  }
  if (g.about) body.append(el('p', 'muted game__about', g.about));
  const facts = el('dl', 'game__facts');
  const fact = (k, v) => {
    const d = el('div');
    d.append(el('dt', '', k), el('dd', '', v));
    facts.append(d);
  };
  fact('Установлена', g.installed ? g.installed.version ?? 'да' : 'нет');
  if (g.latest) fact('Последняя версия', g.latest.version);
  if (g.latest && !g.installed) fact('Размер', mb(g.latest.size));
  body.append(facts);

  const busy = g.phase in PHASE;
  if (busy) {
    const p = el('div', 'game__progress');
    const bar = el('i');
    bar.style.width = `${g.percent}%`;
    p.dataset.indeterminate = String(g.phase === 'installing' || g.phase === 'uninstalling');
    p.append(bar, el('span', '', g.phase === 'downloading' || g.phase === 'verifying' ? `${PHASE[g.phase]} · ${g.percent}%` : `${PHASE[g.phase]}…`));
    body.append(p);
  }
  if (g.error) body.append(el('p', 'error', g.error));
  else if (flash[g.id]) body.append(el('p', 'game__ok', flash[g.id]));

  const actions = el('div', 'game__actions');
  if (busy) {
    if (g.phase === 'downloading') actions.append(button('Отмена', 'btn--ghost', () => act(g.id, 'cancel')));
  } else if (!games.supported) {
    body.append(el('p', 'muted', 'Игры ставятся в SHADER для Windows.'));
  } else if (!g.installed) {
    actions.append(button(g.latest ? `Скачать и установить · ${mb(g.latest.size)}` : 'Скачать и установить', '', () => act(g.id, 'install'), !g.latest));
  } else {
    // «Играть» входит в игру тем же аккаунтом SHADER — без кодов и паролей.
    actions.append(button('Играть', '', () => act(g.id, 'play')));
    if (g.hasUpdate) actions.append(button(`Обновить до ${g.latest.version}`, 'btn--accent', () => act(g.id, 'install')));
    actions.append(button('Проверить файлы', 'btn--ghost', () => act(g.id, 'verify')));
    actions.append(button('Удалить', 'btn--ghost btn--danger', () => act(g.id, 'uninstall')));
  }
  body.append(actions);

  if (g.check && !busy) {
    const ok = g.check.ok;
    const t = ok ? `Файлы в порядке: проверено ${g.check.checked}.` : `Повреждено файлов: ${g.check.bad.length + g.check.missing.length}. Переустановите игру — сохранения не пострадают.`;
    const p = el('p', ok ? 'game__ok' : 'error', t);
    body.append(p);
    if (!ok) actions.append(button('Исправить', 'btn--accent', () => act(g.id, 'install')));
  }
  if (g.latest?.notes) {
    const d = el('details', 'game__notes');
    d.append(el('summary', '', `Что нового в ${g.latest.version}`), el('p', '', g.latest.notes));
    body.append(d);
  }
  if (g.offline && !g.latest && !g.error) body.append(el('p', 'muted', 'Нет связи с SHADER — попробуйте позже.'));
  return card;
}

function renderStore() {
  const list = $('#store-list');
  list.replaceChildren(...games.games.map(gameCard));
}

api.onStore((s) => {
  games = s;
  renderStore();
});
api.onState(render);
api.ready();
api.storeReady();
