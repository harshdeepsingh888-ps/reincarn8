import type { RunScore, Score } from "../api/types";

/** The score that Good and Bad on a run's page give. */
export const REVIEW = "review";

/** As the server allows it. */
export const MAX_NOTE_LENGTH = 2000;

/** What a run's scores come to, as the server says it: its review decides, and without one a bad score does. */
export function sumUp(scores: readonly Score[]): RunScore | null {
  if (scores.length === 0) {
    return null;
  }
  const good = scores.find(({ name }) => name === REVIEW)?.good ?? scores.every((score) => score.good);
  return good ? "good" : "bad";
}

export function parseScoreFilter(value: string | null): RunScore | "none" | null {
  return value === "good" || value === "bad" || value === "none" ? value : null;
}
