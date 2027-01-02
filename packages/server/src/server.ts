import "./config/env";

import type { AddressInfo } from "node:net";

import { createApp } from "./app";
import { checkDatabaseConnection, pool } from "./config/db";
import { parseIngestMaxBodyBytes, parseServerStorage, parseWorkspaceLimits, parseWorkspacesPerPerson, type WorkspaceLimits } from "./config/limits";
import { runMigrations } from "./config/migrate";
import { parsePolarSettings, type PolarSettings } from "./config/polar-settings";
import { parseAlertOrigins, parseCorsOrigins, parseIngestRateLimit, parseRateLimitSetting, parseTrustProxy } from "./config/security-settings";
import { parseSignInSettings, PROVIDER_NAMES, PROVIDERS, type SignInSettings } from "./config/sign-in-settings";
import { createAccountsRepository } from "./modules/accounts/accounts.repo";
import { createAccountsService, createSetupCode } from "./modules/accounts/accounts.service";
import { createGitHub } from "./modules/accounts/github";
import { createGoogle } from "./modules/accounts/google";
import { createIdentitiesService } from "./modules/accounts/identities.service";
import { createKeysService } from "./modules/accounts/keys.service";
import { createPeopleService } from "./modules/accounts/people.service";
import { createRunsService } from "./modules/accounts/runs.service";
import { setupLinkMessage } from "./modules/accounts/setup-link";
import { createSharedRunsService, type RunReader } from "./modules/accounts/shared-runs.service";
import { callbackPath, type SharedServer } from "./modules/accounts/shared-server.routes";
import { createWorkspacesService } from "./modules/accounts/workspaces.service";
import { createAlertChecks } from "./modules/alerts/alert-checks";
import { createAlertsService } from "./modules/alerts/alerts.service";
import { createWebhooks } from "./modules/alerts/webhooks";
import { findProjectIdByApiKey } from "./modules/auth/api-keys.service";
import { createFirstKeyIfNone, describeFirstKeyError, firstKeyMessage, parseFirstKeySetting } from "./modules/auth/first-key";
import { describePricing, loadPricing, type Pricing } from "./modules/pricing/pricing.config";
import { parseRetentionDays, startRetention } from "./modules/retention/retention";
import { createSamplesService } from "./modules/samples/samples.service";
import { createScoresService } from "./modules/scores/scores.service";
import { createRunSearch } from "./modules/tracing/run-search";
import { createTestRunsService } from "./modules/test-runs/test-runs.service";
import { createTracingRepository } from "./modules/tracing/tracing.repo";
import { createTrends } from "./modules/tracing/trends";
import {
  getCassette,
  getDiff,
  getSpan,
  getTraceDetail,
  getTraceOutline,
  ingestSpans,
  listTraces,
} from "./modules/tracing/tracing.service";
import { POLAR_WEBHOOK_PATH, type Billing } from "./modules/billing/billing.routes";
import { createPlansService, startPlanChecks } from "./modules/billing/plans.service";
import { createPolar } from "./modules/billing/polar";
import { createUsageRepository } from "./modules/usage/usage.repo";
import { createUsageService } from "./modules/usage/usage.service";
import { describeError } from "./shared/describe-error";
import { findUiDir } from "./web/web-ui";

const DEFAULT_PORT = 4000;
/** This machine only. The Docker image sets HOST=0.0.0.0. */
const DEFAULT_HOST = "127.0.0.1";

/** The address to listen on, from HOST. */
function getHost(): string {
  return process.env.HOST?.trim() || DEFAULT_HOST;
}

function getPort(): number {
  const configuredPort = process.env.PORT;

  if (configuredPort === undefined) {
    return DEFAULT_PORT;
  }

  const port = Number(configuredPort);

  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid PORT value: ${configuredPort}`);
  }

  return port;
}

/** The address the server got, as a URL, and who can reach it when that is everyone. */
function describeAddress({ address, family, port }: AddressInfo): string {
  const url = `http://${family === "IPv6" ? `[${address}]` : address}:${port}`;
  return address === "0.0.0.0" || address === "::" ? `${url}, on every network interface` : url;
}

function describeListenError(error: NodeJS.ErrnoException, host: string, port: number): string {
  switch (error.code) {
    case "EADDRINUSE":
      return `port ${port} is already in use. Stop the program that uses it, or set PORT to another port.`;
    case "EADDRNOTAVAIL":
    case "ENOTFOUND":
      return `HOST=${host} is not an address of this machine. Unset it, or set it to 127.0.0.1 or 0.0.0.0.`;
    default:
      return error.message;
  }
}

