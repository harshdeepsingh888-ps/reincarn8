import type { Request, RequestHandler } from "express";

import { RECENT_KEY_TTL_MS, type WrongKeyLimit } from "../modules/auth/auth.middleware";
import { RateLimitedError } from "../shared/errors";
import { addressKey, RecentSet, TokenBuckets, type RateLimitClock } from "./rate-limit";

/** Requests a minute with a wrong or missing key, per address. */
export const DEFAULT_WRONG_KEY_PER_MINUTE = 30;
/** POST /v1/spans and POST /otlp/v1/traces together, per API key. */
export const DEFAULT_INGEST_PER_MINUTE = 1200;
/** GET /v1/diff, /cassette and a whole trace with payloads together, per API key. */
export const DEFAULT_HEAVY_PER_MINUTE = 120;
/** Every other /v1 GET, per API key. */
export const DEFAULT_READ_PER_MINUTE = 600;

export interface RateLimitSettings {
  wrongKeyPerMinute?: number;
  ingestPerMinute?: number;
  heavyPerMinute?: number;
  readPerMinute?: number;
  /** For tests. */
  clock?: RateLimitClock;
  /** Entries each limiter keeps at most. For tests. */
  maxEntries?: number;
  /** Where the one X-Forwarded-For warning goes. console.warn by default. */
  warn?: (message: string) => void;
}

interface Limit {
  buckets: TokenBuckets;
  /** What the limit counts, for the 429's message. */
  counts: string;
}

/** Requests to /api a minute, per address. A page of the viewer makes one or two. */
export const DEFAULT_ACCOUNTS_PER_MINUTE = 600;

/** The limiters of one app: built once in createApp, so two apps never share counts. */
export interface RequestLimits {
  wrongKey: WrongKeyLimit;
  /** For POST /v1/spans and POST /otlp/v1/traces. */
  ingest: RequestHandler;
  /** For everything else under /v1, after authentication. */
  v1: RequestHandler;
  /** For everything under /api, before anything is looked up. */
  accounts: RequestHandler;
}

/** GET /v1/traces/:traceId, and not one of its sub-paths. */
const WHOLE_TRACE = /^\/traces\/[^/]+\/?$/;
const CASSETTE = /^\/traces\/[^/]+\/cassette\/?$/;

/** Whether a /v1 request (path relative to /v1) is one of the expensive reads. */
export function isHeavyRead(request: Pick<Request, "method" | "path" | "query">): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return false;
  }
  // Express matches routes regardless of case, so /v1/TRACES/:id is the same route.
  const path = request.path.toLowerCase();
  if (path === "/diff" || path === "/diff/" || CASSETTE.test(path)) {
    return true;
  }
  return WHOLE_TRACE.test(path) && request.query.payloads !== "false";
}

function limitBy(choose: (request: Request) => Limit): RequestHandler {
  return (request, _response, next) => {
    const limit = choose(request);
    // Set by the authentication, which runs first.
    const { key, name } = request.caller ?? { key: "", name: "API key" };
    const taken = limit.buckets.take(key);
    if (!taken.ok) {
      throw new RateLimitedError(
        `This ${name} sent more than ${limit.buckets.perMinute} ${limit.counts} a minute; retry in ${taken.retryAfterSeconds} s`,
        taken.retryAfterSeconds,
      );
    }
    next();
  };
}

/** `addresses` is how many the header has: each proxy adds one, after those the client wrote. */
export const forwardedForWarning = (addresses: number) =>
  "A request came through a proxy (it has X-Forwarded-For), but REINCARN8_TRUST_PROXY is not set, so the server " +
  "counts every client behind that proxy as one address, with one wrong-key rate limit for them all. Behind a " +
  "reverse proxy, set REINCARN8_TRUST_PROXY to the number of proxies in front of the server, such as 1 " +
  `(docs/SELF_HOSTING.md#behind-a-reverse-proxy). This request had ${addresses} address${addresses === 1 ? "" : "es"} in the header, ` +
  "one for each proxy unless its client wrote some too. This is logged once.";

/**
 * Logs forwardedForWarning the first time a request brings X-Forwarded-For,
 * for a server with rate limits on and no REINCARN8_TRUST_PROXY: a server
 * already behind a proxy before the limits came. Neither the address nor the
 * header's value goes in the log.
 */
export function warnOnceOnForwardedFor(warn: (message: string) => void = (message) => console.warn(message)): RequestHandler {
  let warned = false;
  return (request, _response, next) => {
    const forwarded = warned ? undefined : request.get("x-forwarded-for");
    if (forwarded !== undefined) {
      warned = true;
      warn(forwardedForWarning(forwarded.split(",").length));
    }
    next();
  };
}

export function createRequestLimits(settings: RateLimitSettings): RequestLimits {
  const options = { clock: settings.clock, maxEntries: settings.maxEntries };
  const ingest: Limit = {
    buckets: new TokenBuckets(settings.ingestPerMinute ?? DEFAULT_INGEST_PER_MINUTE, options),
    counts: "span exports (POST /v1/spans and /otlp/v1/traces together)",
  };
  const heavy: Limit = {
    buckets: new TokenBuckets(settings.heavyPerMinute ?? DEFAULT_HEAVY_PER_MINUTE, options),
    counts: "diffs, cassettes and whole traces with payloads",
  };
  const read: Limit = {
    buckets: new TokenBuckets(settings.readPerMinute ?? DEFAULT_READ_PER_MINUTE, options),
    counts: "other /v1 requests",
  };
  // request.ip is the socket's address, or with REINCARN8_TRUST_PROXY the
  // one the trusted proxies give in X-Forwarded-For.
  const addressOf = (request: Request) => addressKey(request.ip);
  const accounts = new TokenBuckets(DEFAULT_ACCOUNTS_PER_MINUTE, options);
  return {
    accounts: (request, _response, next) => {
      const taken = accounts.take(addressOf(request));
      if (!taken.ok) {
        throw new RateLimitedError(
          `This address sent more than ${accounts.perMinute} requests a minute; retry in ${taken.retryAfterSeconds} s`,
          taken.retryAfterSeconds,
        );
      }
      next();
    },
    wrongKey: {
      failures: new TokenBuckets(settings.wrongKeyPerMinute ?? DEFAULT_WRONG_KEY_PER_MINUTE, options),
      recentKeys: new RecentSet(RECENT_KEY_TTL_MS, options),
      addressOf,
    },
    ingest: limitBy(() => ingest),
    v1: limitBy((request) => {
      const path = request.path.toLowerCase();
      if (request.method === "POST" && (path === "/spans" || path === "/spans/")) {
        return ingest;
      }
      return isHeavyRead(request) ? heavy : read;
    }),
  };
}
