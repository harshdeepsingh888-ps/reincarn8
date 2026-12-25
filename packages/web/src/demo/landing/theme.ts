/**
 * Where the visitor's theme is kept once they choose one. landing.html's
 * script reads it before the first paint, so the page never flashes: it sets
 * data-theme on <html> to this choice, or to the system's setting. What
 * depends on the theme is CSS on data-theme, so the prerendered page is the
 * same in both. This choice is all the demo saves.
 */
export const THEME_KEY = "reincarn8-theme";

/** Changes the page to the other theme and keeps the choice. */
export function flipTheme(): void {
  const { dataset } = document.documentElement;
  const theme = dataset.theme === "dark" ? "light" : "dark";
  dataset.theme = theme;
  try {
    window.localStorage.setItem(THEME_KEY, theme);
  } catch {
    // The browser refuses storage: the choice lasts until the page is left.
  }
}
