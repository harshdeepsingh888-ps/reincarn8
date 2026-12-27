import type { Invite, ListedKey, OtherSessions, Person, Project, User } from "../api/account";
import type { FetchLike } from "../api/client";
import type { TraceSummary } from "../api/types";
import { fakeFetch, jsonResponse, traceSummary, type FetchCall } from "./helpers";

export const ASHA: User = { id: "u1", name: "Asha Rao", email: "asha@example.com", role: "owner" };
export const DEV: User = { id: "u2", name: "Dev Mehta", email: "dev@example.com", role: "member" };
export const PASSWORD = "a long enough passphrase";
export const NEW_KEY = "at_new_0123456789abcdef";
/** Of an invite or a reset link just made. */
export const NEW_TOKEN = "c7Rk2pXw9QmZ";
export const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";

export function project(name: string, lastRunAt: string | null = null): Project {
  return { id: `p-${name}`, name, lastRunAt };
}

/** The API's error, with what is wrong with each field. */
export function refusal(status: number, message: string, fields: Record<string, string> = {}): Response {
  const details = Object.entries(fields).map(([field, text]) => ({ field, message: text }));
  return jsonResponse({ error: { code: "TEST", message, ...(details.length === 0 ? {} : { details }) } }, status);
}

export interface AccountServer {
  /** Who the browser's cookie says it is. Tests change these as a server's state would. */
  user: User | null;
  setupNeeded: boolean;
  projects: Project[];
  /** Each project's runs, by the project's id. */
  runs: Record<string, TraceSummary[]>;
  /** Each project's API keys, by the project's id. */
  keys: Record<string, ListedKey[]>;
  people: Person[];
  invites: Invite[];
  otherSessions: OtherSessions;
  /** Answers instead of the route, for a test of a refusal: by path. */
  answers: Record<string, (url: URL, init: RequestInit) => Response | Promise<Response>>;
  fetchImpl: FetchLike;
  calls: FetchCall[];
  /** What a form sent to a route, each time. */
  sent(route: string): unknown[];
  /** Every call that changed something, but signing in and out: "DELETE /api/keys/k1". */
  changes(): string[];
}

export function listedKey(name: string | null, overrides: Partial<ListedKey> = {}): ListedKey {
  return {
    id: `k-${name}`,
    name,
    prefix: "at_4fQ9xT2b",
    madeBy: ASHA.name,
    createdAt: "2026-12-20T09:00:00.000Z",
    lastUsedAt: null,
    canRevoke: true,
    ...overrides,
  };
}

