'use strict';
// Shared dark-mode toggle for every WatchVote NG page. Applies the saved
// theme before first paint (to avoid a flash), then injects a small toggle
// button into the page header once the DOM is ready.
(function () {
  const STORAGE_KEY = 'wv_theme';
  const stored = localStorage.getItem(STORAGE_KEY);
  const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  let theme = stored || (prefersDark ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme', theme);

  function labelFor(t) { return t === 'dark' ? '☀️ Light' : '🌙 Dark'; }

  function addToggle() {
    if (document.getElementById('theme-toggle')) return;
    const btn = document.createElement('button');
    btn.id = 'theme-toggle';
    btn.type = 'button';
    btn.className = 'secondary small';
    btn.setAttribute('aria-label', 'Toggle dark mode');
    btn.textContent = labelFor(theme);
    btn.addEventListener('click', () => {
      theme = theme === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', theme);
      localStorage.setItem(STORAGE_KEY, theme);
      btn.textContent = labelFor(theme);
    });
    const header = document.querySelector('header.bar');
    const toolbar = header && header.querySelector('.toolbar');
    (toolbar || header || document.body).appendChild(btn);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addToggle);
  else addToggle();
})();
