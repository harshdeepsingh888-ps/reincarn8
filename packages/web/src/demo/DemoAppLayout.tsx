import { useRef } from "react";
import { Outlet, useLocation } from "react-router";

import { Logo, logoLinkClass, PageHeader } from "../components/PageHeader";
import { ThemeButton } from "../components/ThemeButton";
import { useFocusAfterNavigation } from "../lib/focus";
import { DemoBanner } from "./DemoBanner";
import { DemoIntro } from "./DemoIntro";
import { LIST_PATH } from "./list-path";

/**
 * The demo's AppLayout (the demo build swaps it in, see vite.config.ts): the
 * banner over every page, no server to disconnect from, and over the list
 * of runs what to open first. The logo and Home go to the landing page, which is
 * not part of this app: plain links, which load it.
 */
export function AppLayout() {
  const { pathname } = useLocation();
  const pageRef = useRef<HTMLElement>(null);
  useFocusAfterNavigation(pageRef);
  return (
    <div className="flex min-h-screen flex-col">
      <DemoBanner />
      <PageHeader>
        <a href={import.meta.env.BASE_URL} className={logoLinkClass}>
          <Logo />
        </a>
        <div className="ml-auto flex gap-2 sm:gap-3">
          <a href={import.meta.env.BASE_URL} className="key whitespace-nowrap">
            {/* The narrowest phones have no room for the arrow. */}
            <span className="max-[359px]:hidden">← </span>Home
          </a>
          <ThemeButton />
        </div>
      </PageHeader>
      <main ref={pageRef} className="mx-auto w-full max-w-[1600px] flex-1 px-4 py-4 outline-none">
        {pathname === LIST_PATH && <DemoIntro />}
        <Outlet />
      </main>
    </div>
  );
}
