import { TraceRecorder } from "../record";
import { describeError, toJsonValue } from "../serialize";
import type { OutcomeMatcher, RunOutcome } from "../testing";
import type { JsonValue, SpanKind } from "../types";
import { ReplaySetupError } from "./errors";
import { failurePoint } from "./failure-point";
import type { Cassette, CassetteSpan, ReplayDivergence, ReplayOptions, ReplayResult, ReplayStep } from "./types";

/**
 * r8.findBreak: given a failed trace and a fixed agent, replay from one
 * candidate step after another to find the latest step from which the run
 * now succeeds, so nobody has to guess fromSpanId. See docs/REPLAY.md,
 * "Find where it broke".
 */

/** What a replay did, as an expectation sees it: cassetteTest's RunOutcome. */
export type FindBreakRun<T> = RunOutcome<T>;

/** One expectation about a replay's outcome: cassetteTest's OutcomeMatcher (outputEquals, toolCalled...). */
export type FindBreakCheck<T = unknown> = OutcomeMatcher<T>;

export interface FindBreakOptions<T> {
  /** The failed trace to download from the server. Give this or `cassette`. */
  sourceTraceId?: string;
  /** The failed trace itself, for a search without a server. Give this or `sourceTraceId`. */
  cassette?: Cassette;
  /** Runs the (fixed) agent: the first trace it starts is the replay. */
  run: () => T | Promise<T>;
  /**
   * Span ids to replay from. Default: the recording's llm and tool spans,
   * in the order they started, that ran before the run failed: those that
   * started before its failure point (see failurePoint: a failed call the
   * run recovered from, such as a retried 429, is passed over), and those
   * inside it (an agent or function span makes its calls before it throws).
   * All of them when nothing failed. When the failed span is an agent or
   * function span (a bug in the agent's own code), it is the latest
   * candidate too: replaying it serves every recorded call and runs only
   * the fixed code live. If it made calls of its own (the root, a sub-agent),
   * that attempt is a full replay, with no replay point (`fullReplay`). A
   * span inside an llm, tool or retrieval call is never a default: its
   * parent is served whole, and stands in for it.
   */
  candidates?: readonly string[];
  /**
   * Outcome checks a successful replay must also pass to count, as in
   * cassetteTest: outputEquals, outputMatches, toolCalled, toolNotCalled,
   * satisfies from @reincarn8/sdk/testing. Default: none.
   */
  expect?: ReadonlyArray<OutcomeMatcher<Awaited<T>>>;
  /**
   * Tools allowed to run live, as in r8.replay. Default: none. A tool span
   * is a candidate only when allowed: the step a replay starts from runs
   * live, so replaying from a tool calls it.
   */
  liveTools?: "all" | readonly string[];
  /**
   * "linear" (the default) replays from the latest candidate back toward
   * the start and stops at the first success. "bisect" halves the range
   * instead, assuming that once a replay from a step succeeds, a replay
   * from any earlier step succeeds too.
   */
  strategy?: "linear" | "bisect";
  /** At most this many replays. Default 8. */
  maxAttempts?: number;
}

/**
 * How a replay from a candidate went:
 * - succeeded: it ran to the end without error and passed every check;
 * - failed: the run threw;
 * - expect_failed: the run returned, but a check did not hold;
 * - blocked: it called a tool that is not allowed to run live;
 * - diverged: a step before the candidate no longer matches the recording;
 * - not_reached: the run never got to the candidate.
 */
export type FindBreakStatus = "succeeded" | "failed" | "expect_failed" | "blocked" | "diverged" | "not_reached";

export interface FindBreakStep {
  spanId: string;
  name: string;
  kind: SpanKind;
  /**
   * True for an agent or function span that failed after making calls of
   * its own: it is replayed in full, every recorded call served and only
   * the fixed code live, since replaying from it would run all its calls live.
   */
  fullReplay: boolean;
}

