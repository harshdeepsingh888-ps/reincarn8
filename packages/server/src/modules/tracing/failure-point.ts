/**
 * The failure point of a trace: where a failed run failed, telling a failed
 * call that its caller recovered from apart from one that ended the run. The
 * same rule as the SDKs' failurePoint / failure_point (both SDKs and this
 * module check fixtures/contract/failure-point.json):
 *
 * - A failed span is recovered when a later sibling (same parent, higher
 *   sequence) started at or after it ended: its caller went on to do more
 *   work, so the error did not end the caller. Otherwise it is terminal.
 * - From the failed root that ended last (a span whose parent is not in the
 *   trace counts as a root), go down through terminal failed children,
 *   taking the one that ended last (ties: the higher sequence). Where none
 *   remain, that span is the failure point.
 * - Null when no root failed.
 *
 * Unlike an SDK cassette, a stored span may have no sequence (OTLP). When
 * either of two siblings has none, the later one is the one that started at
 * or after the other ended, which the time test already says.
 *
 * Times are compared in whole milliseconds. Known limits: a parallel sibling
 * that started in the millisecond a failed call ended, though before it
 * ended, makes the call read as recovered; and a framework that catches an
 * error, makes another call, then raises the same error again makes the real
 * failure read as recovered, so the failure point is its parent.
 */

import type { SpanId, SpanStatus } from "./types";

/** The fields of a span the failure point needs. */
export interface FailurePointSpan {
  spanId: SpanId;
  parentSpanId: SpanId | null;
  sequence: number | null;
  status: SpanStatus;
  startTime: string;
  endTime: string;
}

/** Siblings by parent: spans whose parent is not in the trace are under null. */
function byParent<S extends FailurePointSpan>(spans: readonly S[]): Map<SpanId | null, S[]> {
  const ids = new Set(spans.map((span) => span.spanId));
  const children = new Map<SpanId | null, S[]>();
  for (const span of spans) {
    const parent = span.parentSpanId !== null && ids.has(span.parentSpanId) ? span.parentSpanId : null;
    children.set(parent, [...(children.get(parent) ?? []), span]);
  }
  return children;
}

function isLater(other: FailurePointSpan, span: FailurePointSpan): boolean {
  if (other.spanId === span.spanId) return false;
  return other.sequence === null || span.sequence === null || other.sequence > span.sequence;
}

/** True for a failed span that a later sibling recovered from. */
function recovered(span: FailurePointSpan, siblings: readonly FailurePointSpan[]): boolean {
  return siblings.some((other) => isLater(other, span) && millis(other.startTime) >= millis(span.endTime));
}

/**
 * The failed spans that no later sibling recovered from: a failed root is
 * always terminal, since roots do not recover one another.
 */
export function terminalFailures<S extends FailurePointSpan>(spans: readonly S[]): Set<SpanId> {
  const terminal = new Set<SpanId>();
  for (const [parent, siblings] of byParent(spans)) {
    for (const span of siblings) {
      if (span.status === "error" && (parent === null || !recovered(span, siblings))) terminal.add(span.spanId);
    }
  }
  return terminal;
}

/** The failure point of `spans`, or null when no root failed. */
export function failurePoint<S extends FailurePointSpan>(spans: readonly S[]): S | null {
  const children = byParent(spans);
  const terminal = terminalFailures(spans);
  const lastTerminal = (parent: SpanId | null) => lastEnded((children.get(parent) ?? []).filter((span) => terminal.has(span.spanId)));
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
export function failureOutline<S extends FailurePointSpan>(spans: readonly S[]): { failureSpanId: SpanId | null; recoveredSpanIds: SpanId[] } {
  const terminal = terminalFailures(spans);
  return {
    failureSpanId: failurePoint(spans)?.spanId ?? null,
    recoveredSpanIds: spans
      .filter((span) => span.status === "error" && !terminal.has(span.spanId))
      .sort((x, y) => millis(x.startTime) - millis(y.startTime) || (x.sequence ?? -1) - (y.sequence ?? -1))
      .map((span) => span.spanId),
  };
}

function lastEnded<S extends FailurePointSpan>(spans: readonly S[]): S | null {
  let last: S | null = null;
  for (const span of spans) {
    if (last === null) {
      last = span;
      continue;
    }
    const [end, lastEnd] = [millis(span.endTime), millis(last.endTime)];
    if (end > lastEnd || (end === lastEnd && (span.sequence ?? -1) > (last.sequence ?? -1))) last = span;
  }
  return last;
}

/** A timestamp in whole milliseconds. */
function millis(time: string): number {
  return Date.parse(time);
}
