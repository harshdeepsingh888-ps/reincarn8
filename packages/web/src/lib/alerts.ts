import type { AlertRule } from "../api/account";
import { formatCost } from "./format";

/** "5 or more runs of support agent fail in an hour": when an alert writes. */
export function alertInWords({ metric, atLeast, per, agent }: AlertRule): string {
  const of = agent === null ? "" : ` of ${agent}`;
  const within = per === "hour" ? "in an hour" : "in a day";
  switch (metric) {
    case "failed":
      return atLeast === 1 ? `A run${of} fails` : `${atLeast.toLocaleString("en-US")} or more runs${of} fail ${within}`;
    case "failedShare":
      return `${atLeast}% or more of the runs${of} fail ${within}`;
    case "cost":
      return `The runs${of} cost ${formatCost(atLeast)} or more ${within}`;
    case "bad":
      return atLeast === 1 ? `A run${of} is scored bad` : `${atLeast.toLocaleString("en-US")} or more runs${of} are scored bad ${within}`;
  }
}
