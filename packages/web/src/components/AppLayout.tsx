import { useRef } from "react";
import { Link, Outlet, useLocation } from "react-router";

import { useConnection, useSignedIn } from "../connection/ConnectionProvider";
import { useFocusAfterNavigation } from "../lib/focus";
import { LIST_PATH } from "../lib/list-path";
import { PATHS } from "../lib/paths";
import { AccountMenu } from "./AccountMenu";
import { Logo, logoLinkClass, PageHeader } from "./PageHeader";
import { ProjectPicker } from "./ProjectPicker";
import { ThemeButton } from "./ThemeButton";

export function AppLayout() {
  const { connection, disconnect } = useConnection();
  const person = useSignedIn();
  const pageRef = useRef<HTMLElement>(null);
  useFocusAfterNavigation(pageRef);

  return (
    <div className="flex min-h-screen flex-col">
      <PageHeader>
        <Link to={LIST_PATH} className={logoLinkClass}>
          <Logo />
        </Link>
        {person !== null ? (
          <>
            <MainNav className="ml-2 hidden gap-6 md:flex" signedIn />
            <div className="ml-auto flex items-center gap-2 sm:gap-3.5">
              <ProjectPicker access={person} className="hidden lg:flex" />
              <ThemeButton />
              <AccountMenu access={person} />
            </div>
          </>
        ) : (
          <>
            <MainNav className="ml-2 hidden gap-6 md:flex" />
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
      {/* On a phone they are under the bar, which stays over the page, so that it takes no more of the screen. */}
      <MainNav className="flex gap-6 px-4 md:hidden" signedIn={person !== null} />
      <main ref={pageRef} className="mx-auto w-full max-w-[1600px] flex-1 px-4 py-4 outline-none">
        <Outlet />
      </main>
    </div>
  );
}

/** The parts of the viewer. Settings are those of an account, so not for someone who only has a key. */
function MainNav({ className, signedIn = false }: { className: string; signedIn?: boolean }) {
  const { pathname } = useLocation();
  const inSettings = pathname.startsWith(PATHS.settings);
  const inTrends = pathname === PATHS.trends;
  const inTests = pathname.startsWith(PATHS.tests);
  return (
    <nav aria-label="Main" className={className}>
      <MainNavLink to={LIST_PATH} current={!inSettings && !inTrends && !inTests}>
        Traces
      </MainNavLink>
      <MainNavLink to={PATHS.trends} current={inTrends}>
        Trends
      </MainNavLink>
      <MainNavLink to={PATHS.tests} current={inTests}>
        Tests
      </MainNavLink>
      {signedIn && (
        <MainNavLink to={PATHS.keys} current={inSettings}>
          Settings
        </MainNavLink>
      )}
    </nav>
  );
}

function MainNavLink({ to, current, children }: { to: string; current: boolean; children: string }) {
  return (
    <Link
      to={to}
      aria-current={current ? "page" : undefined}
      className={`flex h-11 items-center border-b-[3px] text-[15px] font-semibold ${
        current ? "border-ink dark:border-paper" : "border-transparent hover:border-gray-300 dark:hover:border-gray-700"
      }`}
    >
      {children}
    </Link>
  );
}
