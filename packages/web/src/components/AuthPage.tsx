import { useEffect, useRef, type ReactNode } from "react";
import { Link } from "react-router";

import { LIST_PATH } from "../lib/list-path";
import { usePageTitle } from "../lib/page-title";
import { SITE_URL } from "../lib/site";
import { Cassette, type CassetteProps } from "./Cassette";
import { Logo, logoLinkClass } from "./PageHeader";
import { ThemeButton } from "./ThemeButton";

interface AuthPageProps {
  title: string;
  lead: ReactNode;
  /** The cassette beside the form, where there is room for it: decoration, so nothing is on it alone. */
  tape: Pick<CassetteProps, "lines" | "print">;
  children: ReactNode;
}

/** The frame of the pages before the runs: making an account, signing in and what goes wrong with either. */
export function AuthPage({ title, lead, tape, children }: AuthPageProps) {
  usePageTitle(title);
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    // Without a first field to take it. The link that led here is gone, and with it the focus.
    if (document.activeElement === null || document.activeElement === document.body) {
      headingRef.current?.focus({ preventScroll: true });
    }
  }, []);

  return (
    // The tape's stripes come down from above the page.
    <div className="min-h-screen overflow-hidden">
      <header className="relative z-10 mx-auto flex h-16 max-w-[1104px] items-center justify-between px-4 lg:h-[72px] lg:px-12">
        <Link to={LIST_PATH} className={logoLinkClass}>
          <Logo />
        </Link>
        <div className="flex items-center gap-4">
          <a href={SITE_URL} className={`${helpLinkClass} text-[15px]`}>
            About <span className="max-sm:hidden">Reincarn8</span>
          </a>
          <ThemeButton />
        </div>
      </header>
      <div aria-hidden="true" className="stripes lg:hidden" />
      <main className="mx-auto flex max-w-[1104px] items-start justify-between gap-[120px] px-4 pt-8 pb-10 max-lg:justify-center lg:px-12 lg:pt-14 lg:pb-16">
        <div className="flex w-full max-w-[400px] flex-col gap-5">
          <div className="flex flex-col gap-2">
            <h1 ref={headingRef} tabIndex={-1} className="text-[34px] outline-none lg:text-[42px]">
              {title}
            </h1>
            <p className="text-gray-600 dark:text-gray-400">{lead}</p>
          </div>
          {children}
        </div>
        <div className="mt-9 w-[540px] shrink max-lg:hidden">
          <Cassette {...tape} mark={`${import.meta.env.BASE_URL}mark-216.webp`} />
        </div>
      </main>
    </div>
  );
}

/** Text with a link in it, in these pages' lines of help. */
export const helpLinkClass = "font-semibold text-gray-900 underline underline-offset-[3px] dark:text-gray-100";
