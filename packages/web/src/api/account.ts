import { type FetchLike, isScore, statusProblem } from "./client";
import type { Score } from "./types";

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

/** Where people can sign in on a server that many teams share, in the order its pages show them. */
export type Provider = "github" | "google";
export const PROVIDERS: readonly Provider[] = ["github", "google"];
export const PROVIDER_NAMES: Readonly<Record<Provider, string>> = { github: "GitHub", google: "Google" };

/** Who can make an account on such a server: anyone, or someone with an invite. */
export type SignUp = "open" | "invited";

export interface Session {
  user: User | null;
  setupNeeded: boolean;
  /** Null on a server that signs people in with a password. */
  shared: SharedServer | null;
}

/** A server that many teams share. */
export interface SharedServer {
  /** At least one. */
  signInWith: Provider[];
  signUp: SignUp;
  /** What a person agrees to by signing in; null where the server has no such page. */
  termsUrl: string | null;
  privacyUrl: string | null;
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

/** Who sent an invite, and to where. */
export interface Invitation {
  invitedBy: string;
  workspace: string;
}

/** How much is in a workspace. */
export interface Contents {
  people: number;
  projects: number;
  runs: number;
  keys: number;
}

/** What a project recorded this month, and what of all it recorded it still keeps. */
export interface ProjectUsage {
  id: string;
  name: string;
  runs: number;
  steps: number;
  bytes: number;
}

/** What a workspace did, and the most it can. */
export interface Usage {
  /** As 2026-12, in UTC. */
  month: string;
  steps: number;
  bytes: number;
  /** Null for no limit. */
  limits: { steps: number | null; bytes: number | null };
  /** Whether its owner pays for more; null on a server that sells no plan. */
  paid: boolean | null;
  /** After how many days a run is deleted; null for never. */
  keptDays: number | null;
  /** Whether the server has no room for anyone's runs. */
  serverFull: boolean;
  /** Those with the most steps first. */
  projects: ProjectUsage[];
}

/** What someone pays, which counts for every workspace they own, and what they could. */
export interface Plan {
  paid: boolean;
  /** When it renews, or with `ends` when it ends. */
  renewsAt: string | null;
  ends: boolean;
  /** For who has stopped paying: until when the runs stay that only the paid plan keeps. */
  keptUntil: string | null;
  offer: {
    /** Null, like the price, while the server does not know. */
    name: string | null;
    price: {
      /** In the currency's smallest unit. */
      amount: number;
      currency: string;
      per: string;
      every: number;
    } | null;
    limits: Usage["limits"];
    /** After how many days a run is deleted; null when that is as without the plan. */
    keptDays: number | null;
  };
}

/** The link to a run, which shows it to anyone. */
export interface SharedRun {
  /** The last part of the link. */
  token: string;
  /** Null when that person's account is deleted. */
  sharedBy: string | null;
  sharedAt: string;
}

/** One in the list of all that a workspace shares. */
export interface ListedSharedRun extends SharedRun {
  projectId: string;
  project: string;
  traceId: string;
  /** The run's own name; null for one without. */
  name: string | null;
}

/** What an alert waits for. */
export interface AlertRule {
  metric: "failed" | "failedShare" | "cost" | "bad";
  /** Runs, percent of the runs, or dollars. */
  atLeast: number;
  per: "hour" | "day";
  /** Only runs with this name; null for every run. */
  agent: string | null;
}

/** A message to Slack or Discord when a project's runs fail, are scored bad or cost too much. */
export interface ListedAlert extends AlertRule {
  id: string;
  projectId: string;
  project: string;
  /** Such as "Slack": the server never shows the address again. */
  sendsTo: string;
  lastSentAt: string | null;
  /** Why the last message did not get there; null when it did. */
  problem: string | null;
}

/** As typed: the server checks it. */
export interface AlertForm {
  metric: string;
  atLeast: string;
  per: string;
  /** Empty for every one. */
  agent: string;
  webhookUrl: string;
}

/** The other browsers signed in to an account. */
export interface OtherSessions {
  count: number;
  lastUsedAt: string | null;
}

export interface Account {
  user: User;
  otherSessions: OtherSessions;
  /** Where the person can sign in, and what they are called there. None with a password. */
  signIns: WayIn[];
}

export interface WayIn {
  at: Provider;
  as: string;
}

/** What someone goes to GitHub or Google for besides signing in: the invite they have, or another way into their account. */
export type Errand = { invite: string } | { connect: true };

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
  session(): Promise<Session>;
  setup(form: { code: string; name: string; email: string; password: string }): Promise<User>;
  signIn(form: { email: string; password: string }): Promise<User>;
  signOut(): Promise<void>;
  /** Whether a reset link still works. */
  resetWorks(token: string): Promise<boolean>;
  reset(form: { token: string; password: string }): Promise<User>;
  /** Null when the invite no longer works. */
  invitation(token: string): Promise<Invitation | null>;
  /** Makes an account with a password. */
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
  usage(workspaceId: string): Promise<Usage>;
  /** The person's own. This and the three below only where the server sells one. */
  plan(): Promise<Plan>;
  /** As it is at Polar this moment. */
  checkPlan(): Promise<Plan>;
  /** Polar's page to pay on. */
  checkoutUrl(): Promise<string>;
  /** Polar's page to change or cancel it. */
  portalUrl(): Promise<string>;
  /** For good, as below. Both are for the owner of the workspace. */
  deleteRun(projectId: string, traceId: string): Promise<void>;
  /** The runs that started more than so many days ago; all of them, with 0. Answers how many. */
  deleteRuns(projectId: string, olderThanDays: number): Promise<number>;
  /** Puts four sample runs into a project; none twice. This and the next are for everyone in the workspace. */
  loadSampleRuns(projectId: string): Promise<void>;
  deleteSampleRuns(projectId: string): Promise<void>;
  /** The link to a run; null while it is not shared. */
  linkOf(projectId: string, traceId: string): Promise<SharedRun | null>;
  /** Makes a link to a run, or answers the one it has. */
  share(projectId: string, traceId: string): Promise<SharedRun>;
  stopSharing(projectId: string, traceId: string): Promise<void>;
  /** Says whether a run was good, and why, in place of what was said before. This and the next answer with all of its scores. */
  review(projectId: string, traceId: string, review: { good: boolean; note: string | null }): Promise<Score[]>;
  takeReviewBack(projectId: string, traceId: string): Promise<Score[]>;
  /** All that a workspace shares, the newest link first. */
  sharedRuns(workspaceId: string): Promise<ListedSharedRun[]>;
  /** Of every project in a workspace. */
  alerts(workspaceId: string): Promise<ListedAlert[]>;
  /** Sends a first message, too, and fails if that does not get there. This and the next are for the workspace's owner. */
  makeAlert(projectId: string, form: AlertForm): Promise<ListedAlert>;
  deleteAlert(alertId: string): Promise<void>;
  account(): Promise<Account>;
  /** The email only of someone who signs in with a password: GitHub's or Google's is not ours to change. */
  updateAccount(form: { name: string; email?: string }): Promise<User>;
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

