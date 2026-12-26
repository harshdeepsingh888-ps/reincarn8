import type { FetchLike } from "./client";

/**
 * The server's /api routes: accounts, who is signed in, projects and keys.
 * A person's session is the credential, in a cookie no script can read, so
 * these calls go to the page's own origin and carry no key.
 */

export interface User {
  id: string;
  name: string;
  email: string;
  role: "owner" | "member";
}

export interface Project {
  id: string;
  name: string;
  /** When its newest run started; null while it has none. */
  lastRunAt: string | null;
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
  projects(): Promise<Project[]>;
  makeProject(name: string): Promise<Project>;
  /** A new API key for a project: the only time the server shows it. */
  makeKey(projectId: string, name: string): Promise<string>;
  /** The project a run is in; null when none on this server has it. */
  projectOfTrace(traceId: string): Promise<string | null>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUser(value: unknown): value is User {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.email === "string" &&
    (value.role === "owner" || value.role === "member")
  );
}

function isProject(value: unknown): value is Project {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    (value.lastRunAt === null || typeof value.lastRunAt === "string")
  );
}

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

export function createAccountApi(
  origin: string,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): AccountApi {
  async function call(method: "GET" | "POST", route: string, form?: object): Promise<unknown> {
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
      throw errorFrom(response.status, body);
    }
    return body;
  }

  /** The part of an answer called `name`, once `check` says it is what it should be. */
  async function part<T>(answer: Promise<unknown>, name: string, check: (value: unknown) => value is T): Promise<T> {
    const body = await answer;
    const value = isObject(body) ? body[name] : undefined;
    if (!check(value)) {
      throw new AccountError("The server did not answer like a Reincarn8 server.", 200, {}, false);
    }
    return value;
  }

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
    signIn: (form) => part(call("POST", "/sign-in", form), "user", isUser),
    async signOut() {
      await call("POST", "/sign-out");
    },
    resetWorks: (token) =>
      part(call("POST", "/reset/check", { token }), "works", (value) => typeof value === "boolean"),
    reset: (form) => part(call("POST", "/reset", form), "user", isUser),
    invitedBy: (token) =>
      part(call("POST", "/join/check", { token }), "invitedBy", (value) => value === null || typeof value === "string"),
    join: (form) => part(call("POST", "/join", form), "user", isUser),
    projects: () =>
      part(call("GET", "/projects"), "projects", (value): value is Project[] => Array.isArray(value) && value.every(isProject)),
    makeProject: (name) => part(call("POST", "/projects", { name }), "project", isProject),
    makeKey: (projectId, name) =>
      part(call("POST", `/projects/${encodeURIComponent(projectId)}/keys`, { name }), "key", isString),
    async projectOfTrace(traceId) {
      try {
        return await part(call("GET", `/traces/${encodeURIComponent(traceId)}`), "projectId", isString);
      } catch (error) {
        if (error instanceof AccountError && error.status === 404) {
          return null;
        }
        throw error;
      }
    },
  };
}
