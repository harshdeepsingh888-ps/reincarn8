import { useCallback, useState } from "react";

import type { DiffRow, DivergenceClass, TraceDiff } from "../api/types";
import { browserStorage } from "../connection/storage";

export const DIVERGENCE_ORDER: readonly DivergenceClass[] = ["status", "path", "arguments", "wording"];

export const DIVERGENCE_LABELS: Record<DivergenceClass, string> = {
  status: "status",
  path: "path",
  arguments: "arguments",
  wording: "wording",
};

export const DIVERGENCE_DESCRIPTIONS: Record<DivergenceClass, string> = {
  status: "One side succeeded and the other failed.",
  path: "The run took another path: another tool or span, a missing or extra span, or other tool calls.",
  arguments: "The same tool, called with other arguments.",
  wording: "The same step with other text: the same tool calls and inputs.",
};

/** Where the setting is kept, in localStorage. */
export const HIDE_WORDING_KEY = "reincarn8.diff.hideWording";

/** "Hide wording-only changes": on unless turned off, and remembered. */
export function useHideWording(): [boolean, (hide: boolean) => void] {
  const [hide, setHide] = useState(() => browserStorage()?.getItem(HIDE_WORDING_KEY) !== "false");
  const update = useCallback((next: boolean) => {
    setHide(next);
    try {
      browserStorage()?.setItem(HIDE_WORDING_KEY, String(next));
    } catch {
      // Storage full or blocked: the setting lasts for this page only.
    }
  }, []);
  return [hide, update];
}

/** The rows as the tree shows them with wording hidden: a wording-only row reads as the same. */
export function muteWording(rows: readonly DiffRow[]): DiffRow[] {
  return rows.map((row) => (row.divergence === "wording" ? { ...row, state: "same", changes: [], divergence: null } : row));
}

/**
 * The row "Jump to first divergence" goes to: with wording hidden, the
 * first that is not wording. A server before divergence classes has only
 * firstDivergence.
 */
export function divergenceToJump(summary: TraceDiff["summary"], hideWording: boolean): string | null {
  if (hideWording && summary.firstNonWordingDivergence !== undefined) {
    return summary.firstNonWordingDivergence;
  }
  return summary.firstDivergence;
}

/** What the page says when there is nothing to jump to. */
export function noDivergenceMessage(summary: TraceDiff["summary"], hideWording: boolean): string {
  return hideWording && summary.firstDivergence !== null
    ? "Only wording differs: the runs take the same path, with the same tool calls."
    : "No divergence: the runs match span for span.";
}
