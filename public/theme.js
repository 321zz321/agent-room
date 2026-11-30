// Light or dark. Loaded as a plain script in <head>, before the page draws, so there is no white flash.
// The choice is 'light', 'dark' or 'auto' (follow the device), kept in localStorage under "theme".
// <html data-theme> always holds the resolved look, 'light' or 'dark'; the CSS keys off that.
(() => {
  const KEY = 'theme';
  const sys = matchMedia('(prefers-color-scheme: dark)');
  const read = () => { try { const v = localStorage.getItem(KEY); return v === 'light' || v === 'dark' ? v : 'auto'; } catch { return 'auto'; } };
  const resolve = (pref) => (pref === 'auto' ? (sys.matches ? 'dark' : 'light') : pref);
  const apply = () => {
    const look = resolve(read());
    const root = document.documentElement;
    if (root.dataset.theme === look) return;
    root.dataset.theme = look;
    const bar = document.querySelector('meta[name="theme-color"]');
    if (bar) bar.content = look === 'dark' ? '#100f0c' : '#191712';
    window.dispatchEvent(new CustomEvent('themechange', { detail: { look } }));
  };
  window.arTheme = {
    get pref() { return read(); },
    get look() { return resolve(read()); },
    set(pref) {
      try { if (pref === 'auto') localStorage.removeItem(KEY); else localStorage.setItem(KEY, pref); } catch {}
      apply();
    },
  };
  sys.addEventListener('change', apply);
  window.addEventListener('storage', (e) => { if (e.key === KEY) apply(); });
  apply();
})();
