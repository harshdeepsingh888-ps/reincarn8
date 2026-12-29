import type { ComponentType } from "react";
import { Navigate, useParams } from "react-router";

import type { SignedInAccess } from "../../connection/access";
import { useSignedIn } from "../../connection/ConnectionProvider";
import { LIST_PATH } from "../../lib/list-path";
import { PATHS } from "../../lib/paths";
import { isFor, WORKSPACE_SECTIONS } from "../../lib/sections";
import { NotFoundPage } from "../NotFoundPage";
import { AccountSection } from "./AccountSection";
import { AlertsSection } from "./AlertsSection";
import { KeysSection } from "./KeysSection";
import { PeopleSection } from "./PeopleSection";
import { SharedRunsSection } from "./SharedRunsSection";
import { UsageSection } from "./UsageSection";
import { WorkspaceSection } from "./WorkspaceSection";

const PAGES: Readonly<Record<string, ComponentType<{ person: SignedInAccess }>>> = {
  [PATHS.keys]: KeysSection,
  [PATHS.people]: PeopleSection,
  [PATHS.usage]: UsageSection,
  [PATHS.alerts]: AlertsSection,
  [PATHS.sharedRuns]: SharedRunsSection,
  [PATHS.workspace]: WorkspaceSection,
  [PATHS.account]: AccountSection,
};

/** What a signed-in person can change: a project's keys, who else is here, what is recorded and kept, what they are told about, what is shared, their workspaces and their own account. */
export function SettingsPage() {
  const person = useSignedIn();
  const path = `${PATHS.settings}/${useParams().section}`;
  if (person === null) {
    // An API key has no account, and can't make keys.
    return <Navigate to={LIST_PATH} replace />;
  }
  const Page = Object.hasOwn(PAGES, path) ? PAGES[path] : undefined;
  if (Page === undefined) {
    return <NotFoundPage />;
  }
  if (WORKSPACE_SECTIONS.some((section) => section.path === path && !isFor(section, person))) {
    return <Navigate to={PATHS.keys} replace />;
  }
  return (
    <div className="flex max-w-[1040px] flex-col gap-6 pb-12">
      <Page person={person} />
    </div>
  );
}
