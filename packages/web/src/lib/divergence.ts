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
  status: "One side succeeded and the other failed, or they failed with different error types.",
  path: "The run took another path: another tool or span, a missing or extra span, or other tool calls.",
  arguments: "The same step with other parameters: other tool arguments, or another model.",
  wording: "The same step with other text: the same model, tool calls and inputs.",
};

/** The same, short enough to stand beside the chips over the tree. */
export const DIVERGENCE_MEANINGS: Record<DivergenceClass, string> = {
  status: "ok in one run and failed in the other, or failed differently",
  path: "another step, a missing or extra one, or other tool calls",
  arguments: "the same step with other arguments or another model",
  wording: "the same step with other text",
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

/** Whether the tree greys out `row`: a wording-only change, with wording hidden. */
export function isMutedRow(row: DiffRow, hideWording: boolean): boolean {
  return hideWording && row.divergence === "wording";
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

/**
 * Where the page jumps, and selects on load: the divergence to jump to, or
 * when nothing diverged but the replay stopped early, its first span not run.
 */
export function jumpTarget(diff: TraceDiff, hideWording: boolean): string | null {
  return divergenceToJump(diff.summary, hideWording) ?? diff.rows.find((row) => row.state === "not_run")?.key ?? null;
}

/** What the page says when there is nothing to jump to. */
export function noDivergenceMessage(summary: TraceDiff["summary"], hideWording: boolean): string {
  return hideWording && summary.firstDivergence !== null
    ? "Only wording differs: the runs take the same path, with the same tool calls."
    : "No divergence: the runs match span for span.";
}
