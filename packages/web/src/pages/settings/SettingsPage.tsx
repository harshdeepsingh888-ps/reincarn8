import type { ComponentType } from "react";
import { Link, Navigate, useParams } from "react-router";

import type { SignedInAccess } from "../../connection/access";
import { useSignedIn } from "../../connection/ConnectionProvider";
import { LIST_PATH } from "../../lib/list-path";
import { PATHS } from "../../lib/paths";
import { NotFoundPage } from "../NotFoundPage";
import { AccountSection } from "./AccountSection";
import { KeysSection } from "./KeysSection";
import { PeopleSection } from "./PeopleSection";

interface Section {
  path: string;
  name: string;
  ownerOnly?: boolean;
  Shown: ComponentType<{ person: SignedInAccess }>;
}

const SECTIONS: readonly Section[] = [
  { path: PATHS.keys, name: "API keys", Shown: KeysSection },
  { path: PATHS.people, name: "People", ownerOnly: true, Shown: PeopleSection },
  { path: PATHS.account, name: "Your account", Shown: AccountSection },
];

/** What a signed-in person can change: a project's keys, who else is here, and their own account. */
export function SettingsPage() {
  const person = useSignedIn();
  const path = `${PATHS.settings}/${useParams().section}`;
  if (person === null) {
    // An API key has no account, and can't make keys.
    return <Navigate to={LIST_PATH} replace />;
  }
  const section = SECTIONS.find((candidate) => candidate.path === path);
  if (section === undefined) {
    return <NotFoundPage />;
  }
  if (section.ownerOnly && person.workspace.role !== "owner") {
    return <Navigate to={PATHS.keys} replace />;
  }
  return (
    <div className="mx-auto flex max-w-[1184px] flex-col gap-6 pb-12 md:flex-row md:gap-14 md:pt-4">
      <nav aria-label="Settings" className="flex flex-wrap gap-1 max-md:-mx-2 md:w-[180px] md:flex-none md:flex-col">
        {SECTIONS.filter(({ ownerOnly }) => !ownerOnly || person.workspace.role === "owner").map(({ path: to, name }) => (
          <Link
            key={to}
            to={to}
            aria-current={to === path ? "page" : undefined}
            className={`flex min-h-11 items-center rounded-md px-3 text-[15px] whitespace-nowrap ${
              to === path ? "bg-indigo-100 font-bold dark:bg-gray-800" : "hover:bg-gray-50 dark:hover:bg-gray-900"
            }`}
          >
            {name}
          </Link>
        ))}
      </nav>
      <div className="flex min-w-0 flex-1 flex-col gap-6">
        <section.Shown person={person} />
      </div>
    </div>
  );
}
