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
}

interface Limit {
  buckets: TokenBuckets;
  /** What the limit counts, for the 429's message. */
  counts: string;
}

/** The limiters of one app: built once in createApp, so two apps never share counts. */
export interface RequestLimits {
  wrongKey: WrongKeyLimit;
  /** For POST /v1/spans and POST /otlp/v1/traces. */
  ingest: RequestHandler;
  /** For everything else under /v1, after authentication. */
  v1: RequestHandler;
}

/** GET /v1/traces/:traceId, and not one of its sub-paths. */
const WHOLE_TRACE = /^\/traces\/[^/]+\/?$/;
const CASSETTE = /^\/traces\/[^/]+\/cassette\/?$/;

/** Whether a /v1 request (path relative to /v1) is one of the expensive reads. */
export function isHeavyRead(request: Pick<Request, "method" | "path" | "query">): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return false;
  }
  const { path } = request;
  if (path === "/diff" || path === "/diff/" || CASSETTE.test(path)) {
    return true;
  }
  return WHOLE_TRACE.test(path) && request.query.payloads !== "false";
}

function limitBy(choose: (request: Request) => Limit): RequestHandler {
  return (request, _response, next) => {
    const limit = choose(request);
    // Set by the API-key middleware, which runs first.
    const key = request.apiKeyHash ?? "";
    const taken = limit.buckets.take(key);
    if (!taken.ok) {
      throw new RateLimitedError(
        `This API key sent more than ${limit.buckets.perMinute} ${limit.counts} a minute; retry in ${taken.retryAfterSeconds} s`,
        taken.retryAfterSeconds,
      );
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
  return {
    wrongKey: {
      failures: new TokenBuckets(settings.wrongKeyPerMinute ?? DEFAULT_WRONG_KEY_PER_MINUTE, options),
      recentKeys: new RecentSet(RECENT_KEY_TTL_MS, options),
      // request.ip is the socket's address, or with REINCARN8_TRUST_PROXY
      // the one the trusted proxies give in X-Forwarded-For.
      addressOf: (request) => addressKey(request.ip),
    },
    ingest: limitBy(() => ingest),
    v1: limitBy((request) => {
      if (request.method === "POST" && (request.path === "/spans" || request.path === "/spans/")) {
        return ingest;
      }
      return isHeavyRead(request) ? heavy : read;
    }),
  };
}
