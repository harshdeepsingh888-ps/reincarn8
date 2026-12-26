import type { Request, RequestHandler } from "express";

import type { RecentSet, TokenBuckets } from "../../middleware/rate-limit";
import { RateLimitedError, UnauthorizedError } from "../../shared/errors";
import type { ProjectId } from "../tracing/types";
import { hashApiKey, isWellFormedApiKey, parseBearerToken } from "./api-keys";

declare global {
  // Declaration merging is the typed way to attach request-scoped data in
  // Express; the alternative, response.locals, is typed as `any`.
  namespace Express {
    interface Request {
      /** Set by the API-key middleware on every authenticated request. */
      projectId?: ProjectId;
      /** The key's SHA-256, set with projectId: what per-key rate limits count by. */
      apiKeyHash?: string;
    }
  }
}

export interface ApiKeyAuthDeps {
  findProjectIdByApiKey: (key: string) => Promise<ProjectId | null>;
}

/** How long a key that worked is let past the wrong-key limit. */
export const RECENT_KEY_TTL_MS = 10 * 60 * 1000;

/**
 * The limit on requests with a wrong or missing key, per address. A
 * request takes a token before its key is looked up, and gets it back if
 * the key works, so only failures count, and once an address has used up
 * its failures its next requests are refused before any database lookup.
 * A key that worked in the last 10 minutes (its hash is remembered) is let
 * through even then, and is still looked up, so a revoked key stops at once.
 */
export interface WrongKeyLimit {
  failures: TokenBuckets;
  recentKeys: RecentSet;
  /** The key the request's address is counted under. */
  addressOf: (request: Request) => string;
}

function refused(retryAfterSeconds: number, perMinute: number): RateLimitedError {
  return new RateLimitedError(
    `Too many requests with a wrong or missing API key from this address (the limit is ${perMinute} a minute); ` +
      `retry in ${retryAfterSeconds} s with a valid key`,
    retryAfterSeconds,
  );
}

/**
 * Authenticates every request it guards with `Authorization: Bearer <key>`
 * and attaches the key's project. Unknown and revoked keys get the same
 * 401 and message, so a response never reveals that a key once existed.
 */
export function createApiKeyAuth(deps: ApiKeyAuthDeps, limit?: WrongKeyLimit): RequestHandler {
  return async (request, _response, next) => {
    const key = parseBearerToken(request.get("authorization"));
    const keyHash = key !== null && isWellFormedApiKey(key) ? hashApiKey(key) : undefined;
    const remembered = keyHash !== undefined && limit !== undefined && limit.recentKeys.has(keyHash);
    const address = limit === undefined ? "" : limit.addressOf(request);

    // A token for this attempt, given back below if the key works, or if
    // it could not be looked up. Held during the lookup, so at most the
    // limit's worth of lookups run at once per address.
    let charged: string | undefined;
    if (limit !== undefined && !remembered) {
      const taken = limit.failures.take(address);
      if (!taken.ok) {
        throw refused(taken.retryAfterSeconds, limit.failures.perMinute);
      }
      charged = taken.charged;
    }

    if (key === null) {
      throw new UnauthorizedError('Missing API key: send "Authorization: Bearer <api key>"');
    }

    let projectId: ProjectId | null;
    try {
      projectId = await deps.findProjectIdByApiKey(key);
    } catch (error) {
      // The database failed, not the key: it does not count.
      if (charged !== undefined) {
        limit?.failures.refund(charged);
      }
      throw error;
    }
    if (projectId === null) {
      if (limit !== undefined && remembered && keyHash !== undefined) {
        // Revoked since it last worked: it counts as a failure from now on.
        limit.recentKeys.delete(keyHash);
        limit.failures.take(address);
      }
      throw new UnauthorizedError("Invalid or revoked API key");
    }

    if (limit !== undefined && keyHash !== undefined) {
      if (charged !== undefined) {
        limit.failures.refund(charged);
      }
      limit.recentKeys.add(keyHash);
    }
    request.projectId = projectId;
    request.apiKeyHash = keyHash ?? hashApiKey(key);
    next();
  };
}

/**
 * The authenticated project. Throws (a 500) if a route was mounted without
 * the auth middleware: a wiring bug, which must never silently fall back
 * to some default project.
 */
export function requireProjectId(request: Pick<Request, "projectId">): ProjectId {
  if (request.projectId === undefined) {
    throw new Error("No authenticated project: route is missing the API-key middleware");
  }

  return request.projectId;
}
