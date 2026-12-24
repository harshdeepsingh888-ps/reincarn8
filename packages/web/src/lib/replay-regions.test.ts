import { describe, expect, test } from "vitest";

import fixture from "../../../../fixtures/contract/replay-regions.json?raw";
import type { SpanKind, SpanOutlineNode, TraceOutline } from "../api/types";
import { exampleOutline, outlineSpan } from "../test/spans";
import { testAvailability } from "./make-test";
import { fullReplayRefusal, replayPlan } from "./replay";

/**
 * fixtures/contract/replay-regions.json: recorded traces, and which spans a
 * replay serves. The TypeScript SDK's replay is checked against the same
 * cases (packages/sdk/test/replay-regions.test.ts).
 */
interface RegionSpan {
  spanId: string;
  parentSpanId: string | null;
  name: string;
  kind: SpanKind;
  sequence: number | null;
  fate?: "served" | "live" | "inside_served" | "not_replayed";
}

interface RegionCase {
  name: string;
  from: string | null;
  refused?: string;
  webSkips?: string;
  spans: RegionSpan[];
}

const cases = (JSON.parse(fixture) as { cases: RegionCase[] }).cases;

/** The case's trace as the server's outline has it; the spans `unservable` names cannot be served. */
function outlineOf({ spans }: RegionCase, unservable: (spanId: string) => boolean): TraceOutline {
  const ids = new Set(spans.map(({ spanId }) => spanId));
  const node = ({ fate: _fate, ...span }: RegionSpan): SpanOutlineNode => ({
    ...outlineSpan(
      { ...span, unservable: unservable(span.spanId) ? "its output was cut" : null },
      spans.filter(({ parentSpanId }) => parentSpanId === span.spanId).map(node),
    ),
    parentSpanId: span.parentSpanId,
  });
  const outline = exampleOutline();
  return {
    ...outline,
    spans: spans.filter(({ parentSpanId }) => parentSpanId === null).map(node),
    orphans: spans.filter(({ parentSpanId }) => parentSpanId !== null && !ids.has(parentSpanId)).map(node),
  };
}

/** What the viewer foresees: the refusal of the plan, or of the whole run without a replay point. */
function refusalOf(regionCase: RegionCase, unservable: (spanId: string) => boolean) {
  const { spans } = outlineOf(regionCase, unservable);
  if (regionCase.from === null) {
    return fullReplayRefusal(spans);
  }
  const plan = replayPlan(spans, regionCase.from);
  if (!plan.available) {
    throw new Error(plan.reason);
  }
  return plan.refusal;
}

describe("fixtures/contract/replay-regions.json", () => {
  for (const regionCase of cases.filter(({ webSkips }) => webSkips === undefined)) {
    const { name, from, refused, spans } = regionCase;
    if (refused !== undefined) {
      test(`refused: ${name}`, () => {
        const outline = outlineOf(regionCase, () => false);
        const offered = from === null ? testAvailability(outline) : replayPlan(outline.spans, from);
        expect(offered.available).toBe(false);
      });
      continue;
    }
    test(name, () => {
      const served = spans.filter(({ fate }) => fate === "served").map(({ spanId }) => spanId);
      if (from !== null) {
        expect(replayPlan(outlineOf(regionCase, () => false).spans, from)).toMatchObject({ steps: served.length });
      }
      // Each span alone, so that the plan needs exactly the ones it serves.
      expect(spans.map(({ spanId }) => spanId).filter((id) => refusalOf(regionCase, (other) => other === id) !== null)).toEqual(served);
      const all = refusalOf(regionCase, () => true);
      expect(all && { first: all.span.spanId, count: all.count }).toEqual(
        served.length === 0 ? null : { first: served[0], count: served.length },
      );
    });
  }
});
