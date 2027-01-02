import type { Clock, FetchLike, FetchResponseLike } from "./types";

export const REQUEST_TIMEOUT_MS = 10_000;
/** Attempts per request, the first included; more while the server starts (STARTING_BUDGET_MS). */
export const MAX_ATTEMPTS = 3;
/** Backoff before the second attempt; it doubles for each one after. */
export const BASE_RETRY_DELAY_MS = 1000;
/** Upper bound on any wait, Retry-After included, so shutdown() ends. */
export const MAX_RETRY_DELAY_MS = 30_000;
/**
 * What a host answers while it starts the server: a free one that sleeps
 * when nobody uses it, a restart, a deploy. Someone is there, so a request
 * that gets one of these is tried for STARTING_BUDGET_MS, not MAX_ATTEMPTS times.
 */
export const STARTING_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);
export const STARTING_BUDGET_MS = 60_000;
/** The longest backoff while the server starts: some hosts only wake for requests that come close together. */
export const MAX_STARTING_DELAY_MS = 5000;

export type PostOutcome =
  | { kind: "ok" }
  | { kind: "unauthorized" }
  | { kind: "too_large" }
  | { kind: "rejected"; status: number; body: string }
  /** `waitable`: the server may only be starting, so waiting longer could have helped. */
  | { kind: "failed"; problem: string; attempts: number; waitable: boolean };

export interface PostRequest {
  url: string;
  headers: Record<string, string>;
  body: Uint8Array | string;
}

export interface PostDeps {
  fetch: FetchLike;
  clock: Clock;
  /** In [0, 1), for backoff jitter. */
  random: () => number;
  /** How often to try while the server does not say that it is starting; 1 never waits for it. */
  attempts: number;
  wait: (ms: number) => Promise<void>;
  /** Whether the process is about to exit: then no attempt follows the one that failed. */
  exiting: () => boolean;
  /** Called once, when the attempts are used up and the server may still be starting. */
  onStarting: (problem: string) => void;
}

/** Milliseconds to wait from a Retry-After header, or undefined. */
export function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
  if (value === null) {
    return undefined;
  }
  const text = value.trim();
  if (/^\d+$/.test(text)) {
    return Math.min(Number(text) * 1000, MAX_RETRY_DELAY_MS);
  }
  const date = Date.parse(text);
  if (Number.isNaN(date)) {
    return undefined;
  }
  return Math.min(Math.max(0, date - nowMs), MAX_RETRY_DELAY_MS);
}

async function readBody(response: FetchResponseLike): Promise<string> {
  try {
    // Read even when unused: an unread body holds on to the connection.
    return await response.text();
  } catch {
    return "";
  }
}

function readHeader(response: FetchResponseLike, name: string): string | null {
  try {
    return response.headers.get(name);
  } catch {
    return null;
  }
}

function describeFailure(error: unknown): string {
  if (error instanceof Error) {
    return error.name === "TimeoutError"
      ? `no response within ${REQUEST_TIMEOUT_MS} ms`
      : `${error.name}: ${error.message}`;
  }
  return "network error";
}

function backoffMs(attempt: number, longest: number, random: () => number): number {
  const exponential = Math.min(longest, BASE_RETRY_DELAY_MS * 2 ** (attempt - 1));
  // Half fixed, half random: spread out retries from many processes
  // without ever retrying immediately.
  return exponential / 2 + random() * (exponential / 2);
}

/**
 * Posts to the server, and tries again what may pass: no answer, a 408, a 429
 * or a 5xx, with a backoff that honors Retry-After. While the server starts (a
 * 502, 503 or 504), for a minute. Never rejects.
 */
export async function post({ url, headers, body }: PostRequest, deps: PostDeps): Promise<PostOutcome> {
  const { clock, attempts } = deps;
  const startedAt = clock.now();
  /** The server, or its host, said that it is starting. */
  let starting = false;
  for (let attempt = 1; ; attempt += 1) {
    let retryAfterMs: number | undefined;
    let problem: string;
    let timedOut = false;

    try {
      const response = await deps.fetch(url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const responseBody = await readBody(response);
      const { status } = response;

      if (status >= 200 && status < 300) {
        return { kind: "ok" };
      }
      if (status === 401) {
        return { kind: "unauthorized" };
      }
      if (status === 413) {
        return { kind: "too_large" };
      }
      if (status !== 408 && status !== 429 && status < 500) {
        return { kind: "rejected", status, body: responseBody };
      }
      retryAfterMs = parseRetryAfter(readHeader(response, "retry-after"), clock.now());
      problem = `HTTP ${status}`;
      starting ||= STARTING_STATUSES.has(status);
    } catch (error) {
      problem = describeFailure(error);
      timedOut = error instanceof Error && error.name === "TimeoutError";
    }

    if (deps.exiting()) {
      return { kind: "failed", problem, attempts: attempt, waitable: starting || timedOut };
    }
    let delay = retryAfterMs ?? backoffMs(attempt, starting ? MAX_STARTING_DELAY_MS : MAX_RETRY_DELAY_MS, deps.random);
    if (attempt >= attempts) {
      const left = startedAt + STARTING_BUDGET_MS - clock.now();
      // `attempts` is 1 after a send gave up: that one had the time already.
      if (!starting || attempts === 1 || left <= 0) {
        return { kind: "failed", problem, attempts: attempt, waitable: false };
      }
      if (attempt === attempts) {
        deps.onStarting(problem);
      }
      delay = Math.min(delay, left);
    }
    await deps.wait(delay);
  }
}
