import { useId } from "react";

import type { TraceDiff } from "../api/types";
import { DIVERGENCE_ORDER } from "../lib/divergence";
import { DivergenceBadge } from "./DivergenceBadge";

/**
 * The divergences by class, and the "Hide wording-only changes" toggle.
 * Nothing from a server before divergence classes.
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
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
      {present.length > 0 && (
        <ul aria-label="Divergences by class" className="flex flex-wrap gap-1.5">
          {present.map((divergence) => (
            <li key={divergence}>
              <DivergenceBadge divergence={divergence} count={divergences[divergence]} />
            </li>
          ))}
        </ul>
      )}
      <label htmlFor={id} className="flex items-center gap-1.5 text-gray-700 dark:text-gray-300">
        <input id={id} type="checkbox" checked={hideWording} onChange={(event) => onHideWordingChange(event.target.checked)} />
        Hide wording-only changes
      </label>
    </div>
  );
}
