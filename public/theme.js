// Load before stylesheets so the first paint uses the saved theme, even on /login.
const attachThemePicker = (() => {
  const key = 'system0.theme';
  const system = matchMedia('(prefers-color-scheme: dark)');
  let mode = 'light';
  let picker;

  function apply(value) {
    mode = value === 'dark' || value === 'system' ? value : 'light';
    const dark = mode === 'dark' || (mode === 'system' && system.matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    if (picker) picker.querySelector('input[value="' + mode + '"]').checked = true;
  }

  try { apply(localStorage.getItem(key)); } catch { apply('light'); }
  system.addEventListener('change', () => { if (mode === 'system') apply(mode); });
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });

  return element => {
    picker = element;
    apply(mode);
    picker.addEventListener('change', event => {
      apply(event.target.value);
      try { localStorage.setItem(key, mode); } catch { /* Keep this page usable without storage. */ }
    });
  };
})();
