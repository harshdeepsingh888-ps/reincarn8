import { useRef } from "react";
import { Link, Outlet } from "react-router";

import { useConnection } from "../connection/ConnectionProvider";
import { useFocusAfterNavigation } from "../lib/focus";
import { LIST_PATH } from "../lib/list-path";
import { AccountMenu } from "./AccountMenu";
import { Logo, logoLinkClass, PageHeader } from "./PageHeader";
import { ProjectPicker } from "./ProjectPicker";
import { ThemeButton } from "./ThemeButton";

export function AppLayout() {
  const { connection, disconnect, access } = useConnection();
  // An API key saved in this browser comes before who is signed in.
  const person = access.state === "signed-in" && connection !== null && "projectId" in connection ? access : null;
  const pageRef = useRef<HTMLElement>(null);
  useFocusAfterNavigation(pageRef);

  return (
    <div className="flex min-h-screen flex-col">
      <PageHeader>
        <Link to={LIST_PATH} className={logoLinkClass}>
          <Logo />
        </Link>
        {person !== null ? (
          <div className="ml-auto flex items-center gap-2 sm:gap-3.5">
            <ProjectPicker access={person} className="hidden md:flex" />
            <ThemeButton />
            <AccountMenu access={person} />
          </div>
        ) : (
          <>
            {/* On a phone there is room for its first letters only, so there it is for screen readers alone. */}
            <span className="relative ml-auto truncate text-xs text-gray-500 dark:text-gray-400" title="Connected server">
              <span className="max-sm:sr-only">{connection?.baseUrl}</span>
            </span>
            <ThemeButton />
            <button type="button" onClick={() => disconnect()} className="key shrink-0">
              Disconnect
            </button>
          </>
        )}
      </PageHeader>
      <main ref={pageRef} className="mx-auto w-full max-w-[1600px] flex-1 px-4 py-4 outline-none">
        <Outlet />
      </main>
    </div>
  );
}
