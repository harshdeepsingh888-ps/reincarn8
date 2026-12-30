import { gzip as gzipCallback } from "node:zlib";
import { promisify } from "node:util";

import type { Report } from "./report";
import type {
  Reincarn8Stats,
  Clock,
  ExportedSpan,
  FetchLike,
  FetchResponseLike,
  TimerHandle,
} from "./types";
import { USER_AGENT } from "./version";

/** Bodies larger than this are gzipped; smaller ones are not worth it. */
export const GZIP_THRESHOLD_BYTES = 16 * 1024;
export const REQUEST_TIMEOUT_MS = 10_000;
/** Attempts per batch, the first included; more while the server starts (STARTING_BUDGET_MS). */
export const MAX_ATTEMPTS = 3;
/** Backoff before the second attempt; it doubles for each one after. */
export const BASE_RETRY_DELAY_MS = 1000;
/** Upper bound on any wait, Retry-After included, so shutdown() ends. */
export const MAX_RETRY_DELAY_MS = 30_000;
/**
 * What a host answers while it starts the server: a free one that sleeps
 * when nobody uses it, a restart, a deploy. Someone is there, so a batch
 * that gets one of these is tried for STARTING_BUDGET_MS, not MAX_ATTEMPTS times.
 */
const STARTING_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);
export const STARTING_BUDGET_MS = 60_000;
/** The longest backoff while the server starts: some hosts only wake for requests that come close together. */
export const MAX_STARTING_DELAY_MS = 5000;

const BODY_PREFIX = '{"spans":[';
const BODY_SUFFIX = "]}";
const EMPTY_BODY_BYTES = BODY_PREFIX.length + BODY_SUFFIX.length;

export interface ExporterConfig {
  endpoint: string;
  apiKey: string;
  maxQueueSize: number;
  /**
   * The most UTF-8 bytes of span JSON the queue holds; the oldest spans make
   * room, and the newest span is always queued. Unbounded when absent.
   */
  maxQueueBytes?: number;
  maxBatchSize: number;
  maxBatchBytes: number;
  flushIntervalMs: number;
}

export interface ExporterDeps {
  fetch: FetchLike;
  clock: Clock;
  report: Report;
  /** In [0, 1), for backoff jitter. */
  random?: () => number;
  gzip?: (data: Uint8Array) => Promise<Uint8Array>;
  /**
   * Subscribes to process "beforeExit"; returns the unsubscribe. A
   * parameter so tests do not touch the real process.
   */
  onBeforeExit?: (listener: () => void) => () => void;
}

export interface Exporter {
  enqueue(span: ExportedSpan): void;
  /**
   * Sends the spans queued so far. True once they are all sent or dropped;
   * false if `timeoutMs` passed first (sending goes on in the background).
   */
  flush(timeoutMs?: number): Promise<boolean>;
  /** Flushes, then stops: later spans are dropped. Resolves as flush does. */
  shutdown(timeoutMs?: number): Promise<boolean>;
  stats(): Reincarn8Stats;
}

interface QueuedSpan {
  json: string;
  bytes: number;
}

type SendOutcome =
  | { kind: "ok" }
  | { kind: "unauthorized" }
  | { kind: "too_large" }
  | { kind: "rejected"; status: number; body: string }
  /** `waitable`: the server may only be starting, so waiting longer could have sent the batch. */
  | { kind: "failed"; problem: string; attempts: number; waitable: boolean };

const defaultGzip = promisify(gzipCallback);

