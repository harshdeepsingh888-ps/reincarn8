/**
 * "Σ" in front of usage that is a total: a span whose tokens (or cost)
 * include what the spans below it report, as an agent span of some sources
 * does. The span keeps its own numbers; the trace's totals count the spans
 * below it instead, so each model call is counted once.
 */
export function TotalMark({ what }: { what: "tokens" | "cost" }) {
  const title =
    what === "tokens"
      ? "A total: these tokens include the usage of the spans below this one. The trace's totals count those spans instead."
      : "A total: this cost includes the cost of the spans below this one. The trace's totals count those spans instead.";
  return (
    <span title={title} aria-label={`Total over the spans below (${what})`} className="mr-1 cursor-help text-gray-500 dark:text-gray-400" data-usage-total={what}>
      Σ
    </span>
  );
}
