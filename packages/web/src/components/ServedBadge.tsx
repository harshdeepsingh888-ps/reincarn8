import { STATE_LABELS, STATE_SHORT_LABELS } from "../lib/diff-tree";

/** The marker of a replay's step that was served from the recording, in the diff page's words. */
export function ServedBadge({ hidden = false }: { hidden?: boolean }) {
  return (
    <span
      aria-hidden={hidden ? "true" : undefined}
      data-served=""
      className="shrink-0 rounded bg-cyan px-1 text-[10px] leading-4 text-ink"
      title={STATE_LABELS.cached}
    >
      {STATE_SHORT_LABELS.cached}
    </span>
  );
}
