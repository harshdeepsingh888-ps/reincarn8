import type { FetchLike } from "./client";

/**
 * The server's /api routes: accounts, who is signed in, workspaces, projects and keys.
 * A person's session is the credential, in a cookie no script can read, so
 * these calls go to the page's own origin and carry no key.
 */

export interface User {
  id: string;
  name: string;
  email: string;
}

/** What keeps one team's projects and people apart from another's. A server a team runs for itself has one. */
export interface Workspace {
  id: string;
  name: string;
  /** What the person signed in is in it. */
  role: "owner" | "member";
}

export interface Project {
  id: string;
  workspaceId: string;
  name: string;
  /** When its newest run started; null while it has none. */
  lastRunAt: string | null;
}

/** An API key in a project's list. The key itself is shown once, when it is made. */
export interface ListedKey {
  id: string;
  /** Null when it was made without one. */
  name: string | null;
  /** The key's first characters. */
  prefix: string;
  /** Who made it; null when the server or a command did. */
  madeBy: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  /** Whether the person signed in may revoke it: the workspace's owner any key, a member their own. */
  canRevoke: boolean;
}

/** Someone in a workspace, for its owner. */
export interface Person extends User {
  role: Workspace["role"];
  /** Null for someone who never came back. */
  lastSeenAt: string | null;
  /** How many API keys they made for it that work. */
  keys: number;
}

/** An invite nobody has used yet. Its link was shown once. */
export interface Invite {
  id: string;
  createdAt: string;
  expiresAt: string;
}

/** The other browsers signed in to an account. */
export interface OtherSessions {
  count: number;
  lastUsedAt: string | null;
}

/** A failed call. The message is for a person to read: the server's own, where it sent one. */
export class AccountError extends Error {
  constructor(
    message: string,
    /** The HTTP status; null when the server could not be reached. */
    readonly status: number | null,
    /** What is wrong with each field of the form that was sent. */
    readonly fields: Readonly<Record<string, string>> = {},
    /** Whether the answer was this API's: a server from before accounts, or the dev server, sends something else. */
    readonly fromApi = true,
  ) {
    super(message);
    this.name = "AccountError";
  }
}

export interface AccountApi {
  session(): Promise<{ user: User | null; setupNeeded: boolean }>;
  setup(form: { code: string; name: string; email: string; password: string }): Promise<User>;
  signIn(form: { email: string; password: string }): Promise<User>;
  signOut(): Promise<void>;
  /** Whether a reset link still works. */
  resetWorks(token: string): Promise<boolean>;
  reset(form: { token: string; password: string }): Promise<User>;
  /** Who sent an invite; null when it no longer works. */
  invitedBy(token: string): Promise<string | null>;
  join(form: { token: string; name: string; email: string; password: string }): Promise<User>;
  /** The person's workspaces, and every project in them. */
  workspaces(): Promise<{ workspaces: Workspace[]; projects: Project[] }>;
  makeProject(workspaceId: string, name: string): Promise<Project>;
  /** A new API key for a project: the only time the server shows it. */
  makeKey(projectId: string, name: string): Promise<string>;
  /** A project's keys that work, newest first. */
  keys(projectId: string): Promise<ListedKey[]>;
  revokeKey(keyId: string): Promise<void>;
  /** The project a run is in; null when none of the person's has it. */
  projectOfTrace(traceId: string): Promise<string | null>;
  otherSessions(): Promise<OtherSessions>;
  updateAccount(form: { name: string; email: string }): Promise<User>;
  /** Signs every other browser of the account out. */
  changePassword(form: { currentPassword: string; newPassword: string }): Promise<void>;
  signOutEverywhere(): Promise<void>;
  /** For the workspace's owner, as are the four below. */
  people(workspaceId: string): Promise<{ people: Person[]; invites: Invite[] }>;
  /** The keys they made keep working, unless revokeKeys. */
  removePerson(workspaceId: string, personId: string, options: { revokeKeys: boolean }): Promise<void>;
  /** The token of a link that lets a member choose a new password: the only time the server shows it. */
  makeResetLink(workspaceId: string, personId: string): Promise<string>;
  /** The token of a link that lets one person make an account: the only time the server shows it. */
  invite(workspaceId: string): Promise<string>;
  cancelInvite(workspaceId: string, inviteId: string): Promise<void>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUser(value: unknown): value is User {
  return isObject(value) && typeof value.id === "string" && typeof value.name === "string" && typeof value.email === "string";
}

const isRole = (value: unknown): value is Workspace["role"] => value === "owner" || value === "member";

function isWorkspace(value: unknown): value is Workspace {
  return isObject(value) && typeof value.id === "string" && typeof value.name === "string" && isRole(value.role);
}

function isProject(value: unknown): value is Project {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    typeof value.workspaceId === "string" &&
    typeof value.name === "string" &&
    (value.lastRunAt === null || typeof value.lastRunAt === "string")
  );
}

