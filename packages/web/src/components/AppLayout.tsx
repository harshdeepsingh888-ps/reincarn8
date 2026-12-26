import { useRef } from "react";
import { Link, Outlet } from "react-router";

import { useConnection } from "../connection/ConnectionProvider";
import { useFocusAfterNavigation } from "../lib/focus";
import { LIST_PATH } from "../lib/list-path";
import { Logo, logoLinkClass, PageHeader } from "./PageHeader";
import { ThemeButton } from "./ThemeButton";

export function AppLayout() {
  const { connection, disconnect } = useConnection();
  const pageRef = useRef<HTMLElement>(null);
  useFocusAfterNavigation(pageRef);

  return (
    <div className="flex min-h-screen flex-col">
      <PageHeader>
        <Link to={LIST_PATH} className={logoLinkClass}>
          <Logo />
        </Link>
        {/* On a phone there is room for its first letters only, so there it is for screen readers alone. */}
        <span className="relative ml-auto truncate text-xs text-gray-500 dark:text-gray-400" title="Connected server">
          <span className="max-sm:sr-only">{connection?.baseUrl}</span>
        </span>
        <ThemeButton />
        <button type="button" onClick={() => disconnect()} className="key shrink-0">
          Disconnect
        </button>
      </PageHeader>
      <main ref={pageRef} className="mx-auto w-full max-w-[1600px] flex-1 px-4 py-4 outline-none">
        <Outlet />
      </main>
    </div>
  );
}