interface ServerConfig {
  host: string;
  port: number;
  ingestMaxBodyBytes: number;
  pricing: Pricing;
  /** Days to keep traces, or null to keep them forever. */
  retentionDays: number | null;
  /** REINCARN8_FIRST_KEY: make and print a key when the database has none. */
  firstKey: boolean;
  /** REINCARN8_RATE_LIMIT: on unless off. */
  rateLimit: boolean;
  /** REINCARN8_INGEST_RATE_LIMIT: span exports a minute per API key. */
  ingestPerMinute: number;
  /** REINCARN8_TRUST_PROXY: reverse proxies in front, 0 for none. */
  trustProxyHops: number;
  /** REINCARN8_CORS_ORIGINS: other origins allowed to call the API from a browser. */
  corsOrigins: "*" | string[] | undefined;
  /** REINCARN8_ALERT_ORIGINS: where alerts can go besides Slack and Discord. */
  alertOrigins: string[];
  /** REINCARN8_WORKSPACE_STEPS_PER_MONTH and REINCARN8_WORKSPACE_STORAGE_MB. */
  workspaceLimits: WorkspaceLimits;
  /** REINCARN8_STORAGE_MB: what all workspaces together can keep, in bytes; null for no limit. */
  serverBytes: number | null;
  /** REINCARN8_WORKSPACES_PER_PERSON: the most one person can own. */
  workspacesPerPerson: number;
  /** REINCARN8_GITHUB_CLIENT_ID, REINCARN8_GOOGLE_CLIENT_ID and the settings beside them; undefined to sign in with a password. */
  signIn: SignInSettings | undefined;
  /** REINCARN8_POLAR_ACCESS_TOKEN and the settings beside it; undefined to sell nothing. */
  polar: PolarSettings | undefined;
}

/**
 * Without an address pg tries localhost, where a container has nothing: the
 * server would start, look healthy and fail every request. PGHOST and the
 * variables beside it are pg's own way to give one.
 */
function requireDatabase(env: NodeJS.ProcessEnv): void {
  if (![env.DATABASE_URL, env.PGHOST, env.PGDATABASE, env.PGUSER].some((value) => value?.trim())) {
    throw new Error("DATABASE_URL is not set. Set it to the address of a PostgreSQL database, such as postgres://user:password@host:5432/reincarn8.");
  }
}

/**
 * Every setting read from the environment, checked before anything else
 * runs. REINCARN8_ESTIMATE_COSTS, REINCARN8_PRICES_FILE,
 * REINCARN8_RETENTION_DAYS, REINCARN8_FIRST_KEY, REINCARN8_RATE_LIMIT,
 * REINCARN8_INGEST_RATE_LIMIT, REINCARN8_TRUST_PROXY,
 * REINCARN8_CORS_ORIGINS, REINCARN8_ALERT_ORIGINS, the limits on what is
 * recorded and the settings of sign-in-settings.ts and polar-settings.ts
 * included: a mistake in any of them throws, with a message saying what is wrong.
 */
function loadConfig(): ServerConfig {
  requireDatabase(process.env);
  const signIn = parseSignInSettings(process.env);
  const workspaceLimits = parseWorkspaceLimits(process.env);
  const retentionDays = parseRetentionDays(process.env.REINCARN8_RETENTION_DAYS);
  return {
    host: getHost(),
    port: getPort(),
    ingestMaxBodyBytes: parseIngestMaxBodyBytes(process.env.INGEST_MAX_BODY_BYTES),
    pricing: loadPricing(process.env),
    retentionDays,
    firstKey: parseFirstKeySetting(process.env.REINCARN8_FIRST_KEY),
    rateLimit: parseRateLimitSetting(process.env.REINCARN8_RATE_LIMIT),
    ingestPerMinute: parseIngestRateLimit(process.env.REINCARN8_INGEST_RATE_LIMIT),
    trustProxyHops: parseTrustProxy(process.env.REINCARN8_TRUST_PROXY),
    corsOrigins: parseCorsOrigins(process.env.REINCARN8_CORS_ORIGINS),
    alertOrigins: parseAlertOrigins(process.env.REINCARN8_ALERT_ORIGINS),
    workspaceLimits,
    serverBytes: parseServerStorage(process.env),
    workspacesPerPerson: parseWorkspacesPerPerson(process.env),
    signIn,
    polar: parsePolarSettings(process.env, signIn, { limits: workspaceLimits, retentionDays }),
  };
}

function printLines(lines: string[]): void {
  for (const line of lines) {
    console.log(line);
  }
}

/**
 * Once the server listens, printed to stdout: a key for the "default"
 * project if the database has never had one, and, while nobody has an
 * account, the link that makes the owner's, new at each start. Not awaited,
 * and never fatal: the server runs on with the database down or unmigrated,
 * as before.
 */