const isTimeOrNull = (value: unknown): value is string | null => value === null || typeof value === "string";

function isListedKey(value: unknown): value is ListedKey {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    (value.name === null || typeof value.name === "string") &&
    typeof value.prefix === "string" &&
    (value.madeBy === null || typeof value.madeBy === "string") &&
    typeof value.createdAt === "string" &&
    isTimeOrNull(value.lastUsedAt) &&
    typeof value.canRevoke === "boolean"
  );
}

function isPerson(value: unknown): value is Person {
  const { role, lastSeenAt, keys } = value as Partial<Person>;
  return isUser(value) && isRole(role) && isTimeOrNull(lastSeenAt) && typeof keys === "number";
}

function isInvite(value: unknown): value is Invite {
  return isObject(value) && typeof value.id === "string" && typeof value.createdAt === "string" && typeof value.expiresAt === "string";
}

function isOtherSessions(value: unknown): value is OtherSessions {
  return isObject(value) && typeof value.count === "number" && isTimeOrNull(value.lastUsedAt);
}

const listOf =
  <T>(check: (value: unknown) => value is T) =>
  (value: unknown): value is T[] =>
    Array.isArray(value) && value.every(check);

/** The error a response holds, in the API's shape: {error: {message, details}}. */
function errorFrom(status: number, body: unknown): AccountError {
  const error = isObject(body) ? body.error : undefined;
  if (!isObject(error) || typeof error.message !== "string") {
    return new AccountError(`The server answered HTTP ${status}.`, status, {}, false);
  }
  const fields: Record<string, string> = {};
  for (const detail of Array.isArray(error.details) ? error.details : []) {
    if (isObject(detail) && typeof detail.field === "string" && typeof detail.message === "string") {
      fields[detail.field] = detail.message;
    }
  }
  return new AccountError(error.message, status, fields);
}

/** Its 401 is about what was typed, not about a session that ended. */
const SIGNS_IN = "/sign-in";

