import { useRef } from "react";
import { Outlet } from "react-router";

import { useFocusAfterNavigation } from "../lib/focus";
import { AppHeader } from "./AppHeader";

/** Every page of the runs and of an account: the menu, and the page beside it, or under it on a narrow screen. */
export function AppLayout() {
  const pageRef = useRef<HTMLElement>(null);
  useFocusAfterNavigation(pageRef);

  return (
    <div className="with-menu min-h-screen lg:grid">
      <div aria-hidden="true" className="stripes fixed inset-x-0 top-0 z-30 max-lg:hidden" />
      <AppHeader />
      <main ref={pageRef} className="w-full max-w-[1600px] min-w-0 px-4 py-4 outline-none lg:px-6 lg:pt-[calc(var(--header)+1rem)] xl:px-8">
        <Outlet />
      </main>
    </div>
  );
}
