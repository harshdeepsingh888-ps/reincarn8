import type { Plan } from "../api/account";
import { formatBytes } from "./format";

/** "$9 a month", "€90 a year", "$25 every 3 months". */
export function priceInWords({ amount, currency, per, every }: NonNullable<Plan["offer"]["price"]>): string {
  const money = new Intl.NumberFormat("en-US", { style: "currency", currency, trailingZeroDisplay: "stripIfInteger" });
  // Polar counts in the smallest unit: cents, or whole yen.
  const whole = amount / 10 ** (money.resolvedOptions().maximumFractionDigits ?? 2);
  return `${money.format(whole)} ${every === 1 ? `a ${per}` : `every ${every} ${per}s`}`;
}

/** What a plan gives: "200,000 steps a month and 5 GB kept, each run for 90 days". */
export function offerInWords({ limits: { steps, bytes }, keptDays }: Pick<Plan["offer"], "limits" | "keptDays">): string {
  const room = [
    steps === null ? "any number of steps" : `${steps.toLocaleString("en-US")} steps a month`,
    bytes === null ? "as many runs kept as you like" : `${formatBytes(bytes)} kept`,
  ].join(" and ");
  return keptDays === null ? room : `${room}, each run for ${keptDays.toLocaleString("en-US")} days`;
}
