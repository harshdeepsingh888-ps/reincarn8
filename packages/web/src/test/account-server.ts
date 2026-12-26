import type { Project, User } from "../api/account";
import type { FetchLike } from "../api/client";
import type { TraceSummary } from "../api/types";
import { fakeFetch, jsonResponse, traceSummary, type FetchCall } from "./helpers";

export const ASHA: User = { id: "u1", name: "Asha Rao", email: "asha@example.com", role: "owner" };
export const DEV: User = { id: "u2", name: "Dev Mehta", email: "dev@example.com", role: "member" };
export const PASSWORD = "a long enough passphrase";
export const NEW_KEY = "at_new_0123456789abcdef";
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
  /** Answers instead of the route, for a test of a refusal: by path. */
  answers: Record<string, (url: URL, init: RequestInit) => Response | Promise<Response>>;
  fetchImpl: FetchLike;
  calls: FetchCall[];
  /** What a form sent to a route, each time. */
  sent(route: string): unknown[];
}

/** A server with accounts, as the viewer sees it: /api for people, and /v1 for the runs of the project a request names. */
export function accountServer(state: Partial<Pick<AccountServer, "user" | "setupNeeded" | "projects" | "runs" | "answers">> = {}): AccountServer {
  const form = (init: RequestInit) => JSON.parse(typeof init.body === "string" ? init.body : "null") as Record<string, string>;
  const signIn = (user: User, status = 200) => {
    server.user = user;
    server.setupNeeded = false;
    return jsonResponse({ user }, status);
  };
  const routes: Parameters<typeof fakeFetch>[0] = {
    "/api/session": () => jsonResponse({ user: server.user, setupNeeded: server.setupNeeded }),
    "/api/setup": (_url, init) => signIn({ ...ASHA, name: form(init).name ?? "" }, 201),
    "/api/sign-in": () => signIn(ASHA),
    "/api/sign-out": () => {
      server.user = null;
      return new Response(null, { status: 204 });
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
  const handled = fakeFetch(
    new Proxy(routes, {
      get(target, path: string) {
        const makeKey = /^\/api\/projects\/[^/]+\/keys$/.test(path)
          ? () => jsonResponse({ key: NEW_KEY, listed: {} }, 201)
          : undefined;
        return server.answers[path] ?? target[path] ?? makeKey;
      },
    }),
  );
  const server: AccountServer = {
    user: null,
    setupNeeded: false,
    projects: [project("default")],
    runs: {},
    answers: {},
    ...state,
    fetchImpl: handled,
    calls: handled.calls,
    sent: (route) =>
      handled.calls.filter(({ url, init }) => url.pathname === route && init.method === "POST").map(({ init }) => form(init)),
  };
  return server;
}

export function run(overrides: Partial<TraceSummary> = {}): TraceSummary {
  return traceSummary({ traceId: TRACE_ID, ...overrides });
}