function processBeforeExit(listener: () => void): () => void {
  process.on("beforeExit", listener);
  return () => {
    process.off("beforeExit", listener);
  };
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

/**
 * Sends ended spans to POST /v1/spans in the background: a queue bounded in
 * spans and in bytes, flushed when a batch fills or after flushIntervalMs,
 * one request at a time. While the server starts (a 502, 503 or 504), a batch
 * is tried for a minute. When a batch has used up its retries, the rest of
 * that drain is dropped without being tried, and the next drain tries a
 * single request before it retries again: a server that cannot be reached
 * holds a flush for one batch's retries plus one request, not one batch's
 * retries per batch. Nothing here throws into the caller; every failure is
 * reported.
 */
export function createExporter(config: ExporterConfig, deps: ExporterDeps): Exporter {
  const { clock, report } = deps;
  const random = deps.random ?? Math.random;
  const gzip = deps.gzip ?? defaultGzip;
  const maxQueueBytes = config.maxQueueBytes ?? Number.MAX_SAFE_INTEGER;

  const queue: QueuedSpan[] = [];
  /** The UTF-8 bytes of the queued spans' JSON. */
  let queuedBytes = 0;
  /**
   * Set during a drain once a batch has used up its retries: the problem,
   * how many spans that batch had, and how many more of the drain were
   * dropped without being tried. Reported once, when the drain ends.
   */
  let gaveUp: { problem: string; failed: number; skipped: number; attempts: number } | undefined;
  /**
   * Set when a drain gave up, cleared by any answer from the server: until
   * then, a batch gets one attempt, so a server that is still down costs
   * one request, not another batch's retries.
   */
  let unreachable = false;
  let exported = 0;
  let dropped = 0;
  let timer: TimerHandle | undefined;
  let draining: Promise<void> | undefined;
  /** Set on a 401: the key is wrong, so nothing more is sent. */
  let unauthorized = false;
  /** Set once shutdown() has flushed: later spans are dropped. */
  let closed = false;
  let closing = false;
  let shutdownPromise: Promise<void> | undefined;
  let shutdownDone: Promise<boolean> | undefined;
  /**
   * Set when the process is about to exit with spans queued. Each batch is
   * then tried once, and a server that cannot be reached gets the rest of
   * the queue dropped: retrying would hold the process open for seconds
   * per batch.
   */
  let exiting = false;
  /** Ends the current retry wait early, if a drain is waiting to retry. */
  let wakeSleep: (() => void) | undefined;
  /** Makes the current retry wait keep the process alive: shutdown() was called during it. */
  let holdSleep: (() => void) | undefined;
  /**
   * Set when a full queue drops a span and reports queue_full; cleared when
   * a drain ends with the queue below maxQueueSize. Each time the queue
   * fills is reported once, to every logger, not once per dropped span.
   */
  let queueFullReported = false;

  const unsubscribeBeforeExit = (deps.onBeforeExit ?? processBeforeExit)(() => {
    if (unauthorized) {
      return;
    }
    // A drain waiting to retry does not keep the process alive (its timer
    // is unref'd), so beforeExit fires: retry now, once, and give up after.
    if (wakeSleep !== undefined) {
      exiting = true;
      wakeSleep();
      return;
    }
    // beforeExit fires again once this flush's request finishes, so only
    // start one when there is something to send and nothing in flight.
    if (queue.length > 0 && draining === undefined) {
      exiting = true;
      void startDrain();
    }
  });

  function clearTimer(): void {
    if (timer !== undefined) {
      clock.clearTimeout(timer);
      timer = undefined;
    }
  }

  function armTimer(): void {
    if (timer !== undefined || draining !== undefined || closing || closed) {
      return;
    }
    timer = clock.setTimeout(() => {
      timer = undefined;
      void startDrain();
    }, config.flushIntervalMs);
    // The flush timer alone must not keep the process alive.
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      timer.unref?.();
    }
  }

  function drop(count: number): void {
    dropped += count;
  }

  /** The next batch: up to `maxCount` spans and maxBatchBytes of body. */
  function takeBatch(maxCount: number): QueuedSpan[] {
    let bytes = EMPTY_BODY_BYTES;
    let count = 0;
    while (count < maxCount && count < queue.length) {
      const next = queue[count];
      if (next === undefined) {
        break;
      }
      const added = next.bytes + (count > 0 ? 1 : 0);
      // A span bigger than maxBatchBytes still goes, alone.
      if (count > 0 && bytes + added > config.maxBatchBytes) {
        break;
      }
      bytes += added;
      count += 1;
    }
    const batch = queue.splice(0, count);
    for (const taken of batch) {
      queuedBytes -= taken.bytes;
    }
    return batch;
  }

  /** Empties the queue, counting its spans as dropped; returns how many. */
  function dropQueue(): number {
    const count = queue.length;
    drop(count);
    queue.length = 0;
    queuedBytes = 0;
    return count;
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = (): void => {
        wakeSleep = undefined;
        holdSleep = undefined;
        resolve();
      };
      const handle = clock.setTimeout(wake, ms);
      wakeSleep = () => {
        clock.clearTimeout(handle);
        wake();
      };
      // During shutdown() the process waits for the retry. Otherwise the wait
      // alone must not keep it alive: at exit, beforeExit wakes it instead.
      if (!closing && typeof handle === "object" && handle !== null && "unref" in handle) {
        handle.unref?.();
        holdSleep = () => {
          if ("ref" in handle && typeof handle.ref === "function") {
            handle.ref();
          }
        };
      }
    });
  }

  function backoffMs(attempt: number, longest: number): number {
    const exponential = Math.min(longest, BASE_RETRY_DELAY_MS * 2 ** (attempt - 1));
    // Half fixed, half random: spread out retries from many processes
    // without ever retrying immediately.
    return exponential / 2 + random() * (exponential / 2);
  }

  async function send(batch: readonly QueuedSpan[], attempts: number): Promise<SendOutcome> {
    const text = BODY_PREFIX + batch.map((span) => span.json).join(",") + BODY_SUFFIX;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
    };

    let body: Uint8Array | string = text;
    if (Buffer.byteLength(text, "utf8") > GZIP_THRESHOLD_BYTES) {
      body = await gzip(Buffer.from(text, "utf8"));
      headers["Content-Encoding"] = "gzip";
    }

    const startedAt = clock.now();
    /** The server, or its host, said that it is starting. */
    let starting = false;
    for (let attempt = 1; ; attempt += 1) {
      let retryAfterMs: number | undefined;
      let problem: string;
      let timedOut = false;

      try {
        const response = await deps.fetch(config.endpoint, {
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

      if (exiting) {
        return { kind: "failed", problem, attempts: attempt, waitable: starting || timedOut };
      }
      let delay = retryAfterMs ?? backoffMs(attempt, starting ? MAX_STARTING_DELAY_MS : MAX_RETRY_DELAY_MS);
      if (attempt >= attempts) {
        const left = startedAt + STARTING_BUDGET_MS - clock.now();
        // `attempts` is 1 after a send gave up: that one had the time already.
        if (!starting || attempts === 1 || left <= 0) {
          return { kind: "failed", problem, attempts: attempt, waitable: false };
        }
        if (attempt === attempts) {
          // shutdown() may wait on this for a minute: say why.
          report("server_unavailable", unavailable(problem));
        }
        delay = Math.min(delay, left);
      }
      await sleep(delay);
    }
  }

  async function exportBatch(batch: QueuedSpan[]): Promise<void> {
    if (unauthorized) {
      drop(batch.length);
      return;
    }
    if (gaveUp !== undefined) {
      // An earlier batch of this drain used up its retries: the server is down or not answering.
      gaveUp.skipped += batch.length;
      drop(batch.length);
      return;
    }

    const attempts = unreachable ? 1 : MAX_ATTEMPTS;
    const outcome = await send(batch, attempts);
    if (outcome.kind !== "failed") {
      // The server answered.
      unreachable = false;
    }
    switch (outcome.kind) {
      case "ok":
        exported += batch.length;
        return;
      case "too_large": {
        if (batch.length > 1) {
          const middle = Math.ceil(batch.length / 2);
          await exportBatch(batch.slice(0, middle));
          await exportBatch(batch.slice(middle));
          return;
        }
        drop(1);
        report(
          "span_too_large",
          `The server rejected a span as too large (413) and it was dropped; ` +
            `lower maxPayloadBytes (now limiting each input, output and attributes)`,
        );
        return;
      }
      case "unauthorized":
        unauthorized = true;
        clearTimer();
        drop(batch.length);
        dropQueue();
        report(
          "unauthorized",
          "The server rejected the API key (401). Reincarn8 stops sending spans; " +
            "check REINCARN8_API_KEY",
        );
        return;
      case "rejected":
        drop(batch.length);
        report(
          "export_rejected",
          `The server rejected a batch of ${batch.length} span(s) with HTTP ${outcome.status}; ` +
            `they were dropped: ${outcome.body.slice(0, 2000)}`,
        );
        return;
      case "failed":
        if (exiting) {
          drop(batch.length);
          const count = batch.length + dropQueue();
          report(
            "export_failed",
            `Could not send spans to ${config.endpoint} as the process exited (${outcome.problem}); ` +
              `the ${count} span(s) still queued were dropped.${unreachableHint(outcome.problem)}${outcome.waitable ? SHUTDOWN_HINT : ""}`,
          );
          return;
        }
        // Reported once, when the drain ends, with the spans it then skips.
        drop(batch.length);
        gaveUp = { problem: outcome.problem, failed: batch.length, skipped: 0, attempts: outcome.attempts };
        unreachable = true;
        return;
    }
  }

  /**
   * Sends the spans queued when it starts; later ones wait for the next.
   * Once a batch has used up its retries, the rest of this snapshot is
   * dropped without being tried, and one export_failed gives both counts.
   */
  async function drain(): Promise<void> {
    gaveUp = undefined;
    try {
      let remaining = queue.length;
      while (remaining > 0 && queue.length > 0 && !unauthorized) {
        const batch = takeBatch(Math.min(remaining, config.maxBatchSize));
        remaining -= batch.length;
        await exportBatch(batch);
      }
    } finally {
      if (gaveUp !== undefined) {
        const { problem, failed, skipped, attempts } = gaveUp;
        gaveUp = undefined;
        // The same words as the Python SDK's, then the hint for a server that never answered.
        const tried = attempts > 1 ? `after ${attempts} attempts` : "in one attempt, as the send before it also failed";
        const more = skipped > 0 ? `; the ${skipped} more span(s) of this send were dropped without being tried` : "";
        report(
          "export_failed",
          `Could not send ${failed} span(s) to ${config.endpoint} ${tried} (${problem}); they were dropped${more}. ` +
            `The next send tries one request before it retries again.${unreachableHint(problem)}`,
        );
      }
    }
  }

  function startDrain(): Promise<void> {
    if (draining === undefined) {
      clearTimer();
      draining = drain()
        .catch((error: unknown) => {
          report("internal", "Unexpected error while sending spans", error);
        })
        .finally(() => {
          draining = undefined;
          if (queue.length < config.maxQueueSize) {
            // Caught up: the next time the queue fills is a new episode.
            queueFullReported = false;
          }
          if (queue.length >= config.maxBatchSize && !closing) {
            void startDrain();
          } else if (queue.length > 0) {
            armTimer();
          }
        });
    }
    return draining;
  }

  async function flushAll(): Promise<void> {
    try {
      // Let a drain in progress finish, then send what is left: spans may
      // have been queued after that drain took its snapshot.
      while (draining !== undefined) {
        await draining;
      }
      if (queue.length > 0 && !unauthorized) {
        await startDrain();
      }
    } catch (error) {
      report("internal", "Unexpected error while flushing spans", error);
    }
  }

  /**
   * `work`, or false once `timeoutMs` has passed, whichever comes first.
   * Without a timeout it waits for `work`, which is bounded: a drain gives
   * up on an unreachable server after one batch's retries.
   */
  function within(work: Promise<void>, timeoutMs: number | undefined): Promise<boolean> {
    const done = work.then(() => true);
    if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
      return done;
    }
    return new Promise<boolean>((resolve) => {
      const handle = clock.setTimeout(() => resolve(false), Math.max(0, timeoutMs));
      // The timeout alone must not keep the process alive.
      if (typeof handle === "object" && handle !== null && "unref" in handle) {
        handle.unref?.();
      }
      void done.then((value) => {
        clock.clearTimeout(handle);
        resolve(value);
      });
    });
  }

  function flush(timeoutMs?: number): Promise<boolean> {
    return within(flushAll(), timeoutMs);
  }

  return {
    enqueue(span) {
      if (unauthorized || closed) {
        drop(1);
        return;
      }
      let json: string;
      try {
        json = JSON.stringify(span);
      } catch (error) {
        drop(1);
        report("internal", "Could not encode a span", error);
        return;
      }
      const queued = { json, bytes: Buffer.byteLength(json, "utf8") };
      // The newest spans are the likeliest to matter (the run that just
      // failed), so the oldest queued ones make room. The newest is always queued.
      while (queue.length > 0 && (queue.length >= config.maxQueueSize || queuedBytes + queued.bytes > maxQueueBytes)) {
        queuedBytes -= queue.shift()?.bytes ?? 0;
        drop(1);
        if (!queueFullReported) {
          queueFullReported = true;
          report(
            "queue_full",
            `The span queue is full (${config.maxQueueSize} spans or ${maxQueueBytes} bytes): the oldest ` +
              "queued spans are dropped to make room until it drains. stats().droppedSpans counts them",
          );
        }
      }
      queue.push(queued);
      queuedBytes += queued.bytes;

      if (closing) {
        return;
      }
      if (queue.length >= config.maxBatchSize) {
        void startDrain();
      } else {
        armTimer();
      }
    },

    flush,

    shutdown(timeoutMs) {
      if (shutdownPromise === undefined) {
        closing = true;
        clearTimer();
        // A drain may be waiting to retry already: now the process waits with it.
        holdSleep?.();
        shutdownPromise = (async () => {
          await flushAll();
          // Spans that ended while that flush ran: one more pass, then close.
          closed = true;
          await flushAll();
          unsubscribeBeforeExit();
        })().catch((error: unknown) => {
          report("internal", "Unexpected error while shutting down", error);
        });
      }
      if (timeoutMs === undefined) {
        // The same promise for every call.
        shutdownDone ??= shutdownPromise.then(() => true);
        return shutdownDone;
      }
      // As Python's: closed once this returns, timed out or not.
      return within(shutdownPromise, timeoutMs).then((done) => {
        closed = true;
        return done;
      });
    },

    stats() {
      return { queuedSpans: queue.length, exportedSpans: exported, droppedSpans: dropped };
    },
  };
}

/** Added when the process exits while the server may only be starting: the same words as the Python SDK's. */
const SHUTDOWN_HINT = " Call shutdown() at the end of your program: it waits for a server that is starting.";

/** What to say when the server is starting: the same words as the Python SDK's. */
function unavailable(problem: string): string {
  return (
    `The server answered ${problem}, so it may still be starting. The spans are kept, and sending them is ` +
    `tried again for up to ${STARTING_BUDGET_MS / 1000} s`
  );
}

/**
 * The hint for a send that got no HTTP answer at all (the server is down,
 * or REINCARN8_BASE_URL points elsewhere); nothing for an HTTP error.
 */
function unreachableHint(problem: string): string {
  return problem.startsWith("HTTP ") ? "" : " Is the server running? Is REINCARN8_BASE_URL right?";
}
