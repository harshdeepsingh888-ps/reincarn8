import { REPO_URL } from "../lib/repo";

/** Where "run your own" goes: the README's quick start. */
export const QUICK_START_URL = `${REPO_URL}#quickstart-the-first-10-minutes`;

/**
 * The server the demo's commands name: a server of your own, at the
 * address the quick start gives it. The demo itself never calls it.
 */
export const DEMO_SERVER_URL = "http://localhost:4000";

/** What NeedsServer links to the quick start. */
export const OWN_SERVER = "your own Reincarn8 server";

/** What every action that needs a server says in the demo. */
export const NEEDS_SERVER = `This is a read-only demo of recorded runs: nothing here runs. These steps need ${OWN_SERVER}.`;

/**
 * The app's address for a page's: GitHub Pages also answers with the page's
 * file named (/traces/<id>.html, /index.html), which the router does not know.
 */
export function withoutHtmlFile(pathname: string): string {
  return pathname.replace(/\/index\.html$/, "/").replace(/\.html$/, "");
}

/** A file the demo serves next to its page, under the site's sub-path. */
export function demoAssetUrl(file: string): string {
  return `${import.meta.env.BASE_URL}${file}`;
}
