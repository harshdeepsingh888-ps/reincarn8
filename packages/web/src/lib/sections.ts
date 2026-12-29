import type { SignedInAccess } from "../connection/access";
import { PATHS } from "./paths";

export type IconName = "traces" | "trends" | "tests" | "keys" | "alerts" | "shared" | "usage" | "people" | "settings";

export interface Section {
  path: string;
  name: string;
  icon: IconName;
  /** Who has it; without one, everyone who is signed in. */
  isFor?(person: SignedInAccess): boolean;
}

/** What an agent of the project did. An API key is enough to see them. */
export const RUN_SECTIONS: readonly Section[] = [
  { path: "/", name: "Traces", icon: "traces" },
  { path: PATHS.trends, name: "Trends", icon: "trends" },
  { path: PATHS.tests, name: "Tests", icon: "tests" },
];

/** What else belongs to one project, for someone with an account. */
export const PROJECT_SECTIONS: readonly Section[] = [{ path: PATHS.keys, name: "API keys", icon: "keys" }];

/** What the projects of a workspace share. */
export const WORKSPACE_SECTIONS: readonly Section[] = [
  { path: PATHS.alerts, name: "Alerts", icon: "alerts" },
  { path: PATHS.sharedRuns, name: "Shared runs", icon: "shared" },
  { path: PATHS.usage, name: "Usage", icon: "usage" },
  { path: PATHS.people, name: "People", icon: "people", isFor: ({ workspace }) => workspace.role === "owner" },
  // A server that signs people in with a password has one workspace, and it is the server's.
  { path: PATHS.workspace, name: "Settings", icon: "settings", isFor: ({ github }) => github !== null },
];

export const isFor = (section: Section, person: SignedInAccess): boolean => section.isFor?.(person) !== false;
