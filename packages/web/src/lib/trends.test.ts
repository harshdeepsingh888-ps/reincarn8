import { describe, expect, test } from "vitest";

import { ANY_TIME } from "./time-range";
import { inSlots, slotsOf, ticksFor, trendTimes } from "./trends";

const local = (...parts: [number, number, number, number?, number?]) => new Date(...parts).getTime();
const iso = (...parts: [number, number, number, number?, number?]) => new Date(local(...parts)).toISOString();
const NOW = local(2026, 11, 27, 15, 20);

describe("the times to ask for", () => {
  test("the last days are today, so far, and the whole days before it", () => {
    expect(trendTimes(ANY_TIME, NOW)).toEqual({ from: iso(2026, 11, 21), to: null, by: "day" });
    expect(trendTimes({ ...ANY_TIME, since: "30d" }, NOW)).toEqual({ from: iso(2026, 10, 28), to: null, by: "day" });
    expect(slotsOf(trendTimes(ANY_TIME, NOW), NOW).map(({ short }) => short)).toEqual(["Dec 21", "Dec 22", "Dec 23", "Dec 24", "Dec 25", "Dec 26", "Dec 27"]);
  });

  test("a day is shown in hours, this one so far among them", () => {
    const times = trendTimes({ ...ANY_TIME, since: "24h" }, NOW);
    expect(times).toEqual({ from: iso(2026, 11, 26, 16), to: null, by: "hour" });
    const slots = slotsOf(times, NOW);
    expect(slots).toHaveLength(24);
    expect([slots[0]?.long, slots.at(-1)?.short, slots.at(-1)?.long]).toEqual(["Dec 26, 2026, 16:00", "15:00", "Dec 27, 2026, 15:00, so far"]);
  });

  test("between days: both count, one or two of them in hours, and none that is still to come", () => {
    const one = { since: null, from: "2026-12-24", to: "2026-12-24" };
    expect(trendTimes(one, NOW)).toEqual({ from: iso(2026, 11, 24), to: iso(2026, 11, 25), by: "hour" });
    expect(slotsOf(trendTimes(one, NOW), NOW)).toHaveLength(24);
    const more = trendTimes({ since: null, from: "2026-12-25", to: "2026-12-31" }, NOW);
    expect(more.by).toBe("day");
    expect(slotsOf(more, NOW).map(({ long }) => long)).toEqual(["Dec 25, 2026", "Dec 26, 2026", "Dec 27, 2026, so far"]);
    // With no first day, the 30 before the last one.
    expect(slotsOf(trendTimes({ since: null, from: null, to: "2026-12-10" }, NOW), NOW)).toHaveLength(30);
  });
});

test("each number goes to the hour or day it is of", () => {
  const slots = slotsOf(trendTimes(ANY_TIME, NOW), NOW);
  const numbers = { runs: 1, failed: 0, costUsd: null, runsWithoutCost: 0, inputTokens: null, outputTokens: null, medianMs: 1, p95Ms: 1 };
  const [first, last] = [{ ...numbers, start: iso(2026, 11, 21) }, { ...numbers, start: iso(2026, 11, 27) }];
  expect(inSlots(slots, [first, last])).toEqual([first, undefined, undefined, undefined, undefined, undefined, last]);
  expect(inSlots(slots, [{ ...numbers, start: iso(2026, 11, 1) }]).every((slot) => slot === undefined)).toBe(true);
});

test.each<[number, boolean, number[]]>([
  [0, true, [0, 1]],
  [1, true, [0, 1]],
  [2, true, [0, 1, 2]],
  [7, true, [0, 5, 10]],
  [26, true, [0, 10, 20, 30]],
  [30, true, [0, 10, 20, 30]],
  [0.58, false, [0, 0.2, 0.4, 0.6]],
  [0.0003, false, [0, 0.0001, 0.0002, 0.0003]],
  [1234, true, [0, 500, 1000, 1500]],
])("the axis for %d", (most, whole, ticks) => {
  expect(ticksFor(most, whole)).toEqual(ticks);
});
