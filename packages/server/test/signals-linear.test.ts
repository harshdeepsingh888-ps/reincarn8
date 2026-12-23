import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";

import { failureOutline, failurePoint, terminalFailures, type FailurePointSpan } from "../src/modules/tracing/failure-point";
import { providerErrorGroups, traceSignals, type ProviderFailure, type SignalSpan } from "../src/modules/tracing/signals";
import type { SpanError, SpanId } from "../src/modules/tracing/types";
import { MAX_SCALING_RATIO, STRICT_PERF, scaling } from "./helpers/scaling";

/*
 * failure-point.ts's recovered check and signals.ts's provider-error retries
 * were rewritten from O(n²) to O(n log n). The old code, kept below as it
 * was, is the oracle: on random trees the new functions must give the same
 * results. Then a bound on the flat failure trace that took seconds.
 */

// ---- The old failure-point.ts, verbatim (prefixed old). ----
function oldByParent<S extends FailurePointSpan>(spans: readonly S[]): Map<SpanId | null, S[]> {
  const ids = new Set(spans.map((span) => span.spanId));
  const children = new Map<SpanId | null, S[]>();
  for (const span of spans) {
    const parent = span.parentSpanId !== null && ids.has(span.parentSpanId) ? span.parentSpanId : null;
    children.set(parent, [...(children.get(parent) ?? []), span]);
  }
  return children;
}

function oldIsLater(other: FailurePointSpan, span: FailurePointSpan): boolean {
  if (other.spanId === span.spanId) return false;
  return other.sequence === null || span.sequence === null || other.sequence > span.sequence;
}

/** True for a failed span that a later sibling recovered from. */
function oldRecovered(span: FailurePointSpan, siblings: readonly FailurePointSpan[]): boolean {
  return siblings.some((other) => oldIsLater(other, span) && oldMillis(other.startTime) >= oldMillis(span.endTime));
}

/**
 * The failed spans that no later sibling recovered from: a failed root is
 * always terminal, since roots do not recover one another.
 */
function oldTerminalFailures<S extends FailurePointSpan>(spans: readonly S[]): Set<SpanId> {
  const terminal = new Set<SpanId>();
  for (const [parent, siblings] of oldByParent(spans)) {
    for (const span of siblings) {
      if (span.status === "error" && (parent === null || !oldRecovered(span, siblings))) terminal.add(span.spanId);
    }
  }
  return terminal;
}

/** The failure point of `spans`, or null when no root failed. */
function oldFailurePoint<S extends FailurePointSpan>(spans: readonly S[]): S | null {
  const children = oldByParent(spans);
  const terminal = oldTerminalFailures(spans);
  const lastTerminal = (parent: SpanId | null) => oldLastEnded((children.get(parent) ?? []).filter((span) => terminal.has(span.spanId)));
  let current = lastTerminal(null);
  const seen = new Set<SpanId>();
  while (current !== null && !seen.has(current.spanId)) {
    seen.add(current.spanId);
    const next = lastTerminal(current.spanId);
    if (next === null) return current;
    current = next;
  }
  return current;
}

/**
 * What a trace view shows of the rule: the failure point, and the failed
 * spans the run recovered from, in the order they started.
 */
function oldFailureOutline<S extends FailurePointSpan>(spans: readonly S[]): { failureSpanId: SpanId | null; recoveredSpanIds: SpanId[] } {
  const terminal = oldTerminalFailures(spans);
  return {
    failureSpanId: oldFailurePoint(spans)?.spanId ?? null,
    recoveredSpanIds: spans
      .filter((span) => span.status === "error" && !terminal.has(span.spanId))
      .sort((x, y) => oldMillis(x.startTime) - oldMillis(y.startTime) || (x.sequence ?? -1) - (y.sequence ?? -1))
      .map((span) => span.spanId),
  };
}

function oldLastEnded<S extends FailurePointSpan>(spans: readonly S[]): S | null {
  let last: S | null = null;
  for (const span of spans) {
    if (last === null) {
      last = span;
      continue;
    }
    const [end, lastEnd] = [oldMillis(span.endTime), oldMillis(last.endTime)];
    if (end > lastEnd || (end === lastEnd && (span.sequence ?? -1) > (last.sequence ?? -1))) last = span;
  }
  return last;
}

/** A timestamp in whole milliseconds. */
function oldMillis(time: string): number {
  return Date.parse(time);
}

// ---- The old provider-error grouping in traceSignals, verbatim but for its return. ----
function oldProviderErrorGroups(
  spans: readonly SignalSpan[],
  failureOf: (span: SignalSpan) => ProviderFailure | null,
): Array<{ failure: ProviderFailure; failed: SignalSpan[]; retries: number }> {
  const terminal = oldTerminalFailures(spans);
  const byFailure = new Map<ProviderFailure, { failed: SignalSpan[]; retries: number }>();
  for (const span of spans) {
    const failure = terminal.has(span.spanId) ? failureOf(span) : null;
    if (failure === null) continue;
    const retries = spans.filter(
      (other) =>
        other.parentSpanId === span.parentSpanId &&
        !terminal.has(other.spanId) &&
        Date.parse(other.startTime) <= Date.parse(span.startTime) &&
        failureOf(other) === failure,
    ).length;
    const group = byFailure.get(failure) ?? { failed: [], retries: 0 };
    byFailure.set(failure, { failed: [...group.failed, span], retries: group.retries + retries });
  }
  return [...byFailure].map(([failure, { failed, retries }]) => ({ failure, failed, retries }));
}

