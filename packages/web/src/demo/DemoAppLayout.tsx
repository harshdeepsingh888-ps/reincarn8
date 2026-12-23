import { Link, Outlet } from "react-router";

import { DemoBanner } from "./DemoBanner";
import { demoAssetUrl, QUICK_START_URL } from "./demo-links";

/**
 * The demo's AppLayout (the demo build swaps it in, see vite.config.ts): the
 * banner, and a "Run your own" link where Disconnect is, since there is no
 * server to disconnect from.
 */
export function AppLayout() {
  return (
    <div className="flex min-h-screen flex-col">
      <DemoBanner />
      <header className="sticky top-0 z-20 border-b border-gray-200 bg-white/95 backdrop-blur dark:border-gray-800 dark:bg-gray-950/95">
        <div className="mx-auto flex h-12 max-w-[1600px] items-center gap-4 px-4">
          <Link to="/" className="flex shrink-0 items-center gap-2 font-semibold">
            <img src={demoAssetUrl("favicon.svg")} alt="" className="h-5 w-5" />
            Reincarn8
          </Link>
          {/* The name never shrinks into it: the subtitle gives way first, and below 380 px it goes. */}
          <span className="hidden min-w-0 truncate text-xs text-gray-500 min-[380px]:inline dark:text-gray-400">
            Demo: recorded runs
          </span>
          <a
            href={QUICK_START_URL}
            className="ml-auto shrink-0 whitespace-nowrap rounded-md border border-gray-300 px-2 py-1 text-sm hover:bg-gray-100 sm:px-3 dark:border-gray-700 dark:hover:bg-gray-800"
          >
            Run your own
          </a>
        </div>
      </header>
      <main className="mx-auto w-full max-w-[1600px] flex-1 px-4 py-4">
        <Outlet />
      </main>
    </div>
  );
}
