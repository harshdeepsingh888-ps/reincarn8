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
    const siblings = children.get(parent);
    if (siblings === undefined) children.set(parent, [span]);
    else siblings.push(span);
  }
  return children;
}

/** The larger of two times; a time that is not one (NaN) never wins, as it never compares. */
function later(a: number, b: number): number {
  return Number.isNaN(b) || b <= a ? a : b;
}

/**
 * For each failed span among `siblings`, whether a later sibling recovered
 * from it: one that started at or after it ended, where later means a
 * higher sequence, or either of the two has none. Checking each failed
 * span against every sibling took O(failed × siblings), which a flat run
 * of thousands of retried calls made seconds; this is O(s log s): the
 * latest start among siblings with no sequence, and among those with a
 * sequence above each one.
 */
function recoveredAmong(siblings: readonly FailurePointSpan[]): Set<FailurePointSpan> {
  const recovered = new Set<FailurePointSpan>();
  const failed = siblings.filter((span) => span.status === "error");
  if (failed.length === 0) return recovered;

  // Spans with no sequence are later than every other sibling: the two
  // latest starts among them, so one of them can leave itself out.
  let unsequenced: Array<{ span: FailurePointSpan; start: number }> = [];
  for (const span of siblings) {
    if (span.sequence !== null) continue;
    const start = millis(span.startTime);
    if (Number.isNaN(start)) continue;
    unsequenced.push({ span, start });
    unsequenced = unsequenced.sort((a, b) => b.start - a.start).slice(0, 2);
  }
  const latestUnsequencedBesides = (span: FailurePointSpan) =>
    unsequenced.find((entry) => entry.span !== span)?.start ?? Number.NEGATIVE_INFINITY;

  // The latest start among siblings with a sequence above a given one.
  const sequenced = siblings
    .filter((span) => span.sequence !== null)
    .map((span) => ({ sequence: span.sequence as number, start: millis(span.startTime) }))
    .sort((a, b) => a.sequence - b.sequence);
  const latestAbove = new Array<number>(sequenced.length + 1).fill(Number.NEGATIVE_INFINITY);
  for (let index = sequenced.length - 1; index >= 0; index -= 1) {
    latestAbove[index] = later(latestAbove[index + 1] as number, (sequenced[index] as { start: number }).start);
  }
  /** The first index with a sequence above `sequence`. */
  const firstAbove = (sequence: number) => {
    let low = 0;
    let high = sequenced.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((sequenced[middle] as { sequence: number }).sequence <= sequence) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  // A span with no sequence: every sibling with one is later than it.
  const latestSequenced = latestAbove[0] as number;

  for (const span of failed) {
    const end = millis(span.endTime);
    const latest =
      span.sequence === null
        ? later(latestSequenced, latestUnsequencedBesides(span))
        : later(latestAbove[firstAbove(span.sequence)] as number, latestUnsequencedBesides(span));
    if (latest >= end) recovered.add(span);
  }
  return recovered;
}

/**
 * The failed spans that no later sibling recovered from: a failed root is
 * always terminal, since roots do not recover one another.
 */
export function terminalFailures<S extends FailurePointSpan>(spans: readonly S[]): Set<SpanId> {
  const terminal = new Set<SpanId>();
  for (const [parent, siblings] of byParent(spans)) {
    const recovered = parent === null ? new Set<FailurePointSpan>() : recoveredAmong(siblings);
    for (const span of siblings) {
      if (span.status === "error" && !recovered.has(span)) terminal.add(span.spanId);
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
  // Each start parsed once, not in every comparison.
  const recovered = spans
    .filter((span) => span.status === "error" && !terminal.has(span.spanId))
    .map((span) => ({ span, start: millis(span.startTime) }));
  return {
    failureSpanId: failurePoint(spans)?.spanId ?? null,
    recoveredSpanIds: recovered
      .sort((x, y) => x.start - y.start || (x.span.sequence ?? -1) - (y.span.sequence ?? -1))
      .map(({ span }) => span.spanId),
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
