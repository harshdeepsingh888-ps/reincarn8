/** Whether tests passed: a failure stands out, as a run's does (StatusBadge). */
export function TestResultMark({ failed, children }: { failed: boolean; children: string }) {
  return failed ? (
    <span className="inline-flex items-center gap-1 whitespace-nowrap rounded bg-coral px-1.5 py-0.5 text-[13px] font-semibold text-ink">
      <span aria-hidden="true">✕</span>
      {children}
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 text-[13px] font-semibold text-emerald-700 dark:text-emerald-400">
      <span aria-hidden="true">✓</span>
      {children}
    </span>
  );
}