export interface FindBreakAttempt extends FindBreakStep {
  status: FindBreakStatus;
  /** The replay trace, as r8.replay returns it. */
  replayTraceId: string;
  /** What the run threw, for failed (and blocked or diverged runs that threw). */
  error: string | null;
  /** One line per check that did not hold. */
  expectFailures: string[];
  /** Tools the replay refused to run live, by span name. */
  blockedTools: string[];
  /** Divergences before or at the candidate. */
  divergences: ReplayDivergence[];
  calls: { cached: number; live: number; blocked: number };
  /** Usage of the steps that ran live: what this attempt spent. Null where no live step reported it. */
  usage: { inputTokens: number | null; outputTokens: number | null; costUsd: number | null };
  durationMs: number;
}

export interface FindBreakResult {
  sourceTraceId: string;
  strategy: "linear" | "bisect";
  /**
   * The latest candidate a replay succeeded from, with that replay's trace
   * (to make a test of it); null when none did. When bisect stops at
   * maxAttempts, it is the latest success found so far, which may not be
   * the latest possible.
   */
  found: (FindBreakStep & { replayTraceId: string }) | null;
  /** The candidates, in the order they started. */
  candidates: FindBreakStep[];
  /** Candidates not replayed because their tool may not run live. */
  skipped: Array<FindBreakStep & { reason: string }>;
  /** Every replay, in the order run. */
  attempts: FindBreakAttempt[];
  /** found, exhausted (every candidate needed was tried) or max_attempts. */
  stoppedBy: "found" | "exhausted" | "max_attempts";
}

/** The parts of the tracer findBreak needs. */
export interface FindBreakTracer {
  sourceCassette(sourceTraceId: string | undefined, cassette: unknown): Promise<Cassette>;
  replay<T>(options: ReplayOptions, fn: () => T | Promise<T>, recorder: TraceRecorder): Promise<ReplayResult<Awaited<T>>>;
  /** Sends the spans ended so far, waiting at most timeoutMs. */
  flushAttempt(timeoutMs: number): Promise<unknown>;
}

const SERVED_KINDS: ReadonlySet<string> = new Set(["llm", "tool", "retrieval"]);
const DEFAULT_KINDS: ReadonlySet<string> = new Set(["llm", "tool"]);
export const DEFAULT_MAX_ATTEMPTS = 8;
/**
 * After each attempt, findBreak waits at most this long for the attempt's
 * replay trace to be sent, before the next attempt adds its spans to the
 * queue. A replay serves its recorded calls in about a millisecond each, so
 * without this, the attempts of a long run end spans faster than they are
 * sent, and the oldest are dropped from the queue: the replay traces the
 * result links to would be incomplete. Python's ATTEMPT_FLUSH_TIMEOUT.
 */
export const ATTEMPT_FLUSH_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bySequence(a: CassetteSpan, b: CassetteSpan): number {
  return a.sequence - b.sequence;
}

/** The spans under the recording's first root, which is the one a replay replays. */
function replayableSpans(cassette: Cassette): CassetteSpan[] {
  const root = cassette.spans.find((span) => span.parentSpanId === null);
  if (root === undefined) {
    return [];
  }
  const children = new Map<string, CassetteSpan[]>();
  for (const span of cassette.spans) {
    if (span.parentSpanId !== null) {
      children.set(span.parentSpanId, [...(children.get(span.parentSpanId) ?? []), span]);
    }
  }
  const spans: CassetteSpan[] = [];
  const visit = (span: CassetteSpan, depth: number) => {
    spans.push(span);
    if (depth < 10_000) {
      for (const child of children.get(span.spanId) ?? []) {
        visit(child, depth + 1);
      }
    }
  };
  visit(root, 0);
  return spans.sort(bySequence);
}

/** Whether an llm, tool or retrieval span encloses `span`: then a replay serves that one whole. */
function insideServed(span: CassetteSpan, byId: ReadonlyMap<string, CassetteSpan>): boolean {
  const seen = new Set<string>();
  for (let parent = span.parentSpanId; parent !== null && !seen.has(parent); ) {
    seen.add(parent);
    const ancestor = byId.get(parent);
    if (ancestor === undefined) {
      return false;
    }
    if (SERVED_KINDS.has(ancestor.kind)) {
      return true;
    }
    parent = ancestor.parentSpanId;
  }
  return false;
}

