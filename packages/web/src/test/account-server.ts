import type { AlertForm, Contents,  Invite, ListedAlert, ListedKey, ListedSharedRun, OtherSessions, Person, Project, Provider, Session, SharedServer, SignUp, Usage, User, WayIn, Workspace } from "../api/account";
import type { FetchLike } from "../api/client";
import type { TraceSummary } from "../api/types";
import { isSampleRun } from "../lib/sample-runs";
import { fakeFetch, jsonResponse, traceSummary, type FetchCall } from "./helpers";

export const ASHA: User = { id: "u1", name: "Asha Rao", email: "asha@example.com" };
export const DEV: User = { id: "u2", name: "Dev Mehta", email: "dev@example.com" };
/** The workspace of a server that has one. Asha owns it; Dev is a member. */
export const MAIN = "w-main";
export const PASSWORD = "a long enough passphrase";
export const NEW_KEY = "at_new_0123456789abcdef";
/** On the page of a project's first run, with the key's end hidden, and with the server's address, which the SDKs would not find by themselves. */
export const NEW_LINES = /^REINCARN8_BASE_URL=http:\/\/127\.0\.0\.1:3000\s+REINCARN8_API_KEY=at_new_0123$/;
/** Where the server sends someone who signs in with GitHub, and with Google. */
export const GOOGLE_URL = "https://accounts.google.com/o/oauth2/v2/auth?client_id=1234&state=s";
export const GITHUB_URL = "https://github.com/login/oauth/authorize?client_id=Ov23li&state=s";
/** Of an invite or a reset link just made. */
export const NEW_TOKEN = "c7Rk2pXw9QmZ";
/** Of a run just shared. */
export const NEW_SHARED = "MRITw-L-Hdh5_bwVHOdxaw";
export const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";

export function project(name: string, lastRunAt: string | null = null, workspaceId = MAIN): Project {
  return { id: `p-${name}`, workspaceId, name, lastRunAt };
}

/** Of the sample runs, the failed one. */
export const FAILED_SAMPLE = "5a3b1e5a3b1e01c0ffee00c0ffee00c0";
export const REPLAYED_SAMPLE = "5a3b1e5a3b1e02c0ffee00c0ffee00c0";

/** The four, newest first. */
export function sampleRuns(): TraceSummary[] {
  return [
    traceSummary({ traceId: REPLAYED_SAMPLE, name: "sample-refund-agent", replayOf: { traceId: FAILED_SAMPLE, spanId: "0000000000000004" } }),
    traceSummary({ traceId: FAILED_SAMPLE, name: "sample-refund-agent", status: "error" }),
    traceSummary({ traceId: "5a3b1e5a3b1e03c0ffee00c0ffee00c0", name: "sample-looping-agent" }),
    traceSummary({ traceId: "5a3b1e5a3b1e04c0ffee00c0ffee00c0", name: "sample-research-agent" }),
  ];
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
  /** Null for a server that signs people in with a password. */
  shared: Session["shared"];
  /** Where the person can sign in, on a server that many teams share. */
  signIns: WayIn[];
  /** Those the person is in; the one a server starts with, unless a test gives others. */
  workspaces?: Workspace[];
  projects: Project[];
  /** Each project's runs, by the project's id. */
  runs: Record<string, TraceSummary[]>;
  /** Each project's API keys, by the project's id. */
  keys: Record<string, ListedKey[]>;
  /** The runs that anyone with a link can read, whichever workspace is asked about. */
  sharedRuns: ListedSharedRun[];
  /** Whichever workspace is asked about. */
  alerts: ListedAlert[];
  people: Person[];
  invites: Invite[];
  otherSessions: OtherSessions;
  /** What every workspace recorded and keeps. */
  usage: Usage;
  /** How much is in every workspace. */
  contents: Contents;
  /** Answers instead of the route, for a test of a refusal: by path. */
  answers: Record<string, (url: URL, init: RequestInit) => Response | Promise<Response>>;
  fetchImpl: FetchLike;
  calls: FetchCall[];
  /** What a form sent to a route, each time. */
  sent(route: string): unknown[];
  /** Every call that changed something, but signing in and out: "DELETE /api/keys/k1". */
  changes(): string[];
}

/** A server that many teams share, without pages of its own about it. */
export const signUpBy = (signUp: SignUp, signInWith: Provider[] = ["github"]): SharedServer => ({ signInWith, signUp, termsUrl: null, privacyUrl: null });

