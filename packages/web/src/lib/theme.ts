/**
 * Where the visitor's theme is kept once they choose one, by the viewer and
 * the demo's landing page alike, so a choice made on one holds on the other.
 * public/theme.js reads it before the first paint, so the page never flashes:
 * it sets data-theme on <html> to this choice, or to the system's setting.
 * What depends on the theme is CSS on data-theme, so no component has to know
 * it. This choice is all the demo saves.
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
    // The browser refuses storage: marked, so theme.js lets the choice hold until the page is left.
    dataset.themeUnsaved = "";
  }
}
