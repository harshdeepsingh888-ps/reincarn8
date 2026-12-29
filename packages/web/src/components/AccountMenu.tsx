import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";

import { isWholeServer, type SignedInAccess } from "../connection/access";
import { useConnection } from "../connection/ConnectionProvider";
import { firstName } from "../lib/label-name";
import { PATHS } from "../lib/paths";
import { ProjectPicker } from "./ProjectPicker";

/** Who is signed in, their account, and the way out. On a narrow screen the project is chosen here, too. */
export function AccountMenu({ access }: { access: SignedInAccess }) {
  const { signOut } = useConnection();
  const [open, setOpen] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const { user, workspace } = access;
  const name = firstName(user.name);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onPointerDown = (event: PointerEvent) => {
      const { target } = event;
      // Not for what the menu itself opened over the page, a dialog.
      if (target instanceof Element && !menuRef.current?.contains(target) && target.closest('[role="presentation"]') === null) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  return (
    <div
      ref={menuRef}
      className="relative shrink-0"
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
        className="key"
      >
        <span className="max-w-[14vw] truncate sm:max-w-28">{name}</span>
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M3 5.5 8 11l5-5.5z" />
        </svg>
      </button>
      {open && (
        <div
          id={panelId}
          className="absolute top-11 right-0 z-30 flex w-64 flex-col gap-3 rounded-lg border border-gray-500 bg-white p-4 text-[15px] dark:bg-gray-950"
        >
          <div className="text-sm text-gray-600 dark:text-gray-400">
            <div className="font-semibold [overflow-wrap:anywhere] text-gray-900 dark:text-gray-100">{user.name}</div>
            <div className="[overflow-wrap:anywhere]">{user.email}</div>
            <div className="[overflow-wrap:anywhere]">
              {workspace.role === "owner" ? "Owner" : "Member"} of {isWholeServer(access) ? "this server" : workspace.name}
            </div>
          </div>
          <ProjectPicker access={access} className="flex lg:hidden" onDone={() => setOpen(false)} />
          <Link
            to={PATHS.account}
            onClick={() => setOpen(false)}
            className="self-start font-semibold underline underline-offset-[3px]"
          >
            Your account
          </Link>
          <button
            type="button"
            className="self-start font-semibold underline underline-offset-[3px]"
            onClick={() => void signOut().catch(() => setProblem("Could not reach the server, so you are still signed in."))}
          >
            Sign out
          </button>
          {problem !== null && (
            <p role="alert" className="text-sm font-semibold text-red-700 dark:text-red-300">
              {problem}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
