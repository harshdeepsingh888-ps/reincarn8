import type { Request, RequestHandler } from "express";

import type { RecentSet, TokenBuckets } from "../../middleware/rate-limit";
import { NotFoundError, RateLimitedError, UnauthorizedError, ValidationError } from "../../shared/errors";
import { isUuid } from "../../shared/validation";
import type { AccountsService } from "../accounts/accounts.service";
import { sessionTokenOf } from "../accounts/session-cookie";
import { hashToken, isWellFormedToken } from "../accounts/tokens";
import type { ProjectId } from "../tracing/types";
import { hashApiKey, isWellFormedApiKey, parseBearerToken } from "./api-keys";

declare global {
  // Declaration merging is the typed way to attach request-scoped data in
  // Express; the alternative, response.locals, is typed as `any`.
  namespace Express {
    interface Request {
      /** Set by the authentication below on every request it lets through. */
      projectId?: ProjectId;
      /** Set with projectId: whom the per-caller rate limits count, and what a 429 calls them. */
      caller?: { key: string; name: "API key" | "account" };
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

/**
 * Looks up a credential under the limit: what `lookup` finds, or null when
 * the credential is no good, which counts. `hash` is the credential's, or
 * undefined for one that is missing or malformed.
 */
async function lookUp<Found>(
  limit: WrongKeyLimit | undefined,
  request: Request,
  hash: string | undefined,
  what: string,
  lookup: () => Promise<Found | null>,
): Promise<Found | null> {
  if (limit === undefined) {
    return lookup();
  }
  const { failures, recentKeys } = limit;
  const address = limit.addressOf(request);
  const remembered = hash !== undefined && recentKeys.has(hash);

  // A token for this attempt, given back below if the credential works, or
  // if it could not be looked up. Held during the lookup, so at most the
  // limit's worth of lookups run at once per address.
  let charged: string | undefined;
  if (!remembered) {
    const taken = failures.take(address);
    if (!taken.ok) {
      throw new RateLimitedError(
        `Too many requests with ${what} from this address (the limit is ${failures.perMinute} a minute); ` +
          `retry in ${taken.retryAfterSeconds} s with a valid one`,
        taken.retryAfterSeconds,
      );
    }
    charged = taken.charged;
  }

  let found: Found | null;
  try {
    found = await lookup();
  } catch (error) {
    // The database failed, not the credential: it does not count.
    if (charged !== undefined) {
      failures.refund(charged);
    }
    throw error;
  }
  if (hash === undefined) {
    return found;
  }
  if (found === null) {
    if (remembered) {
      // Revoked or ended since it last worked: it counts as a failure from now on.
      recentKeys.delete(hash);
      failures.take(address);
    }
    return null;
  }
  if (charged !== undefined) {
    failures.refund(charged);
  }
  recentKeys.add(hash);
  return found;
}

/** Which project a signed-in person reads: its id. An API key needs none, for it has one project. */
export const PROJECT_HEADER = "X-Reincarn8-Project";

/** What reading with a session needs of the accounts. */
export type SessionReads = Pick<AccountsService, "findUser" | "canReadProject">;

/**
 * Lets the viewer read with a person's session where it has no API key:
 * a GET with no Authorization header and with the session's cookie, for the
 * project PROJECT_HEADER names. Everything else goes to `apiKeyAuth`. So a
 * session never sends spans, and a request with a key is what it was.
 *
 * A cookie that is no session counts against the address as a wrong key does.
 */
export function createReadAuth(apiKeyAuth: RequestHandler, sessions: SessionReads, limit?: WrongKeyLimit): RequestHandler {
  return async (request, response, next) => {
    const token = sessionTokenOf(request);
    const reads = request.method === "GET" || request.method === "HEAD";
    if (!reads || request.get("authorization") !== undefined || token === undefined) {
      await apiKeyAuth(request, response, next);
      return;
    }

    const hash = isWellFormedToken(token) ? hashToken(token) : undefined;
    const user = await lookUp(limit, request, hash, "an ended session", () => sessions.findUser(token));
    if (user === null) {
      throw new UnauthorizedError("Your session has ended; sign in again");
    }
    const projectId = request.get(PROJECT_HEADER);
    if (!isUuid(projectId)) {
      throw new ValidationError(`Say which project to read: send its id in ${PROJECT_HEADER}`);
    }
    if (!(await sessions.canReadProject(user, projectId))) {
      // The same for a project of another workspace as for none: neither is theirs to know of.
      throw new NotFoundError("No project has this id");
    }
    request.projectId = projectId;
    request.caller = { key: `account ${user.id}`, name: "account" };
    next();
  };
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
    const projectId = await lookUp(limit, request, keyHash, "a wrong or missing API key", async () =>
      key === null ? null : deps.findProjectIdByApiKey(key),
    );
    if (key === null) {
      throw new UnauthorizedError('Missing API key: send "Authorization: Bearer <api key>"');
    }
    if (projectId === null) {
      throw new UnauthorizedError("Invalid or revoked API key");
    }
    request.projectId = projectId;
    request.caller = { key: keyHash ?? hashApiKey(key), name: "API key" };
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