export function createAccountApi(
  origin: string,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
  /** When a call finds that the person's session has ended, before it fails. */
  onSignedOut: () => void = () => {},
): AccountApi {
  async function call(method: "GET" | "POST" | "PATCH" | "DELETE", route: string, form?: object): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchImpl(`${origin}/api${route}`, {
        method,
        headers: { Accept: "application/json", ...(form === undefined ? {} : { "Content-Type": "application/json" }) },
        body: form === undefined ? undefined : JSON.stringify(form),
        credentials: "same-origin",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
    } catch {
      throw new AccountError("Could not reach the server. Check that it is running, then try again.", null);
    }
    if (response.status === 204) {
      return null;
    }
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const error = errorFrom(response.status, body);
      if (error.status === 401 && route !== SIGNS_IN) {
        onSignedOut();
      }
      throw error;
    }
    return body;
  }

  /** The part of an answer called `name`, once `check` says it is what it should be. */
  async function part<T>(answer: Promise<unknown>, name: string, check: (value: unknown) => value is T): Promise<T> {
    return partOf(await answer, name, check);
  }

  function partOf<T>(body: unknown, name: string, check: (value: unknown) => value is T): T {
    const value = isObject(body) ? body[name] : undefined;
    if (!check(value)) {
      throw new AccountError("The server did not answer like a Reincarn8 server.", 200, {}, false);
    }
    return value;
  }

  const inPath = encodeURIComponent;

  const inWorkspace = (workspaceId: string, route: string) => `/workspaces/${inPath(workspaceId)}${route}`;

  const isString = (value: unknown): value is string => typeof value === "string";

  return {
    async session() {
      const body = await call("GET", "/session");
      if (!isObject(body) || typeof body.setupNeeded !== "boolean" || !(body.user === null || isUser(body.user))) {
        throw new AccountError("This server has no accounts.", 200, {}, false);
      }
      return { user: body.user, setupNeeded: body.setupNeeded };
    },
    setup: (form) => part(call("POST", "/setup", form), "user", isUser),
    signIn: (form) => part(call("POST", SIGNS_IN, form), "user", isUser),
    async signOut() {
      await call("POST", "/sign-out");
    },
    resetWorks: (token) =>
      part(call("POST", "/reset/check", { token }), "works", (value) => typeof value === "boolean"),
    reset: (form) => part(call("POST", "/reset", form), "user", isUser),
    invitedBy: (token) =>
      part(call("POST", "/join/check", { token }), "invitedBy", (value) => value === null || typeof value === "string"),
    join: (form) => part(call("POST", "/join", form), "user", isUser),
    async workspaces() {
      const body = await call("GET", "/workspaces");
      return { workspaces: partOf(body, "workspaces", listOf(isWorkspace)), projects: partOf(body, "projects", listOf(isProject)) };
    },
    makeProject: (workspaceId, name) => part(call("POST", inWorkspace(workspaceId, "/projects"), { name }), "project", isProject),
    makeKey: (projectId, name) =>
      part(call("POST", `/projects/${inPath(projectId)}/keys`, { name }), "key", isString),
    keys: (projectId) => part(call("GET", `/projects/${inPath(projectId)}/keys`), "keys", listOf(isListedKey)),
    async revokeKey(keyId) {
      await call("DELETE", `/keys/${inPath(keyId)}`);
    },
    async projectOfTrace(traceId) {
      try {
        return await part(call("GET", `/traces/${inPath(traceId)}`), "projectId", isString);
      } catch (error) {
        if (error instanceof AccountError && error.status === 404) {
          return null;
        }
        throw error;
      }
    },
    otherSessions: () => part(call("GET", "/account"), "otherSessions", isOtherSessions),
    updateAccount: (form) => part(call("PATCH", "/account", form), "user", isUser),
    async changePassword(form) {
      await call("POST", "/account/password", form);
    },
    async signOutEverywhere() {
      await call("POST", "/sign-out-everywhere");
    },
    async people(workspaceId) {
      const body = await call("GET", inWorkspace(workspaceId, "/people"));
      return { people: partOf(body, "people", listOf(isPerson)), invites: partOf(body, "invites", listOf(isInvite)) };
    },
    async removePerson(workspaceId, personId, { revokeKeys }) {
      await call("DELETE", `${inWorkspace(workspaceId, "/people")}/${inPath(personId)}${revokeKeys ? "?revokeKeys=true" : ""}`);
    },
    makeResetLink: (workspaceId, personId) =>
      part(call("POST", `${inWorkspace(workspaceId, "/people")}/${inPath(personId)}/reset-link`), "token", isString),
    invite: (workspaceId) => part(call("POST", inWorkspace(workspaceId, "/invites")), "token", isString),
    async cancelInvite(workspaceId, inviteId) {
      await call("DELETE", `${inWorkspace(workspaceId, "/invites")}/${inPath(inviteId)}`);
    },
  };
}
