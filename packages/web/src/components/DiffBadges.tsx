import type { DiffState } from "../api/types";
import { STATE_LABELS, STATE_SHORT_LABELS } from "../lib/diff-tree";

/** Full class names, so Tailwind sees them. A solid tag is what a replay changed or was served; the quiet states stay soft. */
const STATE_STYLES: Record<DiffState, string> = {
  same: "bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300",
  changed: "bg-go text-ink",
  added: "bg-emerald-300 text-ink",
  removed: "bg-coral text-ink",
  cached: "bg-cyan text-ink",
  skipped: "bg-gray-100 italic text-gray-500 dark:bg-gray-900 dark:text-gray-400",
  not_run: "bg-gray-100 text-gray-500 dark:bg-gray-900 dark:text-gray-400",
};

/**
 * A diff row's state, in words: never colour alone. `short`: below sm the
 * short label ("served" for "served from recording"), with the full one on hover.
 */
export function DiffStateBadge({ state, count, short = false }: { state: DiffState; count?: number; short?: boolean }) {
  const full = STATE_LABELS[state];
  const shortened = short && STATE_SHORT_LABELS[state] !== full;
  return (
    <span
      title={shortened ? full : undefined}
      className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium ${STATE_STYLES[state]}`}
    >
      {count !== undefined && <span className="font-semibold">{count.toLocaleString("en-US")}</span>}
      {shortened ? (
        <>
          <span className="sm:hidden">{STATE_SHORT_LABELS[state]}</span>
          <span className="hidden sm:inline">{full}</span>
        </>
      ) : (
        full
      )}
    </span>
  );
}

/** Marks a trace recorded by r8.replay. */
export function ReplayBadge({ title }: { title?: string }) {
  return (
    <span
      title={title}
      className="inline-flex shrink-0 items-center rounded bg-cyan px-1.5 py-0.5 text-xs font-semibold text-ink"
    >
      Replay
    </span>
  );
}
