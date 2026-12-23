import { describe, expect, test } from "vitest";

// The SDKs' contract fixture, as text: the same file both SDKs' tests read.
import fixture from "../../../../fixtures/contract/replay-messages.json?raw";
import { callLabel } from "./call-label";

interface Case {
  name: string;
  message: string;
  args: unknown[];
  expected: string;
}

const cases = (JSON.parse(fixture) as { cases: Case[] }).cases.filter(
  (each) => each.message === "call_label",
);

describe("the viewer's call labels match the SDKs'", () => {
  test("the fixture has call_label cases", () => {
    expect(cases.length).toBeGreaterThan(0);
  });

  test.each(cases.map((each) => [each.name, each] as const))("%s", (_, each) => {
    const [kind, name, nth] = each.args as [string, string, number];
    expect(callLabel(kind, name, nth)).toBe(each.expected);
  });

  test("11th to 13th, and 21st to 23rd", () => {
    expect([11, 12, 13, 21, 22, 23, 111].map((nth) => callLabel("llm", "chat", nth))).toEqual([
      'the 11th llm "chat"',
      'the 12th llm "chat"',
      'the 13th llm "chat"',
      'the 21st llm "chat"',
      'the 22nd llm "chat"',
      'the 23rd llm "chat"',
      'the 111th llm "chat"',
    ]);
  });
});
