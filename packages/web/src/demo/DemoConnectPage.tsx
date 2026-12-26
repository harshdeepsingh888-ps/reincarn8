import { useId } from "react";
import { Link } from "react-router";

import { Mark } from "../components/PageHeader";
import { usePageTitle } from "../lib/page-title";
import { DemoBanner } from "./DemoBanner";
import { DEMO_SERVER_URL, NEEDS_SERVER, QUICK_START_URL } from "./demo-links";
import { LIST_PATH } from "./list-path";

/**
 * The demo's Connect page (swapped in by the demo build): the form as it
 * looks, turned off, since the demo has no server to connect to.
 */
export function ConnectPage() {
  usePageTitle("Connect");
  const urlId = useId();
  const keyId = useId();
  return (
    <>
      <DemoBanner />
      <main className="mx-auto max-w-lg px-4 py-16">
        <h1 className="flex items-center gap-3 text-[28px]">
          <Mark large />
          Connect to Reincarn8
        </h1>
        <p
          role="note"
          className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-100"
        >
          {NEEDS_SERVER} To see your own agent&apos;s traces,{" "}
          <a href={QUICK_START_URL} className="font-semibold underline">
            start one with the quick start
          </a>
          , then connect its viewer here with its URL and an API key.
        </p>
        <fieldset disabled className="mt-6 space-y-4">
          <div>
            <label htmlFor={urlId} className="block text-sm font-medium">
              Server URL
            </label>
            <input
              id={urlId}
              type="url"
              defaultValue={DEMO_SERVER_URL}
              className="mt-1 w-full rounded-md border border-gray-500 bg-white px-3 py-2 font-mono text-sm dark:bg-gray-900"
            />
          </div>
          <div>
            <label htmlFor={keyId} className="block text-sm font-medium">
              API key
            </label>
            <input
              id={keyId}
              type="password"
              className="mt-1 w-full rounded-md border border-gray-500 bg-white px-3 py-2 font-mono text-sm dark:bg-gray-900"
            />
          </div>
          <button type="button" className="key go">
            Connect
          </button>
        </fieldset>
        <p className="mt-6 text-sm">
          <Link to={LIST_PATH} className="font-semibold text-indigo-700 underline dark:text-indigo-300">
            Back to the recorded runs
          </Link>
        </p>
      </main>
    </>
  );
}
