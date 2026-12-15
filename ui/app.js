'use strict';
// Верхняя панель и экраны лаунчера. Связь с главным процессом — только через window.launcher.

const api = window.launcher;
const $ = (sel) => document.querySelector(sel);
const body = document.body;
let state = {};

function render(s) {
  state = s;
  body.dataset.mode = s.mode;
  body.dataset.loading = String(!!s.loading);
  body.dataset.platform = s.platform;
  $('#host').textContent = s.host || '';
  $('[data-nav="back"]').disabled = !s.canBack || s.mode !== 'site';
  $('[data-nav="forward"]').disabled = !s.canForward || s.mode !== 'site';
  $('[data-nav="home"]').disabled = !s.host;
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
$('#menu').addEventListener('click', () => api.menu());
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