/** A small, seeded generator, so a failure names the seed that made it. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ERRORS: SpanError[] = [
  { type: "Error", message: "429 Too Many Requests" },
  { type: "Error", message: "503 Service Unavailable" },
  { type: "Error", message: "request timed out" },
  { type: "ValueError", message: "bad input" },
];
const id = (n: number) => n.toString(16).padStart(16, "0");
const time = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();

/**
 * A random trace: parents among earlier spans, a missing one, or none;
 * sequences missing, repeated or in order; times from a small range, so
 * ties and overlaps are common; failures of every kind.
 */
function randomTrace(seed: number): SignalSpan[] {
  const next = random(seed);
  const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)] as T;
  const count = 1 + Math.floor(next() * 60);
  const spans: SignalSpan[] = [];
  for (let index = 0; index < count; index += 1) {
    const roll = next();
    const parentSpanId =
      index === 0 || roll < 0.08 ? null : roll < 0.14 ? id(9999) : (spans[Math.floor(next() * spans.length)] as SignalSpan).spanId;
    const start = Math.floor(next() * 40);
    const failed = next() < 0.45;
    spans.push({
      spanId: id(index + 1),
      parentSpanId,
      sequence: next() < 0.2 ? null : next() < 0.15 ? Math.floor(next() * 5) : index,
      name: pick(["chat", "search", "read"]),
      kind: pick(["llm", "llm", "tool", "agent"] as const),
      status: failed ? "error" : "ok",
      startTime: time(start),
      endTime: time(start + Math.floor(next() * 15)),
      error: failed ? pick(ERRORS) : null,
      inputKey: null,
      malformedArguments: false,
      turnLimitReported: false,
    });
  }
  return spans;
}

/** Provider failures as traceSignals classifies them: read back from its own signal. */
function failureOf(span: SignalSpan): ProviderFailure | null {
  if (span.kind !== "llm" || span.status !== "error" || span.error === null) return null;
  const [group] = providerErrorGroups([span], new Set([span.spanId]));
  return group?.failure ?? null;
}

test("on 2,000 random traces, the rewritten failure point and provider-error retries equal the old ones", () => {
  for (let seed = 1; seed <= 2000; seed += 1) {
    const spans = randomTrace(seed);
    const label = `seed ${seed}`;
    const terminal = terminalFailures(spans);
    assert.deepEqual([...terminal].sort(), [...oldTerminalFailures(spans)].sort(), label);
    assert.equal(failurePoint(spans)?.spanId ?? null, oldFailurePoint(spans)?.spanId ?? null, label);
    assert.deepEqual(failureOutline(spans), oldFailureOutline(spans), label);
    const ids = (groups: ReturnType<typeof oldProviderErrorGroups>) =>
      groups.map(({ failure, failed, retries }) => ({ failure, failed: failed.map((span) => span.spanId), retries }));
    assert.deepEqual(ids(providerErrorGroups(spans, terminal)), ids(oldProviderErrorGroups(spans, failureOf)), label);
  }
});

// The old code took about 3 s at 12,000 spans, 4.3× more per doubling. How
// the time grows from 6,000 to 24,000 spans catches the quadratic coming
// back without failing on a loaded machine (helpers/scaling.ts): the old
// code gave a ratio near 30 there; 3,000 to 12,000 left too little margin
// (11). The absolute bound, 12,000 spans in under 200 ms, is for a quiet
// machine: REINCARN8_PERF=1 holds it.

/**
 * A flat trace of `n` spans: pairs of a tool call that failed, then its
 * retry, which recovers it; every tenth an LLM call failing on 429,
 * retried, and the last one not: the run ends on it.
 */
function retriedTrace(n: number): SignalSpan[] {
  const spans: SignalSpan[] = [];
  const root: SignalSpan = {
    spanId: id(1), parentSpanId: null, sequence: 0, name: "agent", kind: "agent", status: "error",
    startTime: time(0), endTime: time(100_000), error: { type: "Error", message: "429 Too Many Requests" },
    inputKey: null, malformedArguments: false, turnLimitReported: false,
  };
  spans.push(root);
  for (let index = 1; index < n; index += 1) {
    const llm = index % 10 === 0 || index === n - 1;
    const failed = llm || index % 2 === 1;
    spans.push({
      spanId: id(index + 1), parentSpanId: root.spanId, sequence: index, name: llm ? "chat" : "read",
      kind: llm ? "llm" : "tool", status: failed ? "error" : "ok",
      startTime: time(index * 8), endTime: time(index * 8 + 5),
      error: failed ? (llm ? { type: "Error", message: "429 Too Many Requests" } : { type: "Error", message: "not found" }) : null,
      inputKey: null, malformedArguments: false, turnLimitReported: false,
    });
  }
  return spans;
}

test(`a flat trace, half of it retried failures: failure point and signals grow linearly${STRICT_PERF ? ", 12,000 spans in under 200 ms" : ""}`, async (t) => {
  const traces = new Map([6000, 12_000, 24_000].map((n) => [n, retriedTrace(n)]));
  const analyse = (n: number) => {
    const spans = traces.get(n) as SignalSpan[];
    return { outline: failureOutline(spans), signals: traceSignals(spans) };
  };
  const { outline, signals } = analyse(12_000);
  assert.ok(outline.recoveredSpanIds.length > 5000);
  assert.equal(outline.failureSpanId, id(12_000));
  const provider = signals.find((signal) => signal.kind === "provider_error");
  assert.match(provider?.message ?? "", /after 1199 retries/);

  const measured = await scaling(6000, analyse);
  t.diagnostic(measured.text);
  assert.ok(measured.ratio <= MAX_SCALING_RATIO, measured.text);
  if (STRICT_PERF) {
    let best = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 3; round += 1) {
      const started = performance.now();
      analyse(12_000);
      best = Math.min(best, performance.now() - started);
    }
    assert.ok(best < 200, `12,000 spans: ${best.toFixed(1)} ms`);
  }
});