/** Of a server that sets no limits. */
export const NO_LIMITS: Usage = { month: "2026-12", steps: 0, bytes: 0, limits: { steps: null, bytes: null }, paid: null, keptDays: null, serverFull: false, projects: [] };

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

export function sharedRun(overrides: Partial<ListedSharedRun> = {}): ListedSharedRun {
  return {
    token: NEW_SHARED,
    projectId: "p-default",
    project: "default",
    traceId: TRACE_ID,
    name: "weather-agent",
    sharedBy: ASHA.name,
    sharedAt: new Date().toISOString(),
    ...overrides,
  };
}

export function listedAlert(overrides: Partial<ListedAlert> = {}): ListedAlert {
  return {
    id: "a1",
    projectId: "p-default",
    project: "default",
    metric: "failed",
    atLeast: 5,
    per: "hour",
    agent: null,
    sendsTo: "Slack",
    lastSentAt: null,
    problem: null,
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
  const workspaces = () => server.workspaces ?? [{ id: MAIN, name: "Main", role: server.user?.id === DEV.id ? "member" : "owner" } as const];
  const forget = (workspaceId: string) => {
    server.workspaces = workspaces().filter(({ id }) => id !== workspaceId);
    server.projects = server.projects.filter((candidate) => candidate.workspaceId !== workspaceId);
    return done();
  };
  const routes: Parameters<typeof fakeFetch>[0] = {
    "/api/session": () => jsonResponse({ user: server.user, setupNeeded: server.setupNeeded, shared: server.shared }),
    "/api/github": () => jsonResponse({ url: GITHUB_URL }),
    "/api/google": () => jsonResponse({ url: GOOGLE_URL }),
    "/api/account/google": () => {
      server.signIns = server.signIns.filter(({ at }) => at !== "google");
      return done();
    },
    "/api/account/github": () => {
      const [left] = (server.signIns = server.signIns.filter(({ at }) => at !== "github"));
      server.user = server.user && { ...server.user, email: left?.as ?? server.user.email };
      return done();
    },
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
      if (init.method === "DELETE") {
        server.user = null;
        return done();
      }
      if (init.method === "PATCH" && server.user !== null) {
        const { name = "", email = server.user.email } = form(init);
        server.user = { ...server.user, name: name.trim(), email: email.trim().toLowerCase() };
      }
      return jsonResponse({
        user: server.user,
        otherSessions: server.otherSessions,
        ...(server.shared === null ? {} : { signIns: server.signIns }),
      });
    },
    "/api/account/password": () => {
      server.otherSessions = { count: 0, lastUsedAt: null };
      return done();
    },
    "/api/join/check": () => jsonResponse({ invitedBy: "Asha Rao", workspace: "Asha Rao’s workspace" }),
    "/api/join": () => {
      if (server.shared === null) {
        return signIn(DEV, 201);
      }
      server.workspaces = [...workspaces(), { id: "w-asha", name: "Asha Rao’s workspace", role: "member" }];
      server.projects.push(project("support-bot", null, "w-asha"));
      return jsonResponse({ workspaceId: "w-asha" });
    },
    "/api/reset/check": () => jsonResponse({ works: true }),
    "/api/reset": () => signIn(ASHA),
    "/api/workspaces": (_url, init) => {
      if (init.method === "POST") {
        const made: Workspace = { id: "w-new", name: form(init).name ?? "", role: "owner" };
        server.workspaces = [...workspaces(), made];
        server.projects.push({ ...project("default", null, made.id), id: "p-new" });
        return jsonResponse({ workspace: { id: made.id, name: made.name } }, 201);
      }
      return jsonResponse({ workspaces: workspaces(), projects: server.projects });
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
      /^\/api\/workspaces\/([^/]+)$/,
      (workspaceId, init) => {
        if (init.method === "DELETE") {
          return forget(workspaceId);
        }
        if (init.method === "PATCH") {
          const name = form(init).name?.trim() ?? "";
          server.workspaces = workspaces().map((workspace) => (workspace.id === workspaceId ? { ...workspace, name } : workspace));
          return done();
        }
        return jsonResponse({ contents: server.contents });
      },
    ],
    [/^\/api\/workspaces\/([^/]+)\/usage$/, () => jsonResponse(server.usage)],
    [
      /^\/api\/projects\/([^/]+)\/sample-runs$/,
      (projectId, init) => {
        const own = (server.runs[projectId] ?? []).filter(({ traceId }) => !isSampleRun(traceId));
        server.runs[projectId] = init.method === "POST" ? [...sampleRuns(), ...own] : own;
        return done();
      },
    ],
    [
      /^\/api\/projects\/([^/]+)\/traces$/,
      (projectId) => {
        const runs = server.runs[projectId]?.length ?? 0;
        server.runs[projectId] = [];
        return jsonResponse({ runs, more: false });
      },
    ],
    [
      /^\/api\/projects\/([^/]+)\/traces\/[^/]+$/,
      (projectId) => {
        server.runs[projectId] = [];
        return done();
      },
    ],
    [
      /^\/api\/projects\/([^/]+)\/traces\/[^/]+\/link$/,
      (projectId, init) => {
        if (init.method === "DELETE") {
          server.sharedRuns = [];
          return done();
        }
        if (init.method === "POST" && server.sharedRuns.length === 0) {
          server.sharedRuns = [sharedRun({ projectId, sharedBy: server.user?.name ?? null })];
        }
        return jsonResponse({ link: server.sharedRuns[0] ?? null });
      },
    ],
    [/^\/api\/workspaces\/([^/]+)\/shared-runs$/, () => jsonResponse({ sharedRuns: server.sharedRuns })],
    [/^\/api\/workspaces\/([^/]+)\/alerts$/, () => jsonResponse({ alerts: server.alerts })],
    [
      /^\/api\/projects\/([^/]+)\/alerts$/,
      (projectId, init) => {
        const { metric, per, atLeast, agent } = form(init) as unknown as AlertForm;
        const made = listedAlert({ id: "a-new", projectId, metric: metric as ListedAlert["metric"], per: per as ListedAlert["per"], atLeast: Number(atLeast), agent: agent === "" ? null : agent });
        server.alerts.push(made);
        return jsonResponse({ alert: made }, 201);
      },
    ],
    [
      /^\/api\/alerts\/([^/]+)$/,
      (id) => {
        server.alerts = server.alerts.filter((alert) => alert.id !== id);
        return done();
      },
    ],
    [/^\/api\/workspaces\/([^/]+)\/leave$/, (workspaceId) => forget(workspaceId)],
    [
      /^\/api\/workspaces\/([^/]+)\/projects$/,
      (workspaceId, init) => {
        const made = project(form(init).name ?? "", null, workspaceId);
        server.projects.push(made);
        return jsonResponse({ project: made }, 201);
      },
    ],
    [/^\/api\/workspaces\/([^/]+)\/people$/, () => jsonResponse({ people: server.people, invites: server.invites })],
    [
      /^\/api\/workspaces\/[^/]+\/people\/([^/]+)$/,
      (id) => {
        server.people = server.people.filter((person) => person.id !== id);
        return done();
      },
    ],
    [
      /^\/api\/workspaces\/[^/]+\/people\/([^/]+)\/reset-link$/,
      () => jsonResponse({ token: NEW_TOKEN, expiresAt: "2026-12-26T13:00:00.000Z" }, 201),
    ],
    [
      /^\/api\/workspaces\/([^/]+)\/invites$/,
      () => {
        server.invites.push({ id: "i-new", createdAt: new Date().toISOString(), expiresAt: "2027-01-02T12:00:00.000Z" });
        return jsonResponse({ token: NEW_TOKEN, expiresAt: "2027-01-02T12:00:00.000Z" }, 201);
      },
    ],
    [
      /^\/api\/workspaces\/[^/]+\/invites\/([^/]+)$/,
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
    shared: null,
    signIns: [{ at: "github", as: "asha-rao" }],
    projects: [project("default")],
    runs: {},
    keys: {},
    sharedRuns: [],
    alerts: [],
    people: [],
    invites: [],
    otherSessions: { count: 0, lastUsedAt: null },
    contents: { people: 1, projects: 1, runs: 0, keys: 1 },
    usage: NO_LIMITS,
    answers: {},
    ...state,
    fetchImpl: handled,
    calls: handled.calls,
    sent: (route) =>
      handled.calls.filter(({ url, init }) => url.pathname === route && init.method !== "GET").map(({ init }) => form(init)),
    changes: () =>
      handled.calls
        .filter(({ url, init }) => init.method !== "GET" && !/^\/api\/(sign-|join|reset|github|google)/.test(url.pathname))
        .map(({ url, init }) => `${init.method} ${url.pathname}${url.search}`),
  };
  return server;
}

export function run(overrides: Partial<TraceSummary> = {}): TraceSummary {
  return traceSummary({ traceId: TRACE_ID, ...overrides });
}
