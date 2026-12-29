import { flipTheme } from "../lib/theme";

/**
 * Changes between light and dark, here and on the demo's landing page. It
 * holds both themes' icon and words, and each page's stylesheet shows the
 * ones that apply (if-light, if-dark): the landing page is drawn before
 * anyone knows the theme. A key, unless `className` makes it something else.
 */
export function ThemeButton({ className = "key" }: { className?: string }) {
  return (
    <button type="button" className={`${className} themebtn needs-js`} onClick={flipTheme}>
      <svg className="if-light" viewBox="0 0 18 18" aria-hidden="true">
        <path d="M15.8 11.2A7.2 7.2 0 0 1 6.8 2.2 7.2 7.2 0 1 0 15.8 11.2Z" />
      </svg>
      <svg className="if-dark" viewBox="0 0 18 18" aria-hidden="true">
        <circle cx="9" cy="9" r="4" />
        <path d="M8 0h2v3H8zM8 15h2v3H8zM0 8h3v2H0zM15 8h3v2h-3zM2 3.4 3.4 2l2.1 2.1-1.4 1.4zM12.5 13.9l1.4-1.4L16 14.6 14.6 16zM14.6 2 16 3.4l-2.1 2.1-1.4-1.4zM4.1 12.5l1.4 1.4L3.4 16 2 14.6z" />
      </svg>
      <span className="word if-light" aria-hidden="true">
        Dark mode
      </span>
      <span className="word if-dark" aria-hidden="true">
        Light mode
      </span>
      <span className="unseen if-light">Switch to dark mode</span>
      <span className="unseen if-dark">Switch to light mode</span>
    </button>
  );
}
