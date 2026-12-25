import { useRef } from "react";
import { Outlet, useLocation } from "react-router";

import { useFocusAfterNavigation } from "../lib/focus";
import { DemoBanner } from "./DemoBanner";
import { DemoIntro } from "./DemoIntro";
import { demoAssetUrl } from "./demo-links";
import { LIST_PATH } from "./list-path";

/**
 * The demo's AppLayout (the demo build swaps it in, see vite.config.ts): the
 * banner over every page, no server to disconnect from, and over the list
 * of runs what to open first. The logo goes to the landing page, which is not
 * part of this app: a plain link, which loads it.
 */
export function AppLayout() {
  const { pathname } = useLocation();
  const pageRef = useRef<HTMLElement>(null);
  useFocusAfterNavigation(pageRef);
  return (
    <div className="flex min-h-screen flex-col">
      <DemoBanner />
      <header className="sticky top-0 z-20 border-b border-gray-200 bg-white/95 backdrop-blur dark:border-gray-800 dark:bg-gray-950/95">
        <div className="mx-auto flex h-12 max-w-[1600px] items-center gap-4 px-4">
          <a href={import.meta.env.BASE_URL} className="flex shrink-0 items-center gap-2 font-semibold">
            <img src={demoAssetUrl("favicon.svg")} alt="" className="h-5 w-5" />
            Reincarn8
          </a>
        </div>
      </header>
      <main ref={pageRef} className="mx-auto w-full max-w-[1600px] flex-1 px-4 py-4 outline-none">
        {pathname === LIST_PATH && <DemoIntro />}
        <Outlet />
      </main>
    </div>
  );
}