async function printFirstSteps(host: string, port: number, { firstKey, uiServed }: { firstKey: boolean; uiServed: boolean }): Promise<void> {
  if (firstKey) {
    try {
      const issued = await createFirstKeyIfNone(pool);
      if (issued !== null) {
        printLines(firstKeyMessage(issued.key, host, port, uiServed));
      }
    } catch (error) {
      // The account's link would fail for the same reason.
      console.error(describeFirstKeyError(error));
      return;
    }
  }
  if (!uiServed) {
    return;
  }
  try {
    const code = await createSetupCode(createAccountsRepository(pool));
    if (code !== null) {
      printLines(setupLinkMessage(code, host, port));
    }
  } catch (error) {
    console.error(
      `Reincarn8: could not make the link that creates the first account: ${describeError(error)}. Restart the server to try again.`,
    );
  }
}

const PROVIDERS_BY_NAME = { github: createGitHub, google: createGoogle };

function sharedServer({ clients, publicUrl, ...rest }: SignInSettings): SharedServer {
  const providers: SharedServer["providers"] = {};
  for (const at of PROVIDERS) {
    const client = clients[at];
    if (client !== undefined) {
      providers[at] = PROVIDERS_BY_NAME[at]({ ...client, callbackUrl: `${publicUrl}${callbackPath(at)}` });
    }
  }
  return { ...rest, providers, identities: createIdentitiesService(pool, rest), publicUrl };
}

function billingWith({ accessToken, webhookSecret, productId, sandbox, limits, retentionDays }: PolarSettings, publicUrl: string): Billing {
  const polar = createPolar({ accessToken, productId, sandbox });
  return { plans: createPlansService(pool, { polar, limits, keptDays: retentionDays, publicUrl }), webhookSecret, productId };
}

/** What a workspace can do, for the log. */
function describeLimits({ steps, bytes }: WorkspaceLimits): string {
  const most = [
    ...(steps === null ? [] : [`records ${steps.toLocaleString("en-US")} steps a month`]),
    ...(bytes === null ? [] : [`keeps ${(bytes / 1_000_000).toLocaleString("en-US")} MB`]),
  ];
  return most.length === 0 ? "has no limits" : `${most.join(" and ")} at most`;
}

/** Once a server that many teams share listens: what its clients at GitHub and Google need, and whether anyone can get in. */
async function printSharedServer({ clients, publicUrl, signUp }: SignInSettings, { identities }: SharedServer): Promise<void> {
  const used = PROVIDERS.filter((at) => clients[at] !== undefined);
  printLines([
    `People sign in with ${used.map((at) => PROVIDER_NAMES[at]).join(" or ")}, at ${publicUrl}. ${signUp === "open" ? "Anyone can make an account." : "Only someone with an invite can make an account."}`,
    ...used.map((at) => `${at === "github" ? "The OAuth app's authorization callback URL at GitHub" : "The client's authorized redirect URI at Google"} has to be ${publicUrl}${callbackPath(at)}`),
  ]);
  if (signUp === "invited" && !(await identities.hasAccounts().catch(() => true))) {
    console.warn("Nobody can sign in yet: there is no account that could invite one. Start once with REINCARN8_SIGN_UP=open and make yours.");
  }
}

