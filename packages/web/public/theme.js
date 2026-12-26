/*
 * The page's theme, as data-theme on <html>, before the first paint: the choice kept by the theme button
 * (src/lib/theme.ts), or the system's setting. In the head of index.html and of the demo's landing.html. A file
 * and not an inline script, which the server's Content-Security-Policy does not run.
 */
(function () {
  var system = matchMedia("(prefers-color-scheme: dark)");

  function apply() {
    // A choice the browser would not keep (flipTheme) holds until the page is left.
    if (document.documentElement.dataset.themeUnsaved !== undefined) {
      return;
    }
    var theme = null;
    try {
      theme = localStorage.getItem("reincarn8-theme");
    } catch (error) {
      // The browser refuses storage.
    }
    if (theme !== "light" && theme !== "dark") {
      theme = system.matches ? "dark" : "light";
    }
    document.documentElement.dataset.theme = theme;
  }

  apply();
  // The empty page the browser shows until the stylesheet is here.
  var scheme = document.querySelector('meta[name="color-scheme"]');
  if (scheme !== null) {
    scheme.content = document.documentElement.dataset.theme;
  }
  system.addEventListener("change", apply);
  // Back to a page the browser kept as it was: the choice may have been made on the page after it.
  addEventListener("pageshow", function (event) {
    if (event.persisted) {
      apply();
    }
  });
})();
