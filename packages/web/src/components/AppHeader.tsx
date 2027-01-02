import { useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router";

import { isWholeServer } from "../connection/access";
import { useConnection, useSignedIn } from "../connection/ConnectionProvider";
import { LIST_PATH } from "../lib/list-path";
import { PATHS } from "../lib/paths";
import { isFor, PROJECT_SECTIONS, RUN_SECTIONS, WORKSPACE_SECTIONS, type Section } from "../lib/sections";
import { SITE_URL } from "../lib/site";
import { AccountMenu } from "./AccountMenu";
import { NavIcon } from "./NavIcon";
import { Logo, logoLinkClass } from "./PageHeader";
import { ProjectPicker } from "./ProjectPicker";
import { ThemeButton } from "./ThemeButton";

/**
 * The way to every page, once: beside the page from lg, with only the icons
 * until there is room for the words (`rail`, in look/look.css), and behind the
 * Menu key on anything narrower.
 */
export function AppHeader() {
  const { connection, disconnect } = useConnection();
  const person = useSignedIn();
  const { pathname } = useLocation();
  // Where the menu was opened, so that it is closed on any other page, however one got there.
  const [openAt, setOpenAt] = useState<string | null>(null);
  const open = openAt === pathname;
  const close = () => setOpenAt(null);
  const menuKey = useRef<HTMLButtonElement>(null);

  return (
    <header
      className="sticky top-0 z-20 bg-white lg:flex lg:h-dvh lg:flex-col lg:border-r lg:border-gray-200 lg:bg-gray-50 lg:pt-2.5 dark:bg-gray-950 lg:dark:border-gray-800 lg:dark:bg-gray-900"
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          close();
          menuKey.current?.focus();
        }
      }}
    >
      <div className="flex h-14 flex-none items-center justify-between px-4 rail:justify-center rail:px-0">
        <Link to={LIST_PATH} aria-label="Reincarn8" className={`${logoLinkClass} rail:[&>:last-child]:hidden`}>
          <Logo />
        </Link>
        <button ref={menuKey} type="button" aria-expanded={open} aria-controls="menu" onClick={() => setOpenAt(open ? null : pathname)} className="key lg:hidden">
          {open ? "Close" : "Menu"}
        </button>
      </div>
      <div aria-hidden="true" className="stripes lg:hidden" />
      {open && <div onClick={close} className="fixed inset-x-0 top-[var(--header)] bottom-0 bg-gray-950/50 lg:hidden" />}
      <div
        id="menu"
        className={`${open ? "flex" : "hidden"} min-h-0 flex-1 flex-col gap-4 bg-white px-4 py-4 max-lg:absolute max-lg:inset-x-0 max-lg:max-h-[calc(100dvh-var(--header))] max-lg:overflow-y-auto lg:flex lg:bg-transparent lg:px-3 lg:pt-2 lg:pb-3 short:gap-2.5 short:pt-0.5 short:pb-1.5 dark:bg-gray-950 lg:dark:bg-transparent`}
        onClick={(event) => {
          const link = (event.target as HTMLElement).closest("a");
          if (open && link !== null) {
            // It goes with the menu: the page it leads to takes the focus.
            link.blur();
            close();
          }
        }}
      >
        {person !== null && <ProjectPicker access={person} onDone={close} />}
        <nav aria-label="Main" className="flex flex-col gap-4 short:gap-2 lg:-mx-1 lg:min-h-0 lg:flex-1 lg:[scrollbar-width:thin] lg:overflow-y-auto lg:px-1 lg:py-0.5">
          <Sections of={person === null ? RUN_SECTIONS : [...RUN_SECTIONS, ...PROJECT_SECTIONS]} />
          {person !== null && (
            <Sections name={isWholeServer(person) ? "Server" : "Workspace"} of={WORKSPACE_SECTIONS.filter((section) => isFor(section, person))} />
          )}
        </nav>
        <div className="flex flex-col gap-0.5">
          <Elsewhere to="docs" icon="docs">
            Docs
          </Elsewhere>
          <Elsewhere to="" icon="website">
            Reincarn8 website
          </Elsewhere>
          <ThemeButton className="navlink" />
          {person === null && (
            <button type="button" onClick={() => disconnect()} title="Disconnect" className="navlink">
              <NavIcon name="leave" />
              <span className="word">Disconnect</span>
            </button>
          )}
        </div>
        {person !== null ? (
          <AccountMenu access={person} />
        ) : (
          <p className="truncate px-3 text-xs text-gray-600 rail:sr-only dark:text-gray-400" title="Connected server">
            {connection?.baseUrl}
          </p>
        )}
      </div>
    </header>
  );
}

/** Some of the pages, with what they share over them if it has a name. */
function Sections({ name, of }: { name?: string; of: readonly Section[] }) {
  return (
    <div className="flex flex-col gap-0.5">
      {name !== undefined && (
        <h2 className="px-3 pb-1 font-sans text-xs font-semibold text-gray-600 rail:mx-2 rail:mb-2 rail:h-px rail:overflow-hidden rail:bg-gray-300 rail:p-0 rail:text-transparent dark:text-gray-400 rail:dark:bg-gray-700">
          {name}
        </h2>
      )}
      {of.map((section) => (
        <SectionLink key={section.path} section={section} />
      ))}
    </div>
  );
}

function SectionLink({ section: { path, name, icon } }: { section: Section }) {
  const { pathname } = useLocation();
  const current = path === LIST_PATH ? isOfTraces(pathname) : pathname === path || pathname.startsWith(`${path}/`);
  return (
    <Link to={path} title={name} aria-current={current ? "page" : undefined} className="navlink">
      <NavIcon name={icon} />
      <span className="word">{name}</span>
    </Link>
  );
}

/** The list, a run, two runs compared, and the page before the first run. */
const isOfTraces = (pathname: string) => pathname === LIST_PATH || pathname === PATHS.start || /^\/(traces|diff)(\/|$)/.test(pathname);

/** A page of the website, in a tab of its own: the run on this one stays open. */
function Elsewhere({ to, icon, children }: { to: string; icon: "docs" | "website"; children: string & ReactNode }) {
  return (
    <a href={`${SITE_URL}${to}`} target="_blank" rel="noreferrer" title={children} className="navlink">
      <NavIcon name={icon} />
      <span className="word">{children}</span>
    </a>
  );
}
