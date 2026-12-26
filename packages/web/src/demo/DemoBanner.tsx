import { QUICK_START_URL } from "./demo-links";

/** The slim line above every demo page: what this is, and where to get your own. */
export function DemoBanner() {
  return (
    <div
      role="note"
      aria-label="Demo"
      className="bg-ink px-4 py-1 text-center text-xs text-paper dark:bg-[#25124f]"
    >
      Demo: recorded runs, read-only. {/* One piece: on a phone the line wraps before the link, never inside it. */}
      <a href={QUICK_START_URL} className="whitespace-nowrap font-semibold text-go underline [--ring:var(--color-go)]">
        Run your own in 10 minutes →
      </a>
    </div>
  );
}
