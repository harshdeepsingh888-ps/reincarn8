import cors from "cors";
import express, { type Express, type RequestHandler } from "express";

import { errorHandler, notFoundHandler } from "./middleware/error.middleware";
import { gzipResponses } from "./middleware/gzip-responses";
import type { RateLimitClock } from "./middleware/rate-limit";
import { createRequestLimits, warnOnceOnForwardedFor, type RateLimitSettings } from "./middleware/request-limits";
import { createAccountsRouter, type AccountsRouterDeps } from "./modules/accounts/accounts.routes";
import { createApiKeyAuth, createReadAuth, type ApiKeyAuthDeps } from "./modules/auth/auth.middleware";
import { POLAR_WEBHOOK_PATH, polarMessages } from "./modules/billing/billing.routes";
import { createOtlpRouter } from "./modules/otlp/otlp.routes";
import { createScoresRouter, type ScoresRouterDeps } from "./modules/scores/scores.routes";
import { createTestRunsRouter } from "./modules/test-runs/test-runs.routes";
import type { TestRunsService } from "./modules/test-runs/test-runs.service";
import { createTracingRouter, type TracingRouterDeps } from "./modules/tracing/tracing.routes";
import { createUiNotBuiltRouter, createUiRouter, securityHeaders } from "./web/web-ui";

/** Everything under /v1: API-key authentication plus the trace routes. */
export type V1Deps = ApiKeyAuthDeps & TracingRouterDeps;

/** GET /healthz: whether the server can reach its database. */
export interface HealthDeps {
  /** Resolves when the database answers; rejects otherwise. */
  ping(): Promise<void>;
  /** How long to wait for the ping before answering 503. Default 2000 ms. */
  timeoutMs?: number;
  /** For tests: when a check started, to share it. */
  clock?: RateLimitClock;
}

const DEFAULT_HEALTH_TIMEOUT_MS = 2000;
/** Every /healthz in this long after a check gets that check's answer. */
export const HEALTH_SHARE_MS = 1000;

