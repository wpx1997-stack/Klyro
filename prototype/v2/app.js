/* Klyro 2.0 prototype — shell init, theme, file panel, toasts */
(function () {
  'use strict';

  const Klyro = window.Klyro;
  const { esc } = Klyro.util;

  /* ---------- toast ---------- */
  function toast(text, tone) {
    const root = document.getElementById('toastRoot');
    if (!root) return;
    while (root.children.length >= 3) root.removeChild(root.firstChild);
    const icons = { success: 'check', warn: 'alert-triangle', error: 'alert-circle', info: 'info' };
    const icon = icons[tone] || 'info';
    const el = document.createElement('div');
    el.className = 'toast ' + (tone || 'info');
    el.innerHTML =
      '<svg class="icon"><use href="#i-' + icon + '"></use></svg>' +
      '<span>' + esc(text) + '</span>';
    root.appendChild(el);
    setTimeout(() => {
      el.classList.add('leaving');
      setTimeout(() => el.remove(), 220);
    }, 3200);
  }
  Klyro.toast = toast;

  /* ---------- theme ---------- */
  function initTheme() {
    const btn = document.getElementById('themeBtn');
    if (!btn) return;
    btn.addEventListener('click', () => {
      const current = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
      const next = current === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('klyro.agent.theme', next); } catch (e) {}
    });
  }

  /* ---------- file panel ---------- */
  function initFiles() {
    const list = document.getElementById('fileList');
    if (!list) return;

    list.addEventListener('click', (e) => {
      const folder = e.target.closest('[data-folder]');
      if (folder) {
        const key = folder.getAttribute('data-folder');
        const children = list.querySelector('[data-children="' + key + '"]');
        const collapsed = folder.classList.toggle('collapsed');
        if (children) children.classList.toggle('collapsed', collapsed);
        const use = folder.querySelector('.folder-ico use');
        if (use) use.setAttribute('href', collapsed ? '#i-folder' : '#i-folder-open');
        return;
      }
      const row = e.target.closest('.file-row');
      if (!row) return;
      list.querySelectorAll('.file-row.selected').forEach((r) => r.classList.remove('selected'));
      row.classList.add('selected');
    });

    const refresh = document.querySelector('.file-head .icon-btn');
    if (refresh) {
      refresh.addEventListener('click', () => toast('目录已是最新（原型）', 'info'));
    }
  }

  /* ---------- apply cleanup result to mock filesystem ---------- */
  const fs = {
    applyCleanup() {
      const rows = Array.prototype.slice.call(document.querySelectorAll('.old-log'));
      rows.forEach((row, i) => {
        setTimeout(() => row.classList.add('is-removing'), i * 70);
        setTimeout(() => row.remove(), 520 + i * 70);
      });

      const count = document.querySelector('[data-folder="nginx"] .file-size');
      if (count) count.textContent = '2 项';

      const fill = document.getElementById('diskFill');
      const pct = document.getElementById('diskPct');
      const used = document.getElementById('diskUsed');
      const note = document.getElementById('diskNote');
      const card = document.getElementById('diskCard');
      if (fill) {
        fill.style.width = '87%';
        fill.classList.add('is-ok');
      }
      if (pct) pct.textContent = '87%';
      if (used) used.textContent = '69.0 / 79.0 GB';
      if (note) note.textContent = '已释放 6.1 GB';
      if (card) card.classList.add('is-clean');

      setTimeout(() => {
        if (note) note.textContent = '空间正常';
      }, 5200);

      toast('远端文件已更新：释放 6.1 GB', 'success');
    }
  };
  Klyro.fs = fs;

  /* ---------- keyboard ---------- */
  function initKeyboard() {
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (Klyro.replay && Klyro.replay.isOpen()) {
        e.preventDefault();
        Klyro.replay.close();
        return;
      }
      if (Klyro.agent && Klyro.agent.handleEscape()) {
        e.preventDefault();
      }
    });
  }

  /* ---------- init ---------- */
  function init() {
    initTheme();
    initFiles();
    initKeyboard();
    Klyro.agent.init();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
