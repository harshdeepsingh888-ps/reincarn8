import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { SpanId, SpanOutlineNode, TraceId, TraceOutline } from "../../src/modules/tracing/types";
import type { RecordedCall } from "../../src/modules/tracing/unservable";

/** fixtures/contract/unservable.json, which the TypeScript SDK's rule is checked against too. */
const FIXTURE = join(__dirname, "..", "..", "..", "..", "fixtures", "contract", "unservable.json");

interface UnservableCase {
  name: string;
  contentCaptured: boolean;
  span: RecordedCall;
  reason: string | null | { typescript: string; python: string; server: string };
}

/**
 * The one case the outline gets wrong, as documented: it does not read
 * outputs, and only a client other than the SDKs sends a truncation marker
 * without listing it in reincarn8.truncated_fields.
 */
const UNSEEN = "an output cut to a marker that truncated_fields does not list";

export const UNSERVABLE_CASES = (JSON.parse(readFileSync(FIXTURE, "utf8")) as { cases: UnservableCase[] }).cases.map(
  ({ reason, ...rest }) => {
    const expected = typeof reason === "string" || reason === null ? reason : reason.server;
    return { ...rest, expected, inOutline: rest.name === UNSEEN ? null : expected };
  },
);

const ROOT: SpanId = "e000000000000001";
const CALL: SpanId = "e000000000000002";

/** A trace with a case's span under a root span, as a client sends it; the root has the trace's content, if any. */
export function traceOfCase(
  { contentCaptured, span }: (typeof UNSERVABLE_CASES)[number],
  traceId: TraceId,
): Array<Record<string, unknown>> {
  const times = { startTime: "2026-01-01T00:00:00Z", endTime: "2026-01-01T00:00:01Z" };
  return [
    { traceId, spanId: ROOT, name: "agent", kind: "agent", status: "ok", sequence: 0, ...times, ...(contentCaptured ? { input: null } : {}) },
    {
      traceId,
      spanId: CALL,
      parentSpanId: ROOT,
      name: "call",
      sequence: 1,
      ...times,
      ...span,
      ...(span.status === "error" ? { error: { message: "failed" } } : {}),
    },
  ];
}

/** The outline's `unservable` of the root span and of the case's span. */
export function unservableOf(outline: TraceOutline | null): Array<string | null | undefined> {
  const root: SpanOutlineNode | undefined = outline?.spans[0];
  return [root?.unservable, root?.children[0]?.unservable];
}
