import { QUICK_START_URL } from "./demo-links";

/** The slim line above every demo page: what this is, and where to get your own. */
export function DemoBanner() {
  return (
    <div
      role="note"
      aria-label="Demo"
      className="border-b border-indigo-200 bg-indigo-50 px-4 py-1 text-center text-xs text-indigo-900 dark:border-indigo-900 dark:bg-indigo-950/60 dark:text-indigo-100"
    >
      Demo: recorded runs, read-only. {/* One piece: on a phone the line wraps before the link, never inside it. */}
      <a href={QUICK_START_URL} className="whitespace-nowrap font-semibold underline">
        Run your own in 10 minutes →
      </a>
    </div>
  );
}
