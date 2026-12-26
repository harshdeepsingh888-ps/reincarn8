import type { SpanStatus } from "../api/types";

/** A failure stands out: a solid tag, where OK is plain text. */
export function StatusBadge({ status }: { status: SpanStatus }) {
  return status === "error" ? (
    <span className="inline-flex items-center gap-1 rounded bg-coral px-1.5 py-0.5 text-xs font-semibold text-ink">
      <span aria-hidden="true">✕</span>
      Error
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
      <span aria-hidden="true">✓</span>
      OK
    </span>
  );
}
