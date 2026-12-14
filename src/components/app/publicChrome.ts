/* Keep the public theme switch in sync with the pre-paint scripts in
   summary.html and share.html and the app's ThemeProvider. */

export function bindPublicChrome() {
  document.addEventListener('click', (event) => {
    if (!(event.target as Element).closest?.('[data-public-theme-toggle]'))
      return;
    const root = document.documentElement;
    const dark = !root.classList.contains('dark');
    const theme = dark ? 'mocha' : 'latte';
    root.dataset.theme = theme;
    root.classList.toggle('dark', dark);
    try {
      localStorage.setItem('capy.theme', theme);
    } catch {
      // Private windows may refuse storage; the switch still holds for the page.
    }
  });
}
