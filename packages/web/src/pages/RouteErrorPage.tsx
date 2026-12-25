import type { ComponentType } from "react";
import { Link, useRouteError } from "react-router";

import { LIST_PATH } from "../lib/list-path";
import { usePageTitle } from "../lib/page-title";

/**
 * The message browsers give a dynamic import that fails: Chrome's "Failed
 * to fetch dynamically imported module", Safari's "Importing a module
 * script failed", Firefox's "error loading dynamically imported module".
 */
const FAILED_IMPORT = /dynamically imported module|Importing a module script failed|error loading dynamically imported module/i;

/**
 * Whether `error` is a page chunk that could not be loaded. That happens
 * when the server was upgraded while the tab was open: the page still asks
 * for the old build's chunk, which is gone. A reload fetches the new build.
 */
export function isChunkLoadError(error: unknown): boolean {
  return error instanceof TypeError && FAILED_IMPORT.test(error.message);
}

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "object" && error !== null && "statusText" in error && typeof error.statusText === "string") {
    return error.statusText;
  }
  return String(error);
}

/**
 * A route's lazy() that never rejects: a page module that fails to load
 * resolves to a page showing the error instead. React Router clears a
 * route's lazy() only when it succeeds; one that rejects stays, and every
 * render then stops at the parent (the layout) with an empty outlet, so a
 * lazy child's errorElement is never shown. Navigating there again in the
 * same tab gets the same result, which the router keeps: the screen offers a
 * reload.
 */
export async function lazyPage<M>(
  load: () => Promise<M>,
  pick: (module: M) => ComponentType,
): Promise<{ Component: ComponentType }> {
  try {
    return { Component: pick(await load()) };
  } catch (error) {
    return { Component: () => <RouteErrorPage error={error} /> };
  }
}

/**
 * What a route shows when it throws, or when its page cannot be loaded:
 * `error` when given (from lazyPage), else the route's error.
 */
export function RouteErrorPage({ error: given }: { error?: unknown } = {}) {
  const routeError = useRouteError();
  const error = given === undefined ? routeError : given;
  usePageTitle(isChunkLoadError(error) ? "Reload the page" : "Something went wrong");
  if (isChunkLoadError(error)) {
    return (
      <div role="alert" className="py-16 text-center">
        <h1 className="text-xl font-semibold">Reincarn8 was updated: reload the page</h1>
        <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
          This tab is still running the previous version, so it can't load this page.
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="mt-4 rounded bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500"
        >
          Reload
        </button>
      </div>
    );
  }
  return (
    <div role="alert" className="py-16 text-center">
      <h1 className="text-xl font-semibold">Something went wrong</h1>
      <p className="mt-2 break-words text-sm text-gray-600 dark:text-gray-400">{messageOf(error)}</p>
      <Link to={LIST_PATH} className="mt-4 inline-block text-indigo-600 underline dark:text-indigo-400">
        Back to traces
      </Link>
    </div>
  );
}
