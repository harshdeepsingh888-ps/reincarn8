import { useState } from "react";

import { ThemeButton } from "../../components/ThemeButton";
import { REPO_URL } from "../../lib/repo";
import { APP_URL } from "../../lib/site";

/** The site's pages outside the viewer. */
export type Page = "landing" | "setup" | "docs";

/** The pages' pictures, next to them: the small one is the viewer's too (public/), and finish-demo.ts brings the large one. */
export const MARK_SMALL = "mark-216.webp";
export const MARK_LARGE = "mark-600.webp";

/** The header's links. Demo is the viewer with its recorded runs; a section of the landing page needs its address from elsewhere. */
function links(base: string, page: Page) {
  const landing = page === "landing" ? "" : base;
  return [
    { href: `${base}traces`, name: "Demo" },
    { href: `${base}setup`, name: "Set it up" },
    { href: `${base}docs`, name: "Docs" },
    { href: `${landing}#claude`, name: "Claude Code" },
    { href: `${landing}#fit`, name: "Is it for you?" },
    { href: REPO_URL, name: "GitHub" },
  ];
}

/** The bar at the top of every page: on a phone, its links are behind a key. */
export function Header({ base, page }: { base: string; page: Page }) {
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <header>
      <nav className="wrap" aria-label="Main">
        <div className="bar">
          <a
            className="home"
            href={page === "landing" ? "#top" : base}
            aria-label={page === "landing" ? "Reincarn8, back to top" : "Reincarn8, the first page"}
          >
            <span className="badge">
              <img src={base + MARK_SMALL} alt="" width="32" height="32" />
            </span>
            <span className="mark">
              Reincarn<span>8</span>
            </span>
          </a>
          <div className="tools">
            <div className="links">
              {links(base, page).map(({ href, name }) => (
                <a key={href} className="nav" href={href} aria-current={href === base + page ? "page" : undefined}>
                  {name}
                </a>
              ))}
            </div>
            <ThemeButton />
            <a className="key signin" href={APP_URL}>
              Sign in
            </a>
            <button
              type="button"
              className="key menubtn needs-js"
              onClick={() => setMenuOpen(!menuOpen)}
              aria-expanded={menuOpen}
            >
              {menuOpen ? "Close" : "Menu"}
            </button>
          </div>
        </div>
        {menuOpen && (
          <div className="menu">
            <a className="nav" href={APP_URL}>
              Sign in
            </a>
            {links(base, page).map(({ href, name }) => (
              <a key={href} className="nav" href={href} onClick={() => setMenuOpen(false)}>
                {name}
              </a>
            ))}
          </div>
        )}
      </nav>
    </header>
  );
}

/** The end of every page. */
export function Footer({ base, page }: { base: string; page: Page }) {
  return (
    <footer>
      <div className="stripes" aria-hidden="true">
        <div />
        <div />
        <div />
        <div />
        <div />
      </div>
      <div className="wrap">
        <div className="end">
          <img src={base + MARK_LARGE} alt="" width="600" height="600" loading="lazy" />
          <div>
            <h2>Try it before you set anything up</h2>
            <p>
              The demo opens recorded runs in your browser. The example runs on your machine in about two minutes, with
              no server and no API key.
            </p>
            <div className="start">
              <a className="key go" href={`${base}traces`}>
                Open the demo
              </a>
              <a className="key" href={`${base}setup#offline`}>
                See the two-minute example
              </a>
            </div>
          </div>
        </div>
        <div className="foot">
          <p>
            Open source under the MIT licence.
            {page === "landing" && " The quiz agent on this page and its numbers are an example."}
          </p>
          <nav aria-label="Reincarn8">
            <a className="nav" href={`${base}docs/replay`}>
              How replay works
            </a>
            <a className="nav" href={`${base}docs/testing`}>
              Runs as tests
            </a>
            <a className="nav" href={`${base}docs`}>
              All docs
            </a>
            <a className="nav" href={`${base}traces`}>
              Viewer demo
            </a>
            <a className="nav" href={`${base}setup`}>
              Set it up
            </a>
          </nav>
          <nav aria-label="Packages">
            <a className="nav" href={REPO_URL}>
              Source on GitHub
            </a>
            <a className="nav" href="https://pypi.org/project/reincarn8/">
              Python on PyPI
            </a>
            <a className="nav" href="https://www.npmjs.com/package/@reincarn8/sdk">
              TypeScript on npm
            </a>
          </nav>
        </div>
      </div>
    </footer>
  );
}
