import type { DivergenceClass } from "../api/types";
import { DIVERGENCE_DESCRIPTIONS, DIVERGENCE_LABELS } from "../lib/divergence";

const STYLES: Record<DivergenceClass, string> = {
  status: "border-red-300 text-red-800 dark:border-red-800 dark:text-red-300",
  path: "border-orange-300 text-orange-800 dark:border-orange-800 dark:text-orange-300",
  arguments: "border-amber-300 text-amber-800 dark:border-amber-800 dark:text-amber-300",
  wording: "border-gray-300 text-gray-600 dark:border-gray-700 dark:text-gray-400",
};

/** How much a divergence matters: status, path, arguments or wording. */
export function DivergenceBadge({ divergence, count }: { divergence: DivergenceClass | null | undefined; count?: number }) {
  if (divergence === null || divergence === undefined) {
    return null;
  }
  return (
    <span
      title={DIVERGENCE_DESCRIPTIONS[divergence]}
      className={`inline-flex shrink-0 items-center gap-1 rounded border px-1 text-xs ${STYLES[divergence]}`}
    >
      {count !== undefined && <span className="tabular-nums font-semibold">{count.toLocaleString("en-US")}</span>}
      {DIVERGENCE_LABELS[divergence]}
    </span>
  );
}
