import { STATE_LABELS, STATE_SHORT_LABELS } from "../lib/diff-tree";

/** The marker of a replay's step that was served from the recording, in the diff page's words. */
export function ServedBadge({ hidden = false }: { hidden?: boolean }) {
  return (
    <span
      aria-hidden={hidden ? "true" : undefined}
      data-served=""
      className="shrink-0 rounded border border-sky-400 px-1 text-[10px] leading-4 text-sky-800 dark:border-sky-700 dark:text-sky-300"
      title={STATE_LABELS.cached}
    >
      {STATE_SHORT_LABELS.cached}
    </span>
  );
}