/** The span a replay can start from that holds `span`: itself, or its outermost served ancestor. */
function reachable(span: CassetteSpan, byId: ReadonlyMap<string, CassetteSpan>): CassetteSpan {
  let outermost = span;
  const seen = new Set<string>();
  for (let parent = span.parentSpanId; parent !== null && !seen.has(parent); ) {
    seen.add(parent);
    const ancestor = byId.get(parent);
    if (ancestor === undefined) {
      break;
    }
    if (SERVED_KINDS.has(ancestor.kind)) {
      outermost = ancestor;
    }
    parent = ancestor.parentSpanId;
  }
  return outermost;
}

/** Whether `ancestor` encloses `span`. */
function isInside(span: CassetteSpan, ancestor: CassetteSpan, byId: ReadonlyMap<string, CassetteSpan>): boolean {
  const seen = new Set<string>();
  for (let parent = span.parentSpanId; parent !== null && !seen.has(parent); ) {
    if (parent === ancestor.spanId) {
      return true;
    }
    seen.add(parent);
    parent = byId.get(parent)?.parentSpanId ?? null;
  }
  return false;
}

/** The default candidates, and the one replayed in full (see FindBreakStep.fullReplay). */
function defaultCandidates(
  spans: readonly CassetteSpan[],
  byId: ReadonlyMap<string, CassetteSpan>,
): { candidates: CassetteSpan[]; fullReplay: string | undefined } {
  // Where the run failed: its failure point, which passes over failed calls
  // the run recovered from (see failure-point.ts).
  const point = failurePoint(spans);
  const failure = point === undefined ? undefined : reachable(point, byId);
  // The steps that ran before it failed: those that started before it, and
  // its own (an agent or function span starts before the calls it makes).
  const candidates = spans.filter(
    (span) =>
      !insideServed(span, byId) &&
      DEFAULT_KINDS.has(span.kind) &&
      (failure === undefined || span.sequence <= failure.sequence || isInside(span, failure, byId)),
  );
  if (failure === undefined || SERVED_KINDS.has(failure.kind)) {
    return { candidates, fullReplay: undefined };
  }
  // A failure in the agent's own code, the latest candidate: replaying it
  // serves every recorded call and runs only the fixed code live. From the
  // span itself when it made no calls; when it did, replaying from it would
  // run them all live, so it is replayed in full instead.
  candidates.push(failure);
  const madeCalls = spans.some((span) => SERVED_KINDS.has(span.kind) && isInside(span, failure, byId));
  return { candidates, fullReplay: madeCalls ? failure.spanId : undefined };
}

function step(span: CassetteSpan, fullReplay = false): FindBreakStep {
  return { spanId: span.spanId, name: span.name, kind: span.kind, fullReplay };
}

/** Top-level tool calls of the replay, served or live: those not inside another served call. */
function toolCallsOf(steps: readonly ReplayStep[]): string[] {
  const ran = steps.filter((replayed) => replayed.mode !== "blocked");
  const byId = new Map(ran.map((replayed) => [replayed.spanId, replayed]));
  return ran
    .filter((replayed) => {
      if (replayed.kind !== "tool") {
        return false;
      }
      const seen = new Set<string>();
      for (let parent = replayed.parentSpanId; parent !== null && !seen.has(parent); ) {
        seen.add(parent);
        const ancestor = byId.get(parent);
        if (ancestor === undefined) {
          break;
        }
        if (SERVED_KINDS.has(ancestor.kind)) {
          return false;
        }
        parent = ancestor.parentSpanId;
      }
      return true;
    })
    .map((replayed) => replayed.name);
}

function errorText(error: unknown): string {
  const described = describeError(error);
  return described.type === undefined ? described.message : `${described.type}: ${described.message}`;
}

/** Sums usage over the replay's live steps; a field stays null when no live step reported it. */
function liveUsage(recorder: TraceRecorder, steps: readonly ReplayStep[], exportedAt: Date): FindBreakAttempt["usage"] {
  const live = new Set(steps.filter((replayed) => replayed.mode === "live").map((replayed) => replayed.spanId));
  const usage: FindBreakAttempt["usage"] = { inputTokens: null, outputTokens: null, costUsd: null };
  const add = (field: keyof FindBreakAttempt["usage"], value: number | null) => {
    if (value !== null) {
      usage[field] = (usage[field] ?? 0) + value;
    }
  };
  for (const span of recorder.cassette(exportedAt)?.spans ?? []) {
    if (live.has(span.spanId)) {
      add("inputTokens", span.usage.inputTokens);
      add("outputTokens", span.usage.outputTokens);
      add("costUsd", span.usage.costUsd);
    }
  }
  return usage;
}

