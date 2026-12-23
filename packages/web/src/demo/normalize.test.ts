import { describe, expect, it } from "vitest";

import { demoFixture } from "../test/fixtures/demo-data";
import { normalizeRecording, outlineSpanIds, type FixedId } from "./normalize";

const fixedId: FixedId = (kind, index, length) =>
  `${kind === "trace" ? "7" : "5"}${index.toString(16)}`.padEnd(length, "0");
const START = Date.parse("2026-01-01T00:00:00.000Z");

describe("normalizeRecording", () => {
  it("renumbers ids oldest run first, shifts every time to the fixed start, and hides the repository's path", () => {
    const data = demoFixture();
    data.outlines["a0000000000000000000000000000001"] = {
      stack: [
        "at run (D:\\Dev\\repo\\examples\\agent.ts:4:2)",
        "at run (D:/Dev/repo/examples/agent.ts:4:2)",
        "at run (file:///D:/Dev/repo/examples/agent.ts:4:2)",
      ],
      at: "2026-03-02T09:01:30Z",
    };
    const text = normalizeRecording(data, { start: START, repoRoot: "D:\\Dev\\repo", fixedId });
    const result = JSON.parse(text) as ReturnType<typeof demoFixture>;

    // Oldest first: the cost run, the base run, then its replay.
    expect(result.traces.map((trace) => trace.traceId)).toEqual([
      "72000000000000000000000000000000",
      "71000000000000000000000000000000",
      "70000000000000000000000000000000",
    ]);
    expect(result.traces[0]?.replayOf).toEqual({
      traceId: "71000000000000000000000000000000",
      spanId: "5000000000000000",
    });
    expect(Object.keys(result.spans["71000000000000000000000000000000"] ?? {})).toEqual(["5000000000000000"]);
    expect(result.diffs[0]).toMatchObject({
      base: "71000000000000000000000000000000",
      head: "72000000000000000000000000000000",
    });
    // The oldest run started at 09:00; it now starts at START, and the others keep their offsets.
    expect(result.traces.map((trace) => trace.startTime)).toEqual([
      "2026-01-01T00:02:00.000Z",
      "2026-01-01T00:01:00.000Z",
      "2026-01-01T00:00:00.000Z",
    ]);
    expect(result.outlines["71000000000000000000000000000000"]).toEqual({
      stack: [
        "at run (/reincarn8\\examples\\agent.ts:4:2)",
        "at run (/reincarn8/examples/agent.ts:4:2)",
        "at run (/reincarn8/examples/agent.ts:4:2)",
      ],
      at: "2026-01-01T00:01:30.000Z",
    });
    expect(text).not.toContain("D:");
  });

  it("gives the same text for the same recording", () => {
    const options = { start: START, repoRoot: "/home/runner/work/reincarn8", fixedId };
    expect(normalizeRecording(demoFixture(), options)).toBe(normalizeRecording(demoFixture(), options));
  });
});

describe("outlineSpanIds", () => {
  it("takes a run's own spans, children and orphans included, and not the span its replay came from", () => {
    const node = (spanId: string, children: unknown[] = []) => ({ spanId, children });
    const outline = {
      trace: {
        traceId: "a0000000000000000000000000000002",
        replayOf: { traceId: "a0000000000000000000000000000001", spanId: "f000000000000009" },
      },
      spans: [
        node("c000000000000001", [node("c000000000000002", [node("c000000000000003")]), node("c000000000000004")]),
      ],
      orphans: [node("c000000000000005")],
      failureSpanId: null,
    };
    expect([...outlineSpanIds(outline)].sort()).toEqual([
      "c000000000000001",
      "c000000000000002",
      "c000000000000003",
      "c000000000000004",
      "c000000000000005",
    ]);
    expect(outlineSpanIds(outline)).toHaveLength(5);
    expect(outlineSpanIds(outline)).not.toContain("f000000000000009");
    expect(outlineSpanIds({ trace: {} })).toEqual([]);
  });
});
