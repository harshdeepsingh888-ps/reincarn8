import { describe, expect, test } from "vitest";

import { LABELS, stepsAt, type Part } from "./run";

const PARTS: Part[] = [0, 1, 2, 3];
const column = <K extends keyof ReturnType<typeof stepsAt>[number]>(part: Part, key: K) =>
  stepsAt(part).map((step) => step[key]);
const tokens = (texts: string[]) =>
  texts.reduce((sum, text) => sum + Number(/([\d,]+) tokens/.exec(text)?.[1]?.replace(",", "") ?? 0), 0);

describe("the landing page's run, at each of its four keys", () => {
  test("is the same nine steps", () => {
    for (const part of PARTS) {
      expect(column(part, "number")).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(column(part, "name")).toEqual(column(0, "name"));
      expect(column(part, "kind").filter((kind) => kind === "LLM")).toHaveLength(4);
    }
  });

  test("played, it shows no error, only a tangle at step 7", () => {
    expect(new Set(column(0, "look"))).toEqual(new Set(["plain"]));
    expect(column(0, "status")).toEqual([
      "310 tokens",
      "420 tokens",
      "ran",
      "ran",
      "560 tokens",
      "ran",
      "ran",
      "1,180 tokens",
      "ran",
    ]);
    expect(column(0, "tangled").indexOf(true)).toBe(6);
  });

  test("stopped, step 7 is the bad one", () => {
    expect(column(1, "look").map((look) => look === "bad")).toEqual([0, 0, 0, 0, 0, 0, 1, 0, 0].map(Boolean));
    expect(column(1, "status")[6]).toBe("wrong word");
    expect(column(1, "tangled").indexOf(true)).toBe(6);
  });

  test("replayed, 1 to 6 are recorded and 7 to 9 live, lit one after the other", () => {
    expect(column(2, "look")).toEqual([...Array<string>(6).fill("recorded"), ...Array<string>(3).fill("live")]);
    expect(column(2, "status").slice(5)).toEqual(["recorded", "live", "live, 1,190 tokens", "live"]);
    expect(column(2, "tangled")).not.toContain(true);
    const delays = column(2, "delayMs");
    expect(delays).toEqual([...delays].sort((a, b) => a - b));
  });

  test("kept as a test, every step is recorded", () => {
    expect(new Set(column(3, "look"))).toEqual(new Set(["recorded"]));
    expect(new Set(column(3, "status"))).toEqual(new Set(["recorded"]));
  });

  test("the cassette's totals are the sum of the steps that ran", () => {
    for (const part of PARTS) {
      expect(tokens([LABELS[part].total]), String(part)).toBe(tokens(column(part, "status")));
    }
    // What the story says the replay saves.
    expect(tokens(column(0, "status").slice(0, 6))).toBe(1290);
  });
});