function startServer(config: ServerConfig): void {
  const { host, port, ingestMaxBodyBytes, pricing, retentionDays, firstKey } = config;
  console.log(describePricing(pricing));
  if (!config.rateLimit) {
    console.log("Rate limits are off (REINCARN8_RATE_LIMIT=off).");
  }
  if (retentionDays !== null) {
    console.log(
      `Retention: traces that started more than ${retentionDays} day${retentionDays === 1 ? "" : "s"} ago are deleted hourly, first a minute after start.`,
    );
  }
  const usage = createUsageService(createUsageRepository(pool), {
    limits: config.workspaceLimits,
    paidLimits: config.polar?.limits,
    serverBytes: config.serverBytes,
    keptDays: retentionDays,
    paidKeptDays: config.polar?.retentionDays,
  });
  if (config.workspaceLimits.steps !== null || config.workspaceLimits.bytes !== null) {
    console.log(`Limits: a workspace ${describeLimits(config.workspaceLimits)}.`);
  }
  if (config.polar !== undefined) {
    const longer = config.polar.retentionDays === null ? "" : ` Its traces are deleted after ${config.polar.retentionDays} days.`;
    console.log(`Paid plan: a workspace whose owner pays ${describeLimits(config.polar.limits)}.${longer}${config.polar.sandbox ? " Polar's sandbox: nobody pays with real money." : ""}`);
  }
  if (config.serverBytes !== null) {
    console.log(`Limits: all workspaces together keep ${(config.serverBytes / 1_000_000).toLocaleString("en-US")} MB at most.`);
  }
  const tracing = {
    repository: createTracingRepository(pool),
    estimateCosts: pricing.estimateCosts,
    priceIndex: pricing.index,
  };
  const ui = findUiDir();
  if (!ui.built) {
    console.log(
      `The web UI is not built (no index.html in ${ui.dir}), so only the API is served. Run npm run build, then restart the server.`,
    );
  }

  const shared = config.signIn === undefined ? undefined : sharedServer(config.signIn);
  // parsePolarSettings takes none without a shared server.
  const billing = config.polar === undefined || shared === undefined ? undefined : billingWith(config.polar, shared.publicUrl);
  const reader: RunReader = {
    getTraceOutline: (projectId, traceId) => getTraceOutline(projectId, traceId, tracing),
    getSpan: (projectId, traceId, spanId) => getSpan(projectId, traceId, spanId, tracing),
  };

  const webhooks = createWebhooks({ origins: config.alertOrigins });
  const alertChecks = createAlertChecks({ pool, webhooks });

  // The real PostgreSQL repositories; API keys use their service's default.
  const scores = createScoresService(pool, alertChecks.noticed);
  const app = createApp({
    v1: {
      findProjectIdByApiKey: (key) => findProjectIdByApiKey(key),
      ingestSpans: async (projectId, spans) => {
        const result = await ingestSpans(projectId, spans, tracing);
        alertChecks.noticed(projectId);
        return result;
      },
      listTraces: (projectId, query) => listTraces(projectId, query, tracing),
      searchTraces: createRunSearch(pool),
      getTrends: createTrends(pool),
      getTraceDetail: (projectId, traceId) => getTraceDetail(projectId, traceId, tracing),
      ...reader,
      getCassette: (projectId, traceId) => getCassette(projectId, traceId, tracing),
      getDiff: (projectId, base, head) => getDiff(projectId, base, head, tracing),
      pricing: pricing.info,
      ingestMaxBodyBytes,
      checkRoom: usage.checkRoom,
    },
    testRuns: createTestRunsService(pool),
    scores: { scores, checkRoom: usage.checkRoom },
    accounts: {
      accounts: createAccountsService(createAccountsRepository(pool)),
      keys: createKeysService(pool),
      people: createPeopleService(pool),
      workspaces: createWorkspacesService(pool, { mostOwned: config.workspacesPerPerson }),
      runs: createRunsService(pool),
      samples: createSamplesService(pool, {
        ingestSpans: (projectId, spans) => ingestSpans(projectId, spans, tracing),
        checkRoom: usage.checkRoom,
      }),
      sharedRuns: createSharedRunsService(pool, reader),
      scores,
      usage,
      alerts: createAlertsService(pool, webhooks),
      shared,
      billing,
    },
    ui: { dir: ui.dir, built: ui.built },
    health: { ping: checkDatabaseConnection },
    rateLimits: config.rateLimit ? { ingestPerMinute: config.ingestPerMinute } : undefined,
    trustProxyHops: config.trustProxyHops,
    corsOrigins: config.corsOrigins,
  });

  // Express calls this on failure too, with the error.
  const server = app.listen(port, host, (error?: NodeJS.ErrnoException) => {
    if (error !== undefined) {
      console.error(`Reincarn8 did not start: ${describeListenError(error, host, port)}`);
      process.exitCode = 1;
      return;
    }
    if (retentionDays !== null) {
      startRetention({ pool, days: retentionDays, paidDays: config.polar?.retentionDays });
    }
    const bound = server.address() as AddressInfo;
    console.log(`Reincarn8 listening on ${describeAddress(bound)} (${ui.built ? "UI and API" : "API only"})`);
    if (billing !== undefined) {
      startPlanChecks(billing.plans);
      console.log(`Polar's webhook endpoint has to be ${shared?.publicUrl}${POLAR_WEBHOOK_PATH}, for the event customer.state_changed`);
    }
    if (config.signIn !== undefined && shared !== undefined) {
      // No first key and no setup link: everyone makes their own.
      void printSharedServer(config.signIn, shared);
    } else {
      void printFirstSteps(host, bound.port, { firstKey, uiServed: ui.built });
    }
  });
}

/**
 * With MIGRATE_ON_START=1, applies pending migrations first, and does not
 * start at all if they fail: a server on a schema it does not expect would
 * fail later and less clearly. Migrations take an advisory lock, so
 * several replicas starting at once apply each migration once.
 */
async function main(): Promise<void> {
  let config: ServerConfig;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(`Reincarn8 did not start: ${describeError(error)}`);
    process.exitCode = 1;
    return;
  }
  if (process.env.MIGRATE_ON_START === "1") {
    try {
      const applied = await runMigrations();
      console.log(
        applied.length === 0
          ? "MIGRATE_ON_START: no pending migrations."
          : `MIGRATE_ON_START: applied ${applied.length} migration(s): ${applied.join(", ")}`,
      );
    } catch (error) {
      console.error(
        `MIGRATE_ON_START: the migrations failed, so the server does not start: ${describeError(error)}`,
      );
      process.exitCode = 1;
      return;
    }
  }
  startServer(config);
}

void main();