interface Settings<T> {
  candidates: readonly string[] | undefined;
  expect: ReadonlyArray<OutcomeMatcher<Awaited<T>>>;
  liveTools: "all" | readonly string[];
  strategy: "linear" | "bisect";
  maxAttempts: number;
}

function readSettings<T>(options: FindBreakOptions<T>): Settings<T> {
  const invalid = (message: string) => new ReplaySetupError("invalid_options", `r8.findBreak: ${message}`);
  if (typeof options.run !== "function") {
    throw invalid("run must be the function that runs the agent");
  }
  const { candidates, expect, liveTools, strategy, maxAttempts } = options;
  if (candidates !== undefined && !(Array.isArray(candidates) && candidates.every((id) => typeof id === "string"))) {
    throw invalid("candidates, if given, must be an array of span IDs");
  }
  if (
    expect !== undefined &&
    !(Array.isArray(expect) && expect.every((matcher) => isRecord(matcher) && typeof matcher.check === "function"))
  ) {
    throw invalid("expect, if given, must be an array of outcome checks");
  }
  if (
    liveTools !== undefined &&
    liveTools !== "all" &&
    !(Array.isArray(liveTools) && liveTools.every((name) => typeof name === "string"))
  ) {
    throw invalid('liveTools must be "all" or an array of tool names');
  }
  if (strategy !== undefined && strategy !== "linear" && strategy !== "bisect") {
    throw invalid('strategy must be "linear" or "bisect"');
  }
  if (maxAttempts !== undefined && !(Number.isInteger(maxAttempts) && maxAttempts >= 1)) {
    throw invalid("maxAttempts must be a whole number of at least 1");
  }
  return {
    candidates,
    expect: expect ?? [],
    liveTools: liveTools ?? [],
    strategy: strategy ?? "linear",
    maxAttempts: maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
  };
}

