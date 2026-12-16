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

api.onState(render);
api.ready();
