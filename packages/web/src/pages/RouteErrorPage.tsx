import { Link, useRouteError } from "react-router";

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

/** What a route shows when it throws, or when its page cannot be loaded. */
export function RouteErrorPage() {
  const error = useRouteError();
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
      <Link to="/" className="mt-4 inline-block text-indigo-600 underline dark:text-indigo-400">
        Back to traces
      </Link>
    </div>
  );
}