  // From here on, only on a server that many teams share.

  /** The page there to go to, which leads back here. It asks someone signed in here which account to use. */
  signInUrl(at: Provider, errand?: Errand): Promise<string>;
  /** The person signs in there no more. Refused for their only way in. */
  disconnect(at: Provider): Promise<void>;
  /** Uses an invite as the person signed in. Answers the workspace they are in now. */
  acceptInvite(token: string): Promise<string>;
  /** With a first project in it. Answers its id. */
  makeWorkspace(name: string): Promise<string>;
  /** For its owner, as are the two below. */
  renameWorkspace(workspaceId: string, name: string): Promise<void>;
  contents(workspaceId: string): Promise<Contents>;
  deleteWorkspace(workspaceId: string): Promise<void>;
  leaveWorkspace(workspaceId: string): Promise<void>;
  /** With every workspace the person owns. */
  deleteAccount(): Promise<void>;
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

function isContents(value: unknown): value is Contents {
  return isObject(value) && ["people", "projects", "runs", "keys"].every((name) => typeof value[name] === "number");
}

const isNumber = (value: unknown): value is number => typeof value === "number";
const isStringOrNull = (value: unknown): value is string | null => value === null || typeof value === "string";

function isProjectUsage(value: unknown): value is ProjectUsage {
  return isObject(value) && typeof value.id === "string" && typeof value.name === "string" && ["runs", "steps", "bytes"].every((name) => isNumber(value[name]));
}

/** Where the file with every run of a workspace is: for a link, since it can be larger than a page can hold. */
export const runsFileUrl = (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/runs.jsonl`;

/** A web page's address, as the server's setting for it has to be. */
const pageUrl = (value: unknown) => (typeof value === "string" && /^https?:/i.test(value) ? value : null);

const isMost = (most: unknown) => most === null || isNumber(most);
const isLimits = (value: unknown) => isObject(value) && isMost(value.steps) && isMost(value.bytes);

function isPlan(value: unknown): value is Plan {
  if (!isObject(value) || !isObject(value.offer)) {
    return false;
  }
  const { name, price, limits, keptDays } = value.offer;
  const isPrice = isObject(price) && isNumber(price.amount) && isNumber(price.every) && typeof price.per === "string" && /^[a-z]{3}$/i.test(String(price.currency));
  return (
    typeof value.paid === "boolean" &&
    typeof value.ends === "boolean" &&
    isStringOrNull(value.renewsAt) &&
    isStringOrNull(value.keptUntil) &&
    isStringOrNull(name) &&
    (price === null || isPrice) &&
    isLimits(limits) &&
    isMost(keptDays)
  );
}

function isUsage(value: unknown): value is Usage {
  return (
    isObject(value) &&
    typeof value.month === "string" &&
    isNumber(value.steps) &&
    isNumber(value.bytes) &&
    isLimits(value.limits) &&
    (value.paid === null || typeof value.paid === "boolean") &&
    isMost(value.keptDays) &&
    typeof value.serverFull === "boolean" &&
    listOf(isProjectUsage)(value.projects)
  );
}

function isSharedRun(value: unknown): value is SharedRun {
  return isObject(value) && typeof value.token === "string" && isStringOrNull(value.sharedBy) && typeof value.sharedAt === "string";
}

function isListedSharedRun(value: unknown): value is ListedSharedRun {
  return isSharedRun(value) && isObject(value) && ["projectId", "project", "traceId"].every((name) => typeof value[name] === "string") && isStringOrNull(value.name);
}

function isListedAlert(value: unknown): value is ListedAlert {
  return (
    isObject(value) &&
    ["id", "projectId", "project", "sendsTo"].every((name) => typeof value[name] === "string") &&
    ["failed", "failedShare", "cost", "bad"].includes(value.metric as string) &&
    ["hour", "day"].includes(value.per as string) &&
    isNumber(value.atLeast) &&
    isStringOrNull(value.agent) &&
    isStringOrNull(value.problem) &&
    isTimeOrNull(value.lastSentAt)
  );
}

function isWayIn(value: unknown): value is WayIn {
  return isObject(value) && PROVIDERS.some((at) => at === value.at) && typeof value.as === "string";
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
    return new AccountError(statusProblem(status), status, {}, false);
  }
  const fields: Record<string, string> = {};
  for (const detail of Array.isArray(error.details) ? error.details : []) {
    if (isObject(detail) && typeof detail.field === "string" && typeof detail.message === "string") {
      fields[detail.field] = detail.message;
    }
  }
  return new AccountError(error.message, status, fields);
}

/** An answer that is not this API's: from a server before it, or a proxy. */
const notOurs = () => new AccountError("The server did not answer like a Reincarn8 server.", 200, {}, false);

/** Its 401 is about what was typed, not about a session that ended. */
const SIGNS_IN = "/sign-in";

export function createAccountApi(
  origin: string,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
  /** When a call finds that the person's session has ended, before it fails. */
  onSignedOut: () => void = () => {},
): AccountApi {
  async function call(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", route: string, form?: object): Promise<unknown> {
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
      throw notOurs();
    }
    return value;
  }

  async function planFrom(answer: Promise<unknown>): Promise<Plan> {
    const plan = await answer;
    if (!isPlan(plan)) {
      throw notOurs();
    }
    return plan;
  }

  const inPath = encodeURIComponent;

  const inWorkspace = (workspaceId: string, route: string) => `/workspaces/${inPath(workspaceId)}${route}`;

  const ofRun = (projectId: string, traceId: string, route: string) => `/projects/${inPath(projectId)}/traces/${inPath(traceId)}${route}`;
  const linkTo = (projectId: string, traceId: string) => ofRun(projectId, traceId, "/link");

  const isString = (value: unknown): value is string => typeof value === "string";

  return {
    async session() {
      const body = await call("GET", "/session");
      if (!isObject(body) || typeof body.setupNeeded !== "boolean" || !(body.user === null || isUser(body.user))) {
        throw new AccountError("This server has no accounts.", 200, {}, false);
      }
      const { shared } = body;
      return {
        user: body.user,
        setupNeeded: body.setupNeeded,
        shared: isObject(shared)
          ? {
              signInWith: PROVIDERS.filter((at) => Array.isArray(shared.signInWith) && shared.signInWith.includes(at)),
              signUp: shared.signUp === "open" ? "open" : "invited",
              termsUrl: pageUrl(shared.termsUrl),
              privacyUrl: pageUrl(shared.privacyUrl),
            }
          : null,
      };
    },
    setup: (form) => part(call("POST", "/setup", form), "user", isUser),
    signIn: (form) => part(call("POST", SIGNS_IN, form), "user", isUser),
    async signOut() {
      await call("POST", "/sign-out");
    },
    resetWorks: (token) =>
      part(call("POST", "/reset/check", { token }), "works", (value) => typeof value === "boolean"),
    reset: (form) => part(call("POST", "/reset", form), "user", isUser),
    async invitation(token) {
      const body = await call("POST", "/join/check", { token });
      const invitedBy = partOf(body, "invitedBy", (value) => value === null || isString(value));
      return invitedBy === null ? null : { invitedBy, workspace: partOf(body, "workspace", isString) };
    },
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
    async usage(workspaceId) {
      const usage = await call("GET", inWorkspace(workspaceId, "/usage"));
      if (!isUsage(usage)) {
        throw notOurs();
      }
      return usage;
    },
    plan: () => planFrom(call("GET", "/plan")),
    checkPlan: () => planFrom(call("POST", "/plan/check")),
    checkoutUrl: () => part(call("POST", "/plan/checkout"), "url", isString),
    portalUrl: () => part(call("POST", "/plan/portal"), "url", isString),
    async deleteRun(projectId, traceId) {
      await call("DELETE", `/projects/${inPath(projectId)}/traces/${inPath(traceId)}`);
    },
    async deleteRuns(projectId, olderThanDays) {
      let deleted = 0;
      for (let more = true; more; ) {
        const body = await call("DELETE", `/projects/${inPath(projectId)}/traces?olderThanDays=${olderThanDays}`);
        deleted += partOf(body, "runs", isNumber);
        more = partOf(body, "more", (value) => typeof value === "boolean");
      }
      return deleted;
    },
    async loadSampleRuns(projectId) {
      await call("POST", `/projects/${inPath(projectId)}/sample-runs`);
    },
    async deleteSampleRuns(projectId) {
      await call("DELETE", `/projects/${inPath(projectId)}/sample-runs`);
    },
    linkOf: (projectId, traceId) =>
      part(call("GET", linkTo(projectId, traceId)), "link", (value): value is SharedRun | null => value === null || isSharedRun(value)),
    share: (projectId, traceId) => part(call("POST", linkTo(projectId, traceId)), "link", isSharedRun),
    async stopSharing(projectId, traceId) {
      await call("DELETE", linkTo(projectId, traceId));
    },
    review: (projectId, traceId, review) => part(call("PUT", ofRun(projectId, traceId, "/review"), review), "scores", listOf(isScore)),
    takeReviewBack: (projectId, traceId) => part(call("DELETE", ofRun(projectId, traceId, "/review")), "scores", listOf(isScore)),
    sharedRuns: (workspaceId) => part(call("GET", inWorkspace(workspaceId, "/shared-runs")), "sharedRuns", listOf(isListedSharedRun)),
    alerts: (workspaceId) => part(call("GET", inWorkspace(workspaceId, "/alerts")), "alerts", listOf(isListedAlert)),
    makeAlert: (projectId, form) => part(call("POST", `/projects/${inPath(projectId)}/alerts`, form), "alert", isListedAlert),
    async deleteAlert(alertId) {
      await call("DELETE", `/alerts/${inPath(alertId)}`);
    },
    async account() {
      const body = await call("GET", "/account");
      return {
        user: partOf(body, "user", isUser),
        otherSessions: partOf(body, "otherSessions", isOtherSessions),
        signIns: isObject(body) && Array.isArray(body.signIns) ? body.signIns.filter(isWayIn) : [],
      };
    },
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
    signInUrl: (at, errand) => part(call("POST", `/${at}`, errand ?? {}), "url", isString),
    async disconnect(at) {
      await call("DELETE", `/account/${at}`);
    },
    acceptInvite: (token) => part(call("POST", "/join", { token }), "workspaceId", isString),
    async makeWorkspace(name) {
      const isMade = (value: unknown): value is { id: string } => isObject(value) && isString(value.id);
      return (await part(call("POST", "/workspaces", { name }), "workspace", isMade)).id;
    },
    async renameWorkspace(workspaceId, name) {
      await call("PATCH", inWorkspace(workspaceId, ""), { name });
    },
    contents: (workspaceId) => part(call("GET", inWorkspace(workspaceId, "")), "contents", isContents),
    async deleteWorkspace(workspaceId) {
      await call("DELETE", inWorkspace(workspaceId, ""));
    },
    async leaveWorkspace(workspaceId) {
      await call("POST", inWorkspace(workspaceId, "/leave"));
    },
    async deleteAccount() {
      await call("DELETE", "/account");
    },
  };
}