/** r8.findBreak: see FindBreakOptions. Rejects only with ReplaySetupError, before any replay runs. */
export async function findBreak<T>(tracer: FindBreakTracer, options: FindBreakOptions<T>, now: () => Date): Promise<FindBreakResult> {
  if (!isRecord(options)) {
    throw new ReplaySetupError("invalid_options", "r8.findBreak: the argument must be an options object");
  }
  const settings = readSettings(options);
  // Downloaded once: every attempt replays the same recording.
  const cassette = await tracer.sourceCassette(options.sourceTraceId, options.cassette);
  const spans = replayableSpans(cassette);
  const byId = new Map(spans.map((span) => [span.spanId, span]));

  let chosen: CassetteSpan[];
  let fullReplay: string | undefined;
  if (settings.candidates === undefined) {
    ({ candidates: chosen, fullReplay } = defaultCandidates(spans, byId));
  } else {
    chosen = settings.candidates.map((spanId) => {
      const span = byId.get(spanId);
      if (span === undefined) {
        throw new ReplaySetupError(
          "span_not_found",
          `r8.findBreak: the recording of trace ${cassette.trace.traceId} has no span ${JSON.stringify(spanId)} under its root to replay from`,
        );
      }
      return span;
    });
    chosen = [...new Map(chosen.map((span) => [span.spanId, span])).values()].sort(bySequence);
  }

  // Never run a tool live that was not allowed: a replay runs its starting step live.
  const allowed = (span: CassetteSpan) =>
    span.kind !== "tool" || settings.liveTools === "all" || settings.liveTools.includes(span.name);
  const candidates = chosen.filter(allowed);
  const skipped = chosen
    .filter((span) => !allowed(span))
    .map((span) => ({
      ...step(span),
      reason: `the tool ${JSON.stringify(span.name)} is not in liveTools, and a replay from it would run it live`,
    }));

  const attempts: FindBreakAttempt[] = [];
  const stepOf = (span: CassetteSpan) => step(span, span.spanId === fullReplay);
  const attemptAt = async (span: CassetteSpan): Promise<FindBreakAttempt> => {
    const started = Date.now();
    const recorder = new TraceRecorder();
    const full = span.spanId === fullReplay;
    const replay = await tracer.replay<T>(
      { cassette, fromSpanId: full ? undefined : span.spanId, liveTools: settings.liveTools },
      options.run,
      recorder,
    );
    await tracer.flushAttempt(ATTEMPT_FLUSH_TIMEOUT_MS);
    const divergences = replay.divergences.filter((divergence) => divergence.region !== "after");
    const diverged = new Set(divergences.map((divergence) => divergence.spanId).filter((id) => id !== undefined));
    const blockedTools = replay.steps
      .filter((replayed) => replayed.kind === "tool" && replayed.mode === "blocked" && !diverged.has(replayed.spanId))
      .map((replayed) => replayed.name);

    let status: FindBreakStatus;
    const expectFailures: string[] = [];
    if (divergences.length > 0) {
      status = "diverged";
    } else if (blockedTools.length > 0) {
      status = "blocked";
    } else if (replay.reachedReplayPoint === false) {
      status = "not_reached";
    } else if (!replay.outcome.ok) {
      status = "failed";
    } else {
      const value = replay.outcome.value;
      const run: RunOutcome<Awaited<T>> = { value, output: toJsonValue(value), toolCalls: toolCallsOf(replay.steps) };
      for (const matcher of settings.expect) {
        let reason: string | undefined;
        try {
          reason = await matcher.check(run);
        } catch (error) {
          reason = `the check threw ${errorText(error)}`;
        }
        if (reason !== undefined) {
          expectFailures.push(`${matcher.description}: ${reason}`);
        }
      }
      status = expectFailures.length === 0 ? "succeeded" : "expect_failed";
    }

    const attempt: FindBreakAttempt = {
      ...stepOf(span),
      status,
      replayTraceId: replay.traceId,
      error: replay.outcome.ok ? null : errorText(replay.outcome.error),
      expectFailures,
      blockedTools,
      divergences,
      calls: replay.calls,
      usage: liveUsage(recorder, replay.steps, now()),
      durationMs: Date.now() - started,
    };
    attempts.push(attempt);
    return attempt;
  };

  const result = (found: FindBreakAttempt | undefined, stoppedBy: FindBreakResult["stoppedBy"]): FindBreakResult => ({
    sourceTraceId: cassette.trace.traceId,
    strategy: settings.strategy,
    found:
      found === undefined
        ? null
        : {
            spanId: found.spanId,
            name: found.name,
            kind: found.kind,
            fullReplay: found.fullReplay,
            replayTraceId: found.replayTraceId,
          },
    candidates: candidates.map(stepOf),
    skipped,
    attempts,
    stoppedBy,
  });

  if (settings.strategy === "linear") {
    // From the latest candidate back: the first success is the latest good
    // starting point, found with the fewest live steps.
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      if (attempts.length >= settings.maxAttempts) {
        return result(undefined, "max_attempts");
      }
      const attempt = await attemptAt(candidates[index] as CassetteSpan);
      if (attempt.status === "succeeded") {
        return result(attempt, "found");
      }
    }
    return result(undefined, "exhausted");
  }

  // Bisect for the latest success, assuming successes form a prefix: every
  // candidate up to some step succeeds, every one after it does not.
  // lastGood is the latest known success, firstBad the earliest known
  // other outcome; an attempt that is not a success counts as one.
  let lastGood: FindBreakAttempt | undefined;
  let lastGoodIndex = -1;
  let firstBadIndex = candidates.length;
  while (firstBadIndex - lastGoodIndex > 1) {
    if (attempts.length >= settings.maxAttempts) {
      // The best step proved so far, though a later one may also work.
      return result(lastGood, "max_attempts");
    }
    const middle = Math.ceil((lastGoodIndex + firstBadIndex) / 2);
    const attempt = await attemptAt(candidates[middle] as CassetteSpan);
    if (attempt.status === "succeeded") {
      lastGood = attempt;
      lastGoodIndex = middle;
    } else {
      firstBadIndex = middle;
    }
  }
  return lastGood === undefined ? result(undefined, "exhausted") : result(lastGood, "found");
}
