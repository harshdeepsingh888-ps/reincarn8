/**
 * The failure point of a trace: where a failed run failed, telling a failed
 * call that its caller recovered from apart from one that ended the run.
 *
 * - A failed span is recovered when a later sibling (same parent, higher
 *   sequence) started at or after it ended: its caller went on to do more
 *   work, so the error did not end the caller. Otherwise it is terminal.
 * - From the failed root that ended last (a span whose parent is not in the
 *   trace counts as a root), go down through terminal failed children,
 *   taking the one that ended last (ties: the higher sequence). Where none
 *   remain, that span is the failure point: a call that ended the run, or the
 *   agent's own code that failed after only recovered failures.
 * - Undefined when no root failed.
 *
 * Times are compared in whole milliseconds. Known limits: a parallel sibling
 * that started in the millisecond a failed call ended, though before it
 * ended, makes the call read as recovered; and a framework that catches an error, makes another call, then raises the same
 * error again makes the real failure read as recovered, so the failure point
 * is its parent: a step too high (a fuller replay), never the wrong step.
 *
 * fixtures/contract/failure-point.json holds the cases both SDKs check.
 */

/** The fields of a span the failure point needs. */
export interface FailurePointSpan {
  spanId: string;
  parentSpanId: string | null;
  sequence: number;
  status: "ok" | "error";
  startTime: string;
  endTime: string;
}

/** The failure point of `spans`, or undefined when no root failed. */
export function failurePoint<S extends FailurePointSpan>(spans: readonly S[]): S | undefined {
  const ids = new Set(spans.map((span) => span.spanId));
  const children = new Map<string | null, S[]>();
  for (const span of spans) {
    const parent = span.parentSpanId !== null && ids.has(span.parentSpanId) ? span.parentSpanId : null;
    children.set(parent, [...(children.get(parent) ?? []), span]);
  }
  const terminal = (siblings: readonly S[], areRoots: boolean): S[] =>
    siblings.filter(
      (span) =>
        span.status === "error" &&
        (areRoots ||
          !siblings.some((other) => other.sequence > span.sequence && millis(other.startTime) >= millis(span.endTime))),
    );
  // Roots are not recovered by one another: each failed root is a candidate.
  let current = lastEnded(terminal(children.get(null) ?? [], true));
  const seen = new Set<string>();
  while (current !== undefined && !seen.has(current.spanId)) {
    seen.add(current.spanId);
    const next = lastEnded(terminal(children.get(current.spanId) ?? [], false));
    if (next === undefined) return current;
    current = next;
  }
  return current;
}

function lastEnded<S extends FailurePointSpan>(spans: readonly S[]): S | undefined {
  let last: S | undefined;
  for (const span of spans) {
    if (last === undefined) {
      last = span;
      continue;
    }
    const [end, lastEnd] = [millis(span.endTime), millis(last.endTime)];
    if (end > lastEnd || (end === lastEnd && span.sequence > last.sequence)) last = span;
  }
  return last;
}

/** A timestamp in whole milliseconds: the precision the SDKs record. */
function millis(time: string): number {
  return Date.parse(time);
}
