import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";

import { isWholeServer, type SignedInAccess } from "../connection/access";
import { useConnection } from "../connection/ConnectionProvider";
import { firstName } from "../lib/label-name";
import { PATHS } from "../lib/paths";

/** Who is signed in, their account, and the way out: over the foot of the menu, or in it where the menu is behind a key. */
export function AccountMenu({ access }: { access: SignedInAccess }) {
  const { signOut } = useConnection();
  const [open, setOpen] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const { user, workspace } = access;
  const name = firstName(user.name);
  const place = isWholeServer(access) ? "This server" : workspace.name;

  useEffect(() => {
    if (!open) {
      return;
    }
    // Once the click is done: in the menu behind a key, closing makes the lines over it move, away from the finger on one of them.
    const onClick = (event: MouseEvent) => {
      const { target } = event;
      // Not for what the menu itself opened over the page, a dialog.
      if (target instanceof Element && !menuRef.current?.contains(target) && target.closest('[role="presentation"]') === null) {
        setOpen(false);
      }
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [open]);

  return (
    <div
      ref={menuRef}
      className="relative shrink-0 max-lg:border-t max-lg:border-gray-200 max-lg:pt-3 max-lg:dark:border-gray-800"
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          setOpen(false);
          buttonRef.current?.focus();
        }
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        aria-label={`${name}, your account`}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          setOpen(!open);
          setProblem(null);
        }}
        title={user.name}
        className="navlink py-1.5"
      >
        <span aria-hidden="true" className="flex size-8 flex-none items-center justify-center rounded-full bg-ink text-sm font-bold text-paper uppercase dark:bg-gray-700">
          {[...name][0]}
        </span>
        <span className="word flex min-w-0 flex-1 flex-col text-left leading-tight">
          <span className="truncate font-semibold">{name}</span>
          <span className="truncate text-xs font-normal text-gray-600 dark:text-gray-400">{place}</span>
        </span>
        <svg viewBox="0 0 16 16" aria-hidden="true" className="size-4 flex-none fill-current rail:hidden">
          <path d="M4.5 6.5 8 3l3.5 3.5zM4.5 9.5 8 13l3.5-3.5z" />
        </svg>
      </button>
      {open && (
        <div
          id={panelId}
          className="flex flex-col bg-white p-1.5 text-[15px] lg:absolute lg:bottom-full lg:left-0 lg:z-30 lg:mb-1.5 lg:w-max lg:max-w-88 lg:min-w-64 lg:rounded-lg lg:border lg:border-gray-500 max-lg:px-0 dark:bg-gray-950"
        >
          <div className="mb-1.5 border-b border-gray-200 px-3 pt-1.5 pb-3 text-sm text-gray-600 dark:border-gray-800 dark:text-gray-400">
            <div className="font-semibold [overflow-wrap:anywhere] text-gray-900 dark:text-gray-100">{user.name}</div>
            <div className="[overflow-wrap:anywhere]">{user.email}</div>
            <div className="[overflow-wrap:anywhere]">
              {workspace.role === "owner" ? "Owner" : "Member"} of {isWholeServer(access) ? "this server" : workspace.name}
            </div>
          </div>
          <Link
            to={PATHS.account}
            onClick={() => setOpen(false)}
            className="navlink"
          >
            Your account
          </Link>
          <button
            type="button"
            className="navlink"
            onClick={() => void signOut().catch(() => setProblem("Could not reach the server, so you are still signed in."))}
          >
            Sign out
          </button>
          {problem !== null && (
            <p role="alert" className="px-3 py-1.5 text-sm font-semibold text-red-700 dark:text-red-300">
              {problem}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
