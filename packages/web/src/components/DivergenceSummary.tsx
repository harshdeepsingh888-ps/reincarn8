import { useId } from "react";

import type { TraceDiff } from "../api/types";
import { DIVERGENCE_MEANINGS, DIVERGENCE_ORDER } from "../lib/divergence";
import { DivergenceBadge } from "./DivergenceBadge";

/**
 * The divergences by class, each with what it means, and the "Hide
 * wording-only changes" toggle when there are any to hide. Nothing from a
 * server before divergence classes.
 */
export function DivergenceSummary({
  diff,
  hideWording,
  onHideWordingChange,
}: {
  diff: TraceDiff;
  hideWording: boolean;
  onHideWordingChange: (hide: boolean) => void;
}) {
  const id = useId();
  const { divergences } = diff.summary;
  if (divergences === undefined) {
    return null;
  }
  const present = DIVERGENCE_ORDER.filter((divergence) => divergences[divergence] > 0);
  if (present.length === 0) {
    return null;
  }
  return (
    // Beside the totals where there is room, and otherwise on lines of its own.
    <div className="flex min-w-0 grow basis-[28rem] flex-wrap items-center gap-x-4 gap-y-1.5 text-sm">
      <ul aria-label="Divergences by class" className="flex flex-wrap gap-x-4 gap-y-1.5">
        {present.map((divergence) => (
          <li key={divergence} className="flex items-baseline gap-1.5">
            <DivergenceBadge divergence={divergence} count={divergences[divergence]} />{" "}
            <span className="text-xs text-gray-600 dark:text-gray-400">{DIVERGENCE_MEANINGS[divergence]}</span>
          </li>
        ))}
      </ul>
      {divergences.wording > 0 && (
        <label htmlFor={id} className="flex items-center gap-1.5 text-gray-700 dark:text-gray-300">
          <input id={id} type="checkbox" checked={hideWording} onChange={(event) => onHideWordingChange(event.target.checked)} />
          Hide wording-only changes
        </label>
      )}
    </div>
  );
}
