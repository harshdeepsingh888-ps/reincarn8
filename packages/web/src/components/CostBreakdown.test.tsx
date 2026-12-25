import { render, screen, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";

import type { CostBreakdown } from "../api/types";
import { CostBreakdownDetails, formatLineUsd, pricesApplied } from "./CostBreakdown";

const GEMINI: CostBreakdown = {
  costUsd: 0.856,
  provider: "gemini",
  model: "gemini-3.1-pro-preview",
  tier: null,
  longContextFromInputTokens: 200_001,
  source: "https://ai.google.dev/gemini-api/docs/pricing",
  verifiedOn: "2026-12-23",
  lines: [
    { part: "input", lifetime: null, tokens: 200_000, usdPerMillion: 4, usd: 0.8 },
    { part: "cache_read", lifetime: null, tokens: 50_000, usdPerMillion: 0.4, usd: 0.02 },
    { part: "output", lifetime: null, tokens: 2_000, usdPerMillion: 18, usd: 0.036 },
  ],
};

/** claude-sonnet-4-6: 300 × $3 + 100 × $0.30 + 200 × $3.75 + 400 × $6 + 200 × $15, per million. */
const ANTHROPIC: CostBreakdown = {
  costUsd: 0.00708,
  provider: "anthropic",
  model: "claude-sonnet-4-6",
  tier: null,
  longContextFromInputTokens: null,
  source: "https://platform.claude.com/docs/en/about-claude/pricing",
  verifiedOn: "2026-12-14",
  lines: [
    { part: "input", lifetime: null, tokens: 300, usdPerMillion: 3, usd: 0.0009 },
    { part: "cache_read", lifetime: null, tokens: 100, usdPerMillion: 0.3, usd: 0.00003 },
    { part: "cache_write", lifetime: "5m", tokens: 200, usdPerMillion: 3.75, usd: 0.00075 },
    { part: "cache_write", lifetime: "1h", tokens: 400, usdPerMillion: 6, usd: 0.0024 },
    { part: "output", lifetime: null, tokens: 200, usdPerMillion: 15, usd: 0.003 },
  ],
};

/** Each row of the breakdown's table as its cells' text. */
function rows(): string[][] {
  return within(screen.getByRole("table"))
    .getAllByRole("row")
    .map((row) => Array.from(row.children, (cell) => cell.textContent ?? ""));
}

describe("CostBreakdownDetails", () => {
  test("a Gemini prompt over the long-context threshold: every line at its price, the tier, the source", () => {
    render(<CostBreakdownDetails detail={{ costUsd: 0.856, costBreakdown: GEMINI }} />);
    expect(screen.getByText("How this was estimated")).toBeTruthy();
    expect(rows()).toEqual([
      ["Input, uncached", "200,000", "× $4/M", "= $0.800"],
      ["Cache reads", "50,000", "× $0.4/M", "= $0.020"],
      ["Output", "2,000", "× $18/M", "= $0.036"],
      ["Total", "≈ $0.856 (as stored)"],
    ]);
    expect(
      screen.getByText(/Long-context prices \(prompts of 200,001 tokens or more\) for gemini \/ gemini-3\.1-pro-preview, as matched\./),
    ).toBeTruthy();
    const link = screen.getByRole("link", { name: "ai.google.dev" });
    expect(link.getAttribute("href")).toBe("https://ai.google.dev/gemini-api/docs/pricing");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.parentElement?.textContent).toBe("Prices from ai.google.dev, checked 2026-12-23.");
  });

  test("Anthropic cache writes by lifetime, one line each, at the table's own prices", () => {
    render(<CostBreakdownDetails detail={{ costUsd: 0.00708, costBreakdown: ANTHROPIC }} />);
    expect(rows()).toEqual([
      ["Input, uncached", "300", "× $3/M", "= $0.00090"],
      ["Cache reads", "100", "× $0.3/M", "= $0.00003"],
      ["Cache writes (5m)", "200", "× $3.75/M", "= $0.00075"],
      ["Cache writes (1h)", "400", "× $6/M", "= $0.00240"],
      ["Output", "200", "× $15/M", "= $0.00300"],
      ["Total", "≈ $0.00708 (as stored)"],
    ]);
    expect(screen.getByText(/^Standard prices for anthropic \/ claude-sonnet-4-6, as matched\.$/)).toBeTruthy();
  });

  test("the amounts line up at the decimal point, with the = signs in a column of their own, whatever their widths", () => {
    const lines: CostBreakdown["lines"] = [
      { part: "input", lifetime: null, tokens: 5_200_000, usdPerMillion: 3, usd: 15.6 },
      { part: "cache_read", lifetime: null, tokens: 50_000, usdPerMillion: 0.3, usd: 0.015 },
    ];
    render(<CostBreakdownDetails detail={{ costUsd: 15.615, costBreakdown: { ...GEMINI, costUsd: 15.615, lines } }} />);
    const amounts = screen.getAllByRole("row").slice(0, 2).map((row) => row.lastElementChild?.firstElementChild as HTMLElement);
    expect(amounts.map((amount) => Array.from(amount.children, (part) => part.textContent))).toEqual([
      ["= ", "$15.600"],
      ["= ", "$0.015"],
    ]);
    // The sign at the left of the cell, the amount at its right.
    for (const amount of amounts) expect(amount).toHaveClass("flex", "justify-between");
  });

  test("a source that is not an http(s) URL is shown as text, never as a link", () => {
    for (const source of ["javascript:alert(1)", "data:text/html,hi", "our contract, 2027"]) {
      const { unmount } = render(
        <CostBreakdownDetails detail={{ costUsd: 0.856, costBreakdown: { ...GEMINI, source, verifiedOn: null } }} />,
      );
      expect(screen.queryByRole("link")).toBeNull();
      expect(screen.getByText(source).tagName).toBe("SPAN");
      unmount();
    }
  });

  test("prices changed since the estimate: a note, no lines and no date", () => {
    render(<CostBreakdownDetails detail={{ costUsd: 0.000644, costBreakdown: null, costBreakdownNote: "prices_changed" }} />);
    expect(screen.getByText("The prices have changed since this estimate was made, so it is not broken down.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  test("a reported cost, a span with no estimate, or an older server: nothing", () => {
    const { container } = render(<CostBreakdownDetails detail={{ costUsd: 0.25 }} />);
    expect(container.innerHTML).toBe("");
  });
});

describe("pricesApplied and formatLineUsd", () => {
  test("names the tier or speed, and the long-context prices when they applied", () => {
    expect(pricesApplied({ tier: null, longContextFromInputTokens: null })).toBe("Standard prices");
    expect(pricesApplied({ tier: "fast", longContextFromInputTokens: null })).toBe("Fast speed prices");
    expect(pricesApplied({ tier: "priority", longContextFromInputTokens: 272_001 })).toBe(
      "priority tier, long-context prices (prompts of 272,001 tokens or more)",
    );
  });

  test("dollars to eight decimals, at least two, without trailing zeros", () => {
    expect(formatLineUsd(0.8)).toBe("$0.80");
    expect(formatLineUsd(0.000123456789)).toBe("$0.00012346");
    expect(formatLineUsd(0)).toBe("$0.00");
    expect(formatLineUsd(1234.5)).toBe("$1,234.50");
  });

  test("dollars to at least the decimals asked for, and never fewer than the amount needs", () => {
    expect(formatLineUsd(0.8, 3)).toBe("$0.800");
    expect(formatLineUsd(0, 5)).toBe("$0.00000");
    expect(formatLineUsd(0.036, 2)).toBe("$0.036");
    expect(formatLineUsd(0.0000483, 8)).toBe("$0.00004830");
  });
});
