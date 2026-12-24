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

/** The decimals an amount needs, of the eight costs are kept to: at least two (0.8 → 2, 0.036 → 3, 0.00004830 → 7). */
function decimalsOf(usd: number): number {
  return Math.max(2, usd.toFixed(8).replace(/0+$/, "").split(".")[1]?.length ?? 0);
}

/**
 * Dollars with the decimals they need: $0.80, $0.036, $0.0000483. With
 * `decimals`, at least that many, so a column of amounts lines up.
 */
export function formatLineUsd(usd: number, decimals = 2): string {
  const [whole = "0", fraction = ""] = usd.toFixed(8).split(".");
  return `$${COUNT.format(Number(whole))}.${fraction.slice(0, Math.max(decimals, decimalsOf(usd)))}`;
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
  const decimals = Math.max(...breakdown.lines.map((line) => decimalsOf(line.usd)));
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
              <td>
                {/* The = signs line up at the left of the column, the amounts at their decimal point. */}
                <span className="flex justify-between gap-1">
                  <span>= </span>
                  <span>{formatLineUsd(line.usd, decimals)}</span>
                </span>
              </td>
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
