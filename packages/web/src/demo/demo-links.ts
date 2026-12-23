/** Where "run your own" goes: the README's quick start. */
export const QUICK_START_URL = "https://github.com/harshdeepsingh888-ps/reincarn8#quickstart-the-first-10-minutes";

/**
 * The server the demo's commands name: a server of your own, at the
 * address the quick start gives it. The demo itself never calls it.
 */
export const DEMO_SERVER_URL = "http://localhost:4000";

/** What every action that needs a server says in the demo. */
export const NEEDS_SERVER =
  "This is a read-only demo of recorded runs: nothing here runs. These steps need your own Reincarn8 server.";

/** A file the demo serves next to its page, under the site's sub-path. */
export function demoAssetUrl(file: string): string {
  return `${import.meta.env.BASE_URL}${file}`;
}
