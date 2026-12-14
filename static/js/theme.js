(function () {
  var KEY = 'lulzvm.theme';
  var root = document.documentElement;
  var dark = window.matchMedia('(prefers-color-scheme: dark)');

  function saved() {
    try { return localStorage.getItem(KEY); } catch (e) { return null; }
  }
  function apply(theme) {
    root.setAttribute('data-theme', theme);
    document.dispatchEvent(new CustomEvent('themechange', { detail: theme }));
  }
  function preferred() {
    return saved() || (dark.matches ? 'dark' : 'light');
  }

  root.setAttribute('data-theme', preferred());
  dark.addEventListener('change', function () { if (!saved()) apply(preferred()); });

  document.addEventListener('DOMContentLoaded', function () {
    var btn = document.getElementById('btn-theme');
    if (!btn) return;
    function sync() { btn.setAttribute('aria-pressed', String(root.getAttribute('data-theme') === 'dark')); }
    btn.addEventListener('click', function () {
      var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem(KEY, next); } catch (e) { /* storage unavailable */ }
      apply(next);
    });
    document.addEventListener('themechange', sync);
    sync();
  });
})();
