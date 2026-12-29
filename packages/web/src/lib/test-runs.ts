import type { TestRunSummary } from "../api/types";
import { amount } from "./words";

/** "All 12 passed", "1 of 12 failed". */
export function resultInWords({ passed, failed }: Pick<TestRunSummary, "passed" | "failed">): string {
  const all = passed + failed;
  if (failed > 0) {
    return `${failed} of ${all} failed`;
  }
  return all === 1 ? "The test passed" : `All ${all} passed`;
}

/** What the tests ran on: "main at 1a2b3c4", or what is known of it. */
export function whereInWords({ branch, commit }: Pick<TestRunSummary, "branch" | "commit">): string | null {
  const short = commit?.slice(0, 7);
  if (branch === null) {
    return short ?? null;
  }
  return short === undefined ? branch : `${branch} at ${short}`;
}

/** "3 from the recording, 1 live". */
export function callsInWords({ cached, live, blocked }: { cached: number; live: number; blocked: number }): string {
  return [
    ...(cached > 0 ? [`${cached} from the recording`] : []),
    ...(live > 0 ? [`${live} live`] : []),
    ...(blocked > 0 ? [`${blocked} blocked`] : []),
  ].join(", ") || amount(0, "call");
}
