import type { DemoData } from "../../demo/demo-data";
import { traceSummary } from "../helpers";

/**
 * A small hand-written stand-in for the demo's recorded runs (the real ones
 * are recorded in CI: scripts/record-demo.ts): three runs, newest first,
 * one a replay of another, a span each, one diff.
 */
export const BASE_ID = "a0000000000000000000000000000001";
export const REPLAY_ID = "a0000000000000000000000000000002";
export const COST_ID = "a0000000000000000000000000000003";

export function demoFixture(): DemoData {
  return {
    version: 1,
    traces: [
      traceSummary({
        traceId: REPLAY_ID,
        name: "weather-agent",
        startTime: "2026-03-02T09:02:00.000Z",
        replayOf: { traceId: BASE_ID, spanId: "b000000000000002" },
      }),
      traceSummary({ traceId: BASE_ID, name: "weather-agent", status: "error", startTime: "2026-03-02T09:01:00.000Z" }),
      traceSummary({ traceId: COST_ID, name: "demo-research-agent", startTime: "2026-03-02T09:00:00.000Z" }),
    ],
    outlines: {
      [BASE_ID]: { outline: BASE_ID },
      [REPLAY_ID]: { outline: REPLAY_ID },
      [COST_ID]: { outline: COST_ID },
    },
    spans: {
      [BASE_ID]: { b000000000000002: { span: "get_weather" } },
      [REPLAY_ID]: { c000000000000002: { span: "get_weather, replayed" } },
      [COST_ID]: {},
    },
    diffs: [{ base: BASE_ID, head: REPLAY_ID, body: { diff: "base to replay" } }],
    pricing: { tableDate: "2026-12-14" },
  };
}
