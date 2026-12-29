import { AccountError, type AccountApi, type Project, type Session, type User, type Workspace } from "../api/account";
import { loadProjectId, type KeyValueStorage } from "./storage";

/** Who is signed in to the server this page is from. */
export type Access =
  /** Not known yet: the server is asked once a page needs to know. */
  | { state: "checking" }
  | { state: "failed"; message: string }
  /** This server has no accounts, such as Vite's dev server alone: only an API key connects. */
  | { state: "keys-only" }
  /** `setupNeeded`: nobody has an account yet, so the first visit makes the owner's. */
  | SignedOutAccess
  | SignedInAccess;

export interface SignedOutAccess extends Pick<Session, "setupNeeded" | "github"> {
  state: "signed-out";
}

export interface SignedInAccess extends Pick<Session, "github"> {
  state: "signed-in";
  user: User;
  /** Those the person is in, their own first. At least one. */
  workspaces: Workspace[];
  /** Every project in them, by name. At least one. */
  projects: Project[];
  /** The one the pages show. */
  project: Project;
  /** The one that project is in. */
  workspace: Workspace;
}

/** Whether the person's workspace is all of this server, so that the pages need not name it. */
export function isWholeServer({ github, workspaces }: SignedInAccess): boolean {
  return github === null && workspaces.length === 1;
}

/** Shows a project; undefined when its workspace is not among the person's. */
export function showing(
  { user, github }: Pick<SignedInAccess, "user" | "github">,
  { workspaces, projects }: Pick<SignedInAccess, "workspaces" | "projects">,
  project: Project,
): SignedInAccess | undefined {
  const workspace = workspaces.find(({ id }) => id === project.workspaceId);
  return workspace === undefined ? undefined : { state: "signed-in", user, github, workspaces, projects, project, workspace };
}

/** The project looked at last in this browser, else the one with the newest run, else the first. */
export function pickProject(projects: readonly Project[], lastId: string | null): Project | undefined {
  return (
    projects.find(({ id }) => id === lastId) ??
    projects
      .filter((project) => project.lastRunAt !== null)
      .sort((a, b) => Date.parse(b.lastRunAt ?? "") - Date.parse(a.lastRunAt ?? ""))[0] ??
    projects[0]
  );
}

export async function signedInAs(
  who: Pick<SignedInAccess, "user" | "github">,
  api: AccountApi,
  storage: KeyValueStorage | null,
): Promise<SignedInAccess> {
  const theirs = await api.workspaces();
  const project = pickProject(theirs.projects, loadProjectId(storage));
  const access = project === undefined ? undefined : showing(who, theirs, project);
  if (access === undefined) {
    throw new AccountError("This server has no project yet. Restart it, then try again.", null);
  }
  return access;
}

/** Asks the server who is signed in. A failed call is an answer too. */
export async function askAccess(api: AccountApi, storage: KeyValueStorage | null): Promise<Access> {
  let session: Session | undefined;
  try {
    session = await api.session();
    const { user, setupNeeded, github } = session;
    return user === null ? { state: "signed-out", setupNeeded, github } : await signedInAs({ user, github }, api, storage);
  } catch (error) {
    if (!(error instanceof AccountError)) {
      throw error;
    }
    if (error.status === 401 && session !== undefined) {
      // It ended between the two calls.
      return { state: "signed-out", setupNeeded: false, github: session.github };
    }
    // No such route, or a page where its answer should be.
    if (error.status === 404 || (error.status === 200 && !error.fromApi)) {
      return { state: "keys-only" };
    }
    return { state: "failed", message: error.message };
  }
}
