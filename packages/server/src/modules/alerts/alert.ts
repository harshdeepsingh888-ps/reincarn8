/** An alert: what it waits for, and how it says so. */

export type AlertMetric = "failed" | "failedShare" | "cost" | "bad";
export type AlertPer = "hour" | "day";

export interface AlertRule {
  metric: AlertMetric;
  /** Runs, percent of the runs, or dollars. */
  atLeast: number;
  per: AlertPer;
  /** Only runs with this name; null for every run. */
  agent: string | null;
}

/** Of the runs that ended in the last hour, or day. */
export interface Counted {
  runs: number;
  failed: number;
  cost: number;
  /** Runs called bad in that time, whenever they ended. */
  bad: number;
}

export const PER_MS: Record<AlertPer, number> = { hour: 3_600_000, day: 86_400_000 };

/** Fewer runs than this have no share that means something: one of one is 100%. */
export const FEWEST_FOR_SHARE = 10;

const LONGEST_NAME = 80;

export function isReached({ metric, atLeast }: AlertRule, { runs, failed, cost, bad }: Counted): boolean {
  switch (metric) {
    case "failed":
      return failed >= atLeast;
    case "failedShare":
      return runs >= FEWEST_FOR_SHARE && (failed / runs) * 100 >= atLeast;
    case "cost":
      // A sum of many cents is a hair off.
      return cost >= atLeast - 1e-9;
    case "bad":
      return bad >= atLeast;
  }
}

/** On one line, and not all of a long one. */
function short(name: string): string {
  const line = name.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  return line.length <= LONGEST_NAME ? line : `${line.slice(0, LONGEST_NAME)}…`;
}

const number = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 1 });
const dollars = (value: number) => `$${value >= 0.01 || value === 0 ? value.toFixed(2) : value.toPrecision(2)}`;
const of = (agent: string | null) => (agent === null ? "" : ` of ${short(agent)}`);

export const aPer = (per: AlertPer) => (per === "hour" ? "an hour" : "a day");

/** "5 or more runs of support agent fail in an hour": what it waits for. */
export function describeRule({ metric, atLeast, per, agent }: AlertRule): string {
  const within = `in ${aPer(per)}`;
  switch (metric) {
    case "failed":
      return atLeast === 1 ? `a run${of(agent)} fails` : `${number(atLeast)} or more runs${of(agent)} fail ${within}`;
    case "failedShare":
      return `${number(atLeast)}% or more of the runs${of(agent)} fail ${within}`;
    case "cost":
      return `the runs${of(agent)} cost ${dollars(atLeast)} or more ${within}`;
    case "bad":
      return atLeast === 1 ? `a run${of(agent)} is scored bad` : `${number(atLeast)} or more runs${of(agent)} are scored bad ${within}`;
  }
}

/** What there is to say once it is reached. */
export function describeReached({ metric, per, agent }: AlertRule, { runs, failed, cost, bad }: Counted, project: string): string {
  const where = `in the last ${per}, in the project ${short(project)}.`;
  switch (metric) {
    case "failed":
      return `${number(failed)} ${failed === 1 ? "run" : "runs"}${of(agent)} failed ${where}`;
    case "failedShare":
      return `${number((failed / runs) * 100)}% of the runs${of(agent)} failed ${where} That is ${number(failed)} of ${number(runs)}.`;
    case "cost":
      return `The runs${of(agent)} cost ${dollars(cost)} ${where}`;
    case "bad":
      return `${number(bad)} ${bad === 1 ? "run" : "runs"}${of(agent)} ${bad === 1 ? "was" : "were"} scored bad ${where}`;
  }
}
