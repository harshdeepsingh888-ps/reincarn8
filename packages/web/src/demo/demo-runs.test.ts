import { describe, expect, it } from "vitest";

import type { SpanOutlineNode, TraceOutline } from "../api/types";
import { failedStep, testAvailability } from "../lib/make-test";
import { replayPlan } from "../lib/replay";
import { exampleOutline, outlineSpan } from "../test/spans";
import { DEMO_RUNS, DEMO_SCORES, REAL_RUNS_AT, syntheticRuns, type DemoSpan } from "./demo-runs";
import { scrubFindings } from "./scrub";

const START = Date.parse("2026-03-02T09:00:00.000Z");

/** The synthetic runs' spans by run name, oldest run first. */
function runsByName(start = START): Map<string, DemoSpan[]> {
  const byTrace = new Map<string, DemoSpan[]>();
  for (const span of syntheticRuns(start)) byTrace.set(span.traceId, [...(byTrace.get(span.traceId) ?? []), span]);
  return new Map([...byTrace.values()].map((spans) => [spans[0]?.name ?? "", spans]));
}

function spansOf(name: string): DemoSpan[] {
  const spans = runsByName().get(name);
  if (spans === undefined) throw new Error(`No run ${name}`);
  return spans;
}

/** The run as the viewer gets it from the server. */
function outlineOf(name: string): TraceOutline {
  const [root, ...steps] = spansOf(name).map(({ traceId: _t, input: _i, output: _o, parentSpanId, error, ...span }) => ({
    ...span,
    parentSpanId: parentSpanId ?? null,
    error: error ?? null,
  }));
  if (root === undefined) throw new Error("No root span");
  const spans: SpanOutlineNode[] = [outlineSpan(root, steps.map((step) => outlineSpan(step)))];
  return { trace: { ...exampleOutline().trace, name, rootSpanId: root.spanId, status: root.status }, spans, orphans: [] };
}

describe("the demo's synthetic runs", () => {
  it("come at fixed offsets from the start, and list with the real runs in the expected order", () => {
    const runs = [...runsByName()].map(([name, spans]) => ({ name, at: Date.parse(spans[0]?.startTime ?? "") - START }));
    // The example agent's run, then its replay: recorded seconds after REAL_RUNS_AT.
    const real = [1, 2].map((order) => ({ name: "weather-agent", at: REAL_RUNS_AT + order }));
    expect([...runs, ...real].sort((a, b) => b.at - a.at).map((run) => run.name)).toEqual([...DEMO_RUNS]);

    // Started a day later, nothing but the times differs, all by that day.
    const day = 24 * 60 * 60_000;
    const back = (span: DemoSpan) => ({
      ...span,
      startTime: new Date(Date.parse(span.startTime) - day).toISOString(),
      endTime: new Date(Date.parse(span.endTime) - day).toISOString(),
    });
    expect(syntheticRuns(START + day).map(back)).toEqual(syntheticRuns(START));
  });

  it("are said to be good or bad only where they did not fail", () => {
    for (const { run } of DEMO_SCORES) {
      expect(spansOf(run)[0]?.status).toBe("ok");
    }
  });

  it.each([...new Set(DEMO_RUNS)].filter((name) => name !== "weather-agent"))(
    "%s numbers its spans in the order they start, inside its root span",
    (name) => {
      const [root, ...steps] = spansOf(name);
      const spans = spansOf(name);
      expect(spans.map((span) => span.sequence)).toEqual(spans.map((_, index) => index + 1));
      const starts = spans.map((span) => Date.parse(span.startTime));
      expect(starts).toEqual([...starts].sort((a, b) => a - b));
      expect(root?.parentSpanId).toBeUndefined();
      for (const step of steps) {
        expect(step.parentSpanId).toBe(root?.spanId);
        expect(Date.parse(step.endTime)).toBeGreaterThan(Date.parse(step.startTime));
        expect(Date.parse(step.endTime)).toBeLessThanOrEqual(Date.parse(root?.endTime ?? ""));
      }
    },
  );

  it.each([...new Set(DEMO_RUNS)].filter((name) => name !== "weather-agent"))(
    "%s offers a replay from every step, and a test",
    (name) => {
      const outline = outlineOf(name);
      expect(testAvailability(outline)).toEqual({ available: true });
      const steps = outline.spans[0]?.children ?? [];
      expect(steps.length).toBeGreaterThan(0);
      steps.forEach((step, index) => {
        expect(replayPlan(outline, step.spanId), step.name).toMatchObject({ available: true, refusal: null, steps: index });
      });
    },
  );

  it("no span id is in two runs: the recorder renumbers spans by id", () => {
    const ids = syntheticRuns(START).map((span) => span.spanId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("one run fails: its last step, tried three times, with nothing after it", () => {
    const failed = [...runsByName()].filter(([, spans]) => spans[0]?.status === "error").map(([name]) => name);
    expect(failed).toEqual(["demo-failed-booking"]);
    const spans = spansOf("demo-failed-booking");
    const tries = spans.slice(-3);
    expect(tries.map((span) => [span.name, span.status])).toEqual(Array(3).fill(["book_table", "error"]));
    expect(spans.filter((span) => span.status === "error")).toHaveLength(4);
    // "Make this a test" replays from the first try, with the steps before it served.
    const outline = outlineOf("demo-failed-booking");
    expect(failedStep(outline)?.spanId).toBe(tries[0]?.spanId);
  });

  it("one run loops: five searches in a row with the same input, though no model call repeats", () => {
    const spans = spansOf("demo-looping-agent");
    const inputs = (kind: DemoSpan["kind"]) => spans.filter((span) => span.kind === kind).map((span) => JSON.stringify(span.input));
    expect(inputs("tool")).toHaveLength(5);
    expect(new Set(inputs("tool")).size).toBe(1);
    expect(new Set(inputs("llm")).size).toBe(6);
    expect(spans.every((span) => span.status === "ok")).toBe(true);
  });

  it("hold nothing the demo must not publish", () => {
    expect(scrubFindings(JSON.stringify(syntheticRuns(START)))).toEqual([]);
  });
});
