// Runs before the first paint so the page never flashes the wrong theme. Dark is the default.
(function () {
  var saved = null;
  try {
    saved = localStorage.getItem('pulse:theme');
  } catch (e) {
    /* storage can be blocked */
  }
  var light = saved === 'light' || (saved === 'system' && matchMedia('(prefers-color-scheme: light)').matches);
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
})();
