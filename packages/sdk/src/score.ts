import type { Mask } from "./mask";
import { MAX_ATTEMPTS, post, STARTING_BUDGET_MS } from "./post";
import type { Report } from "./report";
import type { Clock, FetchLike, Score } from "./types";
import { USER_AGENT } from "./version";

export interface ScoreDeps {
  baseUrl: string;
  apiKey: string;
  fetch: FetchLike;
  clock: Clock;
  report: Report;
  mask: Mask | undefined;
  random: () => number;
}

/**
 * Sends one score to POST /v1/traces/:traceId/scores, as patiently as a batch
 * of spans. Sent twice it is still one score, so an answer that got lost does
 * no harm. True once the server has it; what went wrong is reported, never
 * thrown.
 */
export async function sendScore(traceId: string, score: Score, deps: ScoreDeps): Promise<boolean> {
  const { baseUrl, apiKey, fetch, clock, report, mask, random } = deps;
  const failed = (problem: string, error?: unknown): false => {
    report("score_failed", `Could not score run ${String(traceId)}: ${problem}`, error);
    return false;
  };

  let request: { url: string; body: string };
  try {
    const { name, good, value, note } = score;
    const masked = mask !== undefined && typeof note === "string" ? mask(note, ["note"]) : note;
    request = {
      url: `${baseUrl}/v1/traces/${encodeURIComponent(traceId)}/scores`,
      body: JSON.stringify({ name, good, value, note: masked }),
    };
  } catch (error) {
    return failed("the score cannot be written as JSON", error);
  }

  const outcome = await post(
    { ...request, headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "User-Agent": USER_AGENT } },
    {
      fetch,
      clock,
      random,
      attempts: MAX_ATTEMPTS,
      // Keeps the process alive, unlike a retry of spans: whoever asked awaits the answer.
      wait: (ms) => new Promise((resolve) => void clock.setTimeout(resolve, ms)),
      exiting: () => false,
      onStarting: (problem) =>
        report(
          "server_unavailable",
          `The server answered ${problem}, so it may still be starting. Scoring the run is tried again for up to ${STARTING_BUDGET_MS / 1000} s`,
        ),
    },
  );
  switch (outcome.kind) {
    case "ok":
      return true;
    case "unauthorized":
      return failed("the server rejected the API key (401); check REINCARN8_API_KEY");
    case "too_large":
      return failed("the server rejected it as too large (413)");
    case "rejected":
      return failed(
        outcome.status === 404
          ? "the server has no such run (404). Score it once it has ended, with a key of its own project, on a server that has scores"
          : `HTTP ${outcome.status}: ${outcome.body.slice(0, 2000)}`,
      );
    case "failed":
      return failed(`${outcome.problem}, after ${outcome.attempts} attempts`);
  }
}