/** A server with accounts, as the viewer sees it: /api for people, and /v1 for the runs of the project a request names. */
export function accountServer(state: Partial<Omit<AccountServer, "fetchImpl" | "calls" | "sent" | "changes">> = {}): AccountServer {
  const form = (init: RequestInit) => JSON.parse(typeof init.body === "string" ? init.body : "null") as Record<string, string>;
  const signIn = (user: User, status = 200) => {
    server.user = user;
    server.setupNeeded = false;
    return jsonResponse({ user }, status);
  };
  const done = () => new Response(null, { status: 204 });
  const routes: Parameters<typeof fakeFetch>[0] = {
    "/api/session": () => jsonResponse({ user: server.user, setupNeeded: server.setupNeeded }),
    "/api/setup": (_url, init) => signIn({ ...ASHA, name: form(init).name ?? "" }, 201),
    "/api/sign-in": () => signIn(ASHA),
    "/api/sign-out": () => {
      server.user = null;
      return done();
    },
    "/api/sign-out-everywhere": () => {
      server.user = null;
      return done();
    },
    "/api/account": (_url, init) => {
      if (init.method === "PATCH" && server.user !== null) {
        const { name = "", email = "" } = form(init);
        server.user = { ...server.user, name: name.trim(), email: email.trim().toLowerCase() };
      }
      return jsonResponse({ user: server.user, otherSessions: server.otherSessions });
    },
    "/api/account/password": () => {
      server.otherSessions = { count: 0, lastUsedAt: null };
      return done();
    },
    "/api/people": () => jsonResponse({ people: server.people, invites: server.invites }),
    "/api/invites": () => {
      server.invites.push({ id: "i-new", createdAt: new Date().toISOString(), expiresAt: "2027-01-02T12:00:00.000Z" });
      return jsonResponse({ token: NEW_TOKEN, expiresAt: "2027-01-02T12:00:00.000Z" }, 201);
    },
    "/api/join/check": () => jsonResponse({ invitedBy: "Asha Rao" }),
    "/api/join": () => signIn(DEV, 201),
    "/api/reset/check": () => jsonResponse({ works: true }),
    "/api/reset": () => signIn(ASHA),
    "/api/projects": (_url, init) => {
      if (init.method === "POST") {
        const made = project(form(init).name ?? "");
        server.projects.push(made);
        return jsonResponse({ project: made }, 201);
      }
      return jsonResponse({ projects: server.projects });
    },
    [`/api/traces/${TRACE_ID}`]: () => {
      const found = Object.entries(server.runs).find(([, runs]) => runs.some(({ traceId }) => traceId === TRACE_ID));
      return found === undefined ? refusal(404, "No such run.") : jsonResponse({ projectId: found[0] });
    },
    "/v1/traces": (_url, init) => {
      const projectId = new Headers(init.headers).get("x-reincarn8-project") ?? "";
      return server.user === null
        ? refusal(401, "Your session has ended; sign in again.")
        : jsonResponse({ traces: server.runs[projectId] ?? [], nextCursor: null });
    },
  };
  /** The routes about one thing, whose id is in their path. */
  const about: Array<[RegExp, (id: string, init: RequestInit) => Response]> = [
    [
      /^\/api\/projects\/([^/]+)\/keys$/,
      (id, init) => {
        const keys = (server.keys[id] ??= []);
        if (init.method !== "POST") {
          return jsonResponse({ keys });
        }
        const listed = listedKey(form(init).name ?? "", { prefix: NEW_KEY.slice(0, 11) });
        keys.unshift(listed);
        return jsonResponse({ key: NEW_KEY, listed }, 201);
      },
    ],
    [
      /^\/api\/keys\/([^/]+)$/,
      (id) => {
        for (const [projectId, keys] of Object.entries(server.keys)) {
          server.keys[projectId] = keys.filter((key) => key.id !== id);
        }
        return done();
      },
    ],
    [
      /^\/api\/people\/([^/]+)$/,
      (id) => {
        server.people = server.people.filter((person) => person.id !== id);
        return done();
      },
    ],
    [/^\/api\/people\/([^/]+)\/reset-link$/, () => jsonResponse({ token: NEW_TOKEN, expiresAt: "2026-12-26T13:00:00.000Z" }, 201)],
    [
      /^\/api\/invites\/([^/]+)$/,
      (id) => {
        server.invites = server.invites.filter((invite) => invite.id !== id);
        return done();
      },
    ],
  ];
  const handled = fakeFetch(
    new Proxy(routes, {
      get(target, path: string) {
        const answer = server.answers[path] ?? target[path];
        if (answer !== undefined) {
          return answer;
        }
        const [pattern, answerAbout] = about.find(([candidate]) => candidate.test(path)) ?? [];
        const id = pattern?.exec(path)?.[1];
        return id === undefined ? undefined : (_url: URL, init: RequestInit) => answerAbout?.(id, init);
      },
    }),
  );
  const server: AccountServer = {
    user: null,
    setupNeeded: false,
    projects: [project("default")],
    runs: {},
    keys: {},
    people: [],
    invites: [],
    otherSessions: { count: 0, lastUsedAt: null },
    answers: {},
    ...state,
    fetchImpl: handled,
    calls: handled.calls,
    sent: (route) =>
      handled.calls.filter(({ url, init }) => url.pathname === route && init.method !== "GET").map(({ init }) => form(init)),
    changes: () =>
      handled.calls
        .filter(({ url, init }) => init.method !== "GET" && !/^\/api\/(sign-|join|reset)/.test(url.pathname))
        .map(({ url, init }) => `${init.method} ${url.pathname}${url.search}`),
  };
  return server;
}

export function run(overrides: Partial<TraceSummary> = {}): TraceSummary {
  return traceSummary({ traceId: TRACE_ID, ...overrides });
}
