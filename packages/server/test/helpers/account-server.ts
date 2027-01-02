import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

import { Pool } from "pg";

import { createApp, type V1Deps } from "../../src/app";
import { runMigrations } from "../../src/config/migrate";
import { createAlertChecks, type AlertChecks } from "../../src/modules/alerts/alert-checks";
import { createAlertsService } from "../../src/modules/alerts/alerts.service";
import { createWebhooks } from "../../src/modules/alerts/webhooks";
import { createApiKeysRepository } from "../../src/modules/auth/api-keys.repo";
import { findProjectIdByApiKey } from "../../src/modules/auth/api-keys.service";
import { createAccountsRouter, type AccountsRouterDeps } from "../../src/modules/accounts/accounts.routes";
import { createAccountsRepository, type AccountsRepository } from "../../src/modules/accounts/accounts.repo";
import { createAccountsService, createSetupCode } from "../../src/modules/accounts/accounts.service";
import { createKeysService } from "../../src/modules/accounts/keys.service";
import { createIdentitiesService } from "../../src/modules/accounts/identities.service";
import { createPeopleService } from "../../src/modules/accounts/people.service";
import { createRunsService } from "../../src/modules/accounts/runs.service";
import { createSharedRunsService } from "../../src/modules/accounts/shared-runs.service";
import { createWorkspacesService } from "../../src/modules/accounts/workspaces.service";
import { createSamplesService } from "../../src/modules/samples/samples.service";
import { createScoresService } from "../../src/modules/scores/scores.service";
import { createTestRunsService } from "../../src/modules/test-runs/test-runs.service";
import { createTracingRepository } from "../../src/modules/tracing/tracing.repo";
import { getSpan, getTraceOutline, ingestSpans } from "../../src/modules/tracing/tracing.service";
import type { IngestSpan } from "../../src/modules/tracing/types";
import { createUsageRepository } from "../../src/modules/usage/usage.repo";
import { createUsageService } from "../../src/modules/usage/usage.service";
import { DEFAULT_INGEST_MAX_BODY_BYTES, type WorkspaceLimits } from "../../src/config/limits";
import type { SignUp } from "../../src/config/sign-in-settings";
import { createPlansService, type PlansService } from "../../src/modules/billing/plans.service";
import { FakeGitHub, type Person } from "./fake-github";
import { FakeGoogle, type GooglePerson } from "./fake-google";
import { FakePolar, PRODUCT, WEBHOOK_SECRET } from "./fake-polar";

/** For the tests of accounts on PostgreSQL: a server on a database of its own, and browsers that use it. */

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;

export const OWNER = { name: "Asha", email: "asha@example.com", password: "correct horse battery" };

export interface Reply {
  status: number;
  /** Where a redirect goes. */
  location: string | null;
  body: { user?: { id: string; name: string; email: string } | null; error?: { code: string; message: string; details?: Array<{ field: string }> } } & Record<string, unknown>;
}

/** What someone goes to GitHub or Google for, besides signing in: an invite's token, or another way into their account. */
type Errand = string | { connect?: true };

/** One browser: it keeps the cookies the server sets, until it clears them. */
export class Browser {
  private readonly cookies = new Map<string, string>();
  constructor(
    private readonly url: string,
    private readonly github?: FakeGitHub,
    private readonly google?: FakeGoogle,
  ) {}

