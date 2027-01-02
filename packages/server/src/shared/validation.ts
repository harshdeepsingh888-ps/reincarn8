import { ValidationError } from "./errors";

/**
 * Small request-parsing helpers shared by every API module. Request data
 * arrives as `unknown`; these narrow it without casts.
 */

export const DEFAULT_LIST_LIMIT = 20;
export const MAX_LIST_LIMIT = 100;

/** A plain JSON object: not null and not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** PostgreSQL's text and jsonb hold no U+0000, and no half of a surrogate pair. */
export const storable = (text: string): string => text.replace(/\u0000|\p{Surrogate}/gu, "\uFFFD");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A UUID as PostgreSQL's gen_random_uuid() writes them: anything else in a query would be a 500. */
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/**
 * `?limit=` for list endpoints. Values outside 1..MAX_LIST_LIMIT are
 * rejected rather than clamped, so a client never silently gets fewer
 * items than it asked for. A repeated parameter arrives as an array and is
 * rejected too.
 */
export function parseListLimit(value: unknown): number {
  if (value === undefined) {
    return DEFAULT_LIST_LIMIT;
  }

  if (typeof value === "string" && /^\d+$/.test(value)) {
    const limit = Number(value);
    if (limit >= 1 && limit <= MAX_LIST_LIMIT) {
      return limit;
    }
  }

  throw new ValidationError(`limit must be an integer from 1 to ${MAX_LIST_LIMIT}`);
}