/** Whether ping resolved within timeoutMs. Never throws. */
async function healthy({ ping, timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS }: HealthDeps): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([ping().then(() => true, () => false), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** Traces hold prompts and outputs: no browser or proxy keeps a copy. */
const noStore: RequestHandler = (_request, response, next) => {
  response.setHeader("Cache-Control", "no-store");
  next();
};

/**
 * Each API is mounted only when its dependencies are given, so a test can
 * build an app with just the routes it exercises. server.ts passes all of
 * them.
 */
export interface AppDeps {
  v1?: V1Deps;
  health?: HealthDeps;
  /** Accounts: the /api routes, and /v1 read with a signed-in person's session. */
  accounts?: AccountsRouterDeps;
  /** What replay tests came to in CI, under /v1/test-runs. Needs `v1`. */
  testRuns?: TestRunsService;
  /** How good the runs were, under /v1/traces/:traceId/scores. Needs `v1`. */
  scores?: ScoresRouterDeps;
  /**
   * The web UI's build (packages/web/dist), served at /. With built false,
   * pages a browser asks for get a page saying how to build it instead.
   */
  ui?: { dir: string; built?: boolean };
  /**
   * Rate limits; none when absent (REINCARN8_RATE_LIMIT=off, and tests that
   * do not exercise them).
   */
  rateLimits?: RateLimitSettings;
  /**
   * REINCARN8_TRUST_PROXY: how many reverse proxies stand in front of the
   * server. With 0 or absent, X-Forwarded-For is ignored and a client is
   * known by its connection's address.
   */
  trustProxyHops?: number;
  /**
   * REINCARN8_CORS_ORIGINS: the other origins whose pages may call the API
   * from a browser, or "*" for any. Absent: none, so only the server's own
   * pages (the UI it serves) can.
   */
  corsOrigins?: "*" | readonly string[];
}

/**
 * Builds the app from injected dependencies. Nothing imported here touches
 * the database, so tests can build an app without PostgreSQL; server.ts is
 * the one place that wires in the real services.
 */
export function createApp(deps: AppDeps): Express {
  const app = express();

  app.disable("x-powered-by");
  if (deps.trustProxyHops !== undefined && deps.trustProxyHops > 0) {
    // A hop count, never `true`: with true, Express takes the leftmost
    // X-Forwarded-For address, which the client writes itself.
    app.set("trust proxy", deps.trustProxyHops);
  }
  app.use(securityHeaders);
  const limits = deps.rateLimits === undefined ? undefined : createRequestLimits(deps.rateLimits);
  if (limits !== undefined && !(deps.trustProxyHops !== undefined && deps.trustProxyHops > 0)) {
    app.use(warnOnceOnForwardedFor(deps.rateLimits?.warn));
  }
  if (deps.accounts !== undefined) {
    // Before CORS: another origin's page never reads or changes accounts.
    app.use("/api", noStore, ...(limits === undefined ? [] : [limits.accounts]), createAccountsRouter(deps.accounts));
  }
  if (deps.accounts?.billing !== undefined) {
    app.post(POLAR_WEBHOOK_PATH, noStore, ...(limits === undefined ? [] : [limits.accounts]), ...polarMessages(deps.accounts.billing));
  }
  if (deps.corsOrigins !== undefined) {
    app.use(cors(deps.corsOrigins === "*" ? undefined : { origin: [...deps.corsOrigins] }));
  }

  // Liveness: the process answers. Touches nothing else.
  app.get("/health", (_request, response) => {
    response.status(200).json({ status: "ok" });
  });

  // Readiness, for container health checks and load balancers: the
  // database answers too. No authentication, and nothing in the answer
  // but the status: no versions, no error text. Not rate-limited, but
  // callers share one check a second, so a flood of them costs the
  // database one query a second.
  const health = deps.health;
  if (health !== undefined) {
    const clock = health.clock ?? { now: () => Date.now() };
    let shared: { startedMs: number; result: Promise<boolean> } | undefined;
    app.get("/healthz", async (_request, response) => {
      const now = clock.now();
      if (shared === undefined || now - shared.startedMs >= HEALTH_SHARE_MS || now < shared.startedMs) {
        // healthy() settles within its timeout, so a hung ping holds no one past it.
        shared = { startedMs: now, result: healthy(health) };
      }
      const ok = await shared.result;
      response
        .status(ok ? 200 : 503)
        .set("Cache-Control", "no-store")
        .json({ status: ok ? "ok" : "unavailable" });
    });
  }

  if (deps.v1 !== undefined) {
    // Authentication runs before any body is parsed, so an anonymous client
    // cannot make the server read a multi-megabyte body. Each /v1 route
    // parses its own body, with its own size limit.
    const auth = createApiKeyAuth(deps.v1, limits?.wrongKey);
    // The viewer reads /v1 with a session; exporters send with a key only.
    const readAuth = deps.accounts === undefined ? auth : createReadAuth(auth, deps.accounts.accounts, limits?.wrongKey);
    // Before authentication, so that errors carry it too.
    app.use(["/v1", "/otlp"], noStore);
    // Large answers (a trace of thousands of spans is megabytes of JSON) go gzipped to clients that ask.
    app.use("/v1", gzipResponses());
    // Per-caller limits after authentication and before any body is read.
    app.use("/v1", ...(limits === undefined ? [readAuth] : [readAuth, limits.v1]));
    if (deps.testRuns !== undefined) {
      app.use("/v1/test-runs", createTestRunsRouter(deps.testRuns));
    }
    if (deps.scores !== undefined) {
      app.use("/v1/traces", createScoresRouter(deps.scores));
    }
    app.use("/v1", createTracingRouter(deps.v1));
    // OpenTelemetry exporters: the same key, validation, limits and storage.
    app.use("/otlp", createOtlpRouter(auth, deps.v1, limits?.ingest));
  }

  if (deps.ui !== undefined) {
    // After the API, so an API path never reaches it.
    app.use(deps.ui.built === false ? createUiNotBuiltRouter(deps.ui.dir) : createUiRouter(deps.ui.dir));
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
