import type { CostBreakdown as Breakdown, CostLine, SpanDetail } from "../api/types";

/**
 * "How this was estimated" under an estimated cost in the span panel: one
 * line per part of the usage (tokens × the table's price = dollars), the
 * price entry the span matched, the prices applied, and where they come
 * from. The server sends it only for an estimate its prices still give
 * (docs/COSTS.md); a reported cost and a span with no estimate get none.
 */

const COUNT = new Intl.NumberFormat("en-US");
/** A price as the table gives it: $0.075, $4, never rounded. */
const RATE = new Intl.NumberFormat("en-US", { maximumFractionDigits: 20 });

/** Dollars to the eight decimals costs are kept to, at least two shown: $0.80, $0.036, $0.00004830 → $0.0000483. */
export function formatLineUsd(usd: number): string {
  const [whole = "0", decimals = ""] = usd.toFixed(8).split(".");
  const kept = decimals.replace(/0+$/, "").padEnd(2, "0");
  return `$${COUNT.format(Number(whole))}.${kept}`;
}

const PARTS: Record<string, string> = {
  input: "Input",
  cache_read: "Cache reads",
  cache_write: "Cache writes",
  output: "Output",
};

function partLabel(line: CostLine, cached: boolean): string {
  if (line.part === "input" && cached) {
    return "Input, uncached";
  }
  const label = PARTS[line.part] ?? line.part;
  return line.lifetime === null ? label : `${label} (${line.lifetime})`;
}

/** The prices applied: "Standard prices", "Fast speed", "Priority tier", with long-context prices when they applied. */
export function pricesApplied(breakdown: Pick<Breakdown, "tier" | "longContextFromInputTokens">): string {
  const { tier, longContextFromInputTokens: from } = breakdown;
  const base = tier === null ? "Standard" : tier === "fast" ? "Fast speed" : `${tier} tier`;
  if (from === null) {
    return tier === null ? "Standard prices" : `${base} prices`;
  }
  const long = `long-context prices (prompts of ${COUNT.format(from)} tokens or more)`;
  return tier === null ? long.charAt(0).toUpperCase() + long.slice(1) : `${base}, ${long}`;
}

/** The source as a link only when it is an http(s) URL: a prices file can hold any text. */
export function SourceLink({ source }: { source: string }) {
  let url: URL | null = null;
  try {
    url = new URL(source);
  } catch {
    url = null;
  }
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) {
    return <span data-cost-source-text="">{source}</span>;
  }
  return (
    <a href={url.href} target="_blank" rel="noopener noreferrer" className="underline">
      {url.host}
    </a>
  );
}

export function CostBreakdownDetails({ detail }: { detail: Pick<SpanDetail, "costUsd" | "costBreakdown" | "costBreakdownNote"> }) {
  const breakdown = detail.costBreakdown;
  if (breakdown === undefined) {
    return null;
  }
  if (breakdown === null) {
    return detail.costBreakdownNote === "prices_changed" ? (
      <p className="mt-1 text-xs text-gray-500 dark:text-gray-400" data-cost-breakdown-note="prices_changed">
        The prices have changed since this estimate was made, so it is not broken down.
      </p>
    ) : null;
  }
  const cached = breakdown.lines.some((line) => line.part === "cache_read" || line.part === "cache_write");
  return (
    <details className="mt-1 text-xs" data-cost-breakdown="">
      <summary className="cursor-pointer text-gray-500 dark:text-gray-400">How this was estimated</summary>
      <table className="mt-1 tabular-nums">
        <tbody>
          {breakdown.lines.map((line, index) => (
            <tr key={index}>
              <th scope="row" className="pr-3 text-left font-normal text-gray-500 dark:text-gray-400">
                {partLabel(line, cached)}
              </th>
              <td className="pr-3 text-right">{COUNT.format(line.tokens)}</td>
              <td className="pr-3">× ${RATE.format(line.usdPerMillion)}/M</td>
              <td className="text-right">= {formatLineUsd(line.usd)}</td>
            </tr>
          ))}
          <tr>
            <th scope="row" className="pr-3 pt-1 text-left font-normal text-gray-500 dark:text-gray-400">
              Total
            </th>
            <td colSpan={3} className="pt-1 text-right">
              ≈ {formatLineUsd(detail.costUsd ?? breakdown.costUsd)} (as stored)
            </td>
          </tr>
        </tbody>
      </table>
      <p className="mt-1 text-gray-500 dark:text-gray-400">
        {pricesApplied(breakdown)} for {breakdown.provider} / {breakdown.model}, as matched.
      </p>
      {(breakdown.source !== null || breakdown.verifiedOn !== null) && (
        <p className="text-gray-500 dark:text-gray-400">
          {breakdown.source !== null && (
            <>
              Prices from <SourceLink source={breakdown.source} />
            </>
          )}
          {breakdown.verifiedOn !== null && (breakdown.source !== null ? `, checked ${breakdown.verifiedOn}` : `Prices checked ${breakdown.verifiedOn}`)}
          .
        </p>
      )}
    </details>
  );
}