  /** The cookies it sends, as in the header; undefined while it has none. */
  get cookie(): string | undefined {
    return this.cookies.size === 0 ? undefined : [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  set cookie(header: string | undefined) {
    this.cookies.clear();
    for (const pair of header?.split("; ") ?? []) {
      this.cookies.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    }
  }

  async send(method: string, route: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const response = await fetch(`${this.url}${route}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(this.cookie === undefined ? {} : { cookie: this.cookie }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
    });
    for (const set of response.headers.getSetCookie()) {
      const pair = set.split(";")[0] ?? "";
      const name = pair.slice(0, pair.indexOf("="));
      if (pair.endsWith("=")) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, pair.slice(name.length + 1));
      }
    }
    const text = await response.text();
    return {
      status: response.status,
      location: response.headers.get("location"),
      body: text.startsWith("{") ? (JSON.parse(text) as Reply["body"]) : {},
    };
  }

  /** Goes to GitHub, says yes there as `who`, and comes back: where to. */
  async throughGitHub(who: Person, errand: Errand = {}): Promise<string | null> {
    assert.ok(this.github !== undefined);
    return (await this.send("GET", this.github.yes(await this.begin("github", errand), who))).location;
  }

  async throughGoogle(who: GooglePerson, errand: Errand = {}): Promise<string | null> {
    assert.ok(this.google !== undefined);
    return (await this.send("GET", this.google.yes(await this.begin("google", errand), who))).location;
  }

  private async begin(at: "github" | "google", errand: Errand): Promise<string> {
    const begun = await this.send("POST", `/api/${at}`, typeof errand === "string" ? { invite: errand } : errand);
    assert.equal(begun.status, 200, JSON.stringify(begun.body));
    return String(begun.body.url);
  }

  /** Under which the routes about the person's workspace are: their own, or the one they are in. */
  async workspace(): Promise<string> {
    const { workspaces } = (await this.send("GET", "/api/workspaces")).body as unknown as { workspaces: Array<{ id: string }> };
    return `/api/workspaces/${workspaces[0]?.id}`;
  }

  async who(): Promise<string | undefined> {
    return (await this.send("GET", "/api/session")).body.user?.name;
  }
}

/** Slack, Discord and the operator's own chat: what was sent, and what they answer. */
export class FakeChats {
  readonly sent: Array<{ address: string; body: Record<string, unknown> }> = [];
  /** An error is no answer at all. */
  answer: number | Error = 200;

  readonly fetch = (async (address: string, { body }: RequestInit) => {
    if (this.answer instanceof Error) {
      throw this.answer;
    }
    this.sent.push({ address, body: JSON.parse(String(body)) as Record<string, unknown> });
    return new Response(null, { status: this.answer });
  }) as typeof fetch;
}

export interface Harness {
  url: string;
  databaseUrl: string;
  pool: Pool;
  repository: AccountsRepository;
  browser: () => Browser;
  /** With the owner's account made. */
  owner: () => Promise<Browser>;
  /** With a member's account made, from an invite of `owner`'s. */
  member: (owner: Browser, name: string) => Promise<Browser>;
  /** With `signUp`: what people sign in with. */
  github: FakeGitHub;
  google: FakeGoogle;
  chats: FakeChats;
  /** With `paidLimits`: where people pay. */
  polar: FakePolar;
  plans: PlansService;
  /** Never by themselves: a test says when. */
  alertChecks: AlertChecks;
}

/** The app on a database of its own: whether a server has an account at all is the whole database's. */
export async function start(t: TestContext, {
    signUp,
    wrongPerMinute = 100,
    limits = { steps: null, bytes: null },
    paidLimits,
    serverBytes = null,
    keptDays = null,
    paidKeptDays = null,
  }: { signUp?: SignUp; wrongPerMinute?: number; limits?: WorkspaceLimits; paidLimits?: WorkspaceLimits; serverBytes?: number | null; keptDays?: number | null; paidKeptDays?: number | null } = {}): Promise<Harness> {
  const admin = new Pool({ connectionString: TEST_DATABASE_URL });
  const database = `reincarn8_accounts_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE DATABASE ${database}`);
  const databaseUrl = new URL(TEST_DATABASE_URL ?? "");
  databaseUrl.pathname = `/${database}`;
  const pool = new Pool({ connectionString: databaseUrl.href });
  await runMigrations(databaseUrl.href);

  const repository = createAccountsRepository(pool);
  const apiKeys = { repository: createApiKeysRepository(pool) };
  const tracing = createTracingRepository(pool);
  const usage = createUsageService(createUsageRepository(pool), { limits, paidLimits, serverBytes, keptDays, paidKeptDays });
  const polar = new FakePolar();
  const plans = createPlansService(pool, { polar: polar.client, limits: paidLimits ?? limits, keptDays: paidKeptDays, publicUrl: "https://app.example.com" });
  const v1 = {
    findProjectIdByApiKey: (key: string) => findProjectIdByApiKey(key, apiKeys),
    listTraces: async (projectId: string) => ({ traces: [], nextCursor: null, projectId }),
    ingestSpans: async (projectId: string, spans: readonly IngestSpan[]) => {
      const result = await ingestSpans(projectId, spans, { repository: tracing });
      alertChecks.noticed(projectId);
      return result;
    },
    ingestMaxBodyBytes: DEFAULT_INGEST_MAX_BODY_BYTES,
    checkRoom: usage.checkRoom,
  } as unknown as V1Deps;
  const github = new FakeGitHub();
  const google = new FakeGoogle();
  const chats = new FakeChats();
  const webhooks = createWebhooks({ origins: ["https://chat.example.com"], fetchImpl: chats.fetch });
  const alertChecks = createAlertChecks({ pool, webhooks, afterMs: 3_600_000 });
  const scores = createScoresService(pool, alertChecks.noticed);
  const app = createApp({
    v1,
    testRuns: createTestRunsService(pool),
    scores: { scores, checkRoom: usage.checkRoom },
    accounts: {
      accounts: createAccountsService(repository),
      keys: createKeysService(pool),
      people: createPeopleService(pool),
      workspaces: createWorkspacesService(pool),
      runs: createRunsService(pool),
      samples: createSamplesService(pool, {
        ingestSpans: (projectId, spans) => ingestSpans(projectId, spans, { repository: tracing }),
        checkRoom: usage.checkRoom,
      }),
      sharedRuns: createSharedRunsService(pool, {
        getTraceOutline: (projectId, traceId) => getTraceOutline(projectId, traceId, { repository: tracing }),
        getSpan: (projectId, traceId, spanId) => getSpan(projectId, traceId, spanId, { repository: tracing }),
      }),
      scores,
      usage,
      alerts: createAlertsService(pool, webhooks),
      shared:
        signUp === undefined
          ? undefined
          : {
              providers: { github: github.client, google: google.client },
              identities: createIdentitiesService(pool, { signUp }),
              publicUrl: "https://app.example.com",
              signUp,
              termsUrl: "https://app.example.com/terms",
              privacyUrl: null,
            },
      billing: paidLimits === undefined ? undefined : { plans, webhookSecret: WEBHOOK_SECRET, productId: PRODUCT },
      signInLimits: { wrongPerMinute },
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await pool.end();
    await admin.query(`DROP DATABASE ${database}`);
    await admin.end();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const browser = () => new Browser(url, github, google);
  return {
    url,
    databaseUrl: databaseUrl.href,
    pool,
    repository,
    github,
    google,
    chats,
    polar,
    plans,
    alertChecks,
    browser,
    owner: async () => {
      const first = browser();
      const made = await first.send("POST", "/api/setup", { ...OWNER, code: await createSetupCode(repository) });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      return first;
    },
    member: async (owner, name) => {
      const { token } = (await owner.send("POST", `${await owner.workspace()}/invites`)).body;
      const joined = browser();
      const form = { token, name, email: `${name.toLowerCase()}@example.com`, password: OWNER.password };
      const made = await joined.send("POST", "/api/join", form);
      assert.equal(made.status, 201, JSON.stringify(made.body));
      return joined;
    },
  };
}

export const count = async (pool: Pool, table: "users" | "sessions" | "account_links") =>
  Number((await pool.query<{ count: string }>(`SELECT count(*) FROM ${table}`)).rows[0]?.count);

export const fieldsOf = (reply: Reply) => reply.body.error?.details?.map(({ field }) => field);

/** From the router's own list, every route about a thing with an id, so that one added later is tried, too. */
export function routesWithIds(deps: Partial<AccountsRouterDeps>) {
  return createAccountsRouter(deps as AccountsRouterDeps)
    .stack.flatMap(({ route }) =>
      route === undefined ? [] : route.stack.map(({ method }) => ({ method: method.toUpperCase(), path: route.path })),
    )
    .filter(({ path }) => path.includes(":"));
}
