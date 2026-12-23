import type { Signal, SignalKind } from "../api/types";

const LABELS: Record<SignalKind, string> = {
  repeated_tool_call: "Repeated tool call",
  repeated_llm_call: "Repeated LLM call",
  provider_error: "Provider error",
  turn_limit: "Turn limit hit",
  malformed_tool_arguments: "Malformed tool arguments",
};

/** A kind this viewer does not know yet, from a newer server, reads as its name. */
function label(kind: string): string {
  return (LABELS as Record<string, string>)[kind] ?? kind.replace(/_/g, " ");
}

/**
 * The trace's failure signals, as a row of chips above the span tree: one
 * per signal, its message as the description, selecting its first span on
 * click. When the strip holds more than one signal of a kind, each of those
 * chips also names its first span (from `spanName`), so they can be told
 * apart. Nothing when there are none, or from a server without signals.
 */
export function SignalsStrip({
  signals,
  onSelect,
  spanName,
}: {
  signals: readonly Signal[] | undefined;
  onSelect: (spanId: string) => void;
  /** A span's name by its id; undefined when not known. */
  spanName?: (spanId: string) => string | undefined;
}) {
  if (signals === undefined || signals.length === 0) {
    return null;
  }
  const perKind = new Map<string, number>();
  for (const signal of signals) perKind.set(signal.kind, (perKind.get(signal.kind) ?? 0) + 1);
  return (
    <section aria-label="Signals" className="mb-2 flex flex-wrap items-center gap-1.5 text-xs">
      <h2 className="mr-1 font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">Signals</h2>
      {signals.map((signal, index) => {
        const first = signal.spanIds[0];
        const count = signal.spanIds.length;
        const name =
          first !== undefined && (perKind.get(signal.kind) ?? 0) > 1 ? spanName?.(first) : undefined;
        return (
          <button
            key={`${signal.kind}-${index}`}
            type="button"
            title={signal.message}
            disabled={first === undefined}
            onClick={() => first !== undefined && onSelect(first)}
            className="max-w-full truncate rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-amber-900 hover:bg-amber-100 disabled:opacity-60 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200 dark:hover:bg-amber-900/40"
          >
            {label(signal.kind)}
            {count > 1 && <span className="ml-1 text-amber-700 dark:text-amber-400">×{count}</span>}
            {name !== undefined && name !== "" && <span className="text-amber-700 dark:text-amber-400"> · {name}</span>}
          </button>
        );
      })}
    </section>
  );
}
