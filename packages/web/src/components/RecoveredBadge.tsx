/** What a recovered failed span is called, in the tree and the span panel. */
export const RECOVERED_TITLE = "Failed, then the run continued";
/** The same as a sentence of the span panel: a phone has no hover for the title. */
export const RECOVERED_NOTE = "Recovered: failed, then the run continued.";

/**
 * The marker of a failed span the run recovered from (a later call under
 * the same parent started after it ended): amber, with a visible label, so
 * it does not rest on colour alone.
 */
export function RecoveredBadge({ hidden = false }: { hidden?: boolean }) {
  return (
    <span
      aria-hidden={hidden ? "true" : undefined}
      data-recovered=""
      className="shrink-0 rounded border border-amber-400 px-1 text-[10px] leading-4 text-amber-800 dark:border-amber-600 dark:text-amber-300"
      title={RECOVERED_TITLE}
    >
      ↻ recovered
    </span>
  );
}
