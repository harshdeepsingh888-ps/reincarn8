import { describe, expect, test } from "vitest";

import { offerInWords, priceInWords } from "./plan";

describe("a plan in words", () => {
  test.each([
    [{ amount: 900, currency: "usd", per: "month", every: 1 }, "$9 a month"],
    [{ amount: 1250, currency: "usd", per: "month", every: 1 }, "$12.50 a month"],
    [{ amount: 9000, currency: "eur", per: "year", every: 1 }, "€90 a year"],
    [{ amount: 79900, currency: "inr", per: "month", every: 3 }, "₹799 every 3 months"],
    [{ amount: 1500, currency: "jpy", per: "month", every: 1 }, "¥1,500 a month"],
  ])("the price %j", (price, words) => {
    expect(priceInWords(price)).toBe(words);
  });

  test("what it gives", () => {
    const gives = (steps: number | null, bytes: number | null, keptDays: number | null = null) => offerInWords({ limits: { steps, bytes }, keptDays });
    expect(gives(200_000, 5_000_000_000)).toBe("200,000 steps a month and 5 GB kept");
    expect(gives(null, 5_000_000_000)).toBe("any number of steps and 5 GB kept");
    expect(gives(200_000, null)).toBe("200,000 steps a month and as many runs kept as you like");
    expect(gives(200_000, 5_000_000_000, 90)).toBe("200,000 steps a month and 5 GB kept, each run for 90 days");
  });
});
