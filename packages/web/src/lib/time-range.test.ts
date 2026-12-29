import { describe, expect, test } from "vitest";

import { ANY_TIME, boundsOf, dayOf, readTimeRange, writeTimeRange } from "./time-range";

const read = (search: string) => readTimeRange(new URLSearchParams(search));

describe("the time a list of runs is of", () => {
  test("comes from the address, and what is no time or day counts for nothing", () => {
    expect(read("")).toEqual(ANY_TIME);
    expect(read("since=24h")).toEqual({ since: "24h", from: null, to: null });
    expect(read("since=soon")).toEqual(ANY_TIME);
    expect(read("from=2026-12-01&to=2026-12-24")).toEqual({ since: null, from: "2026-12-01", to: "2026-12-24" });
    expect(read("from=2026-02-30&to=24.12.2026")).toEqual(ANY_TIME);
    // One of them wins, and the other leaves the address with the next change.
    expect(read("since=7d&from=2026-12-01")).toEqual({ since: "7d", from: null, to: null });
  });

  test("goes back into the address, and out of it", () => {
    const params = new URLSearchParams("q=x&since=24h");
    writeTimeRange(params, { since: null, from: "2026-12-01", to: null });
    expect(params.toString()).toBe("q=x&from=2026-12-01");
    writeTimeRange(params, ANY_TIME);
    expect(params.toString()).toBe("q=x");
  });

  test("a while ago counts from now; days are whole, and both of them count", () => {
    const now = Date.parse("2026-12-28T10:00:00.000Z");
    expect(boundsOf(ANY_TIME, now)).toEqual({ from: null, to: null });
    expect(boundsOf({ ...ANY_TIME, since: "24h" }, now)).toEqual({ from: "2026-12-27T10:00:00.000Z", to: null });
    expect(boundsOf({ since: null, from: "2026-12-24", to: "2026-12-24" }, now)).toEqual({
      from: new Date(2026, 11, 24).toISOString(),
      to: new Date(2026, 11, 25).toISOString(),
    });
    expect(boundsOf({ since: null, from: null, to: "2026-12-31" }, now)).toEqual({ from: null, to: new Date(2027, 0, 1).toISOString() });
    expect(dayOf(new Date(2026, 0, 5, 23, 59).getTime())).toBe("2026-01-05");
  });
});
