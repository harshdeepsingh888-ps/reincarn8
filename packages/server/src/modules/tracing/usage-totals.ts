import type { SpanId, StoredSpan, UsageTotalFlags } from "./types";

/**
 * Which spans' usage counts toward a total. A span's tokens count unless a
 * span below it in the trace reports tokens; likewise its cost, unless one
 * below reports a cost.
 *
 * Some sources put usage on an agent span as the sum of its model calls:
 * Microsoft Agent Framework's invoke_agent, the AI SDK's ai.generateText
 * over its ai.generateText.doGenerate. Adding both counts every call twice.
 * Counting the lowest usage on each path counts each call once, and still
 * counts an agent span's usage when nothing under it reports any (a source
 * that records usage only there). The raw numbers stay on every span; only
 * totals use this rule.
 *
 * Only the spans present are used: a span whose parent has not arrived
 * counts by the same rule among them, and the totals come right once the
 * rest of the trace arrives. UPSERT_TRACE_SUMMARIES_SQL in tracing.repo.ts
 * applies the same rule in SQL; usage-totals.test.ts holds the cases both
 * must agree on.
 */
export type UsageSpan = Pick<StoredSpan, "spanId" | "parentSpanId" | "inputTokens" | "outputTokens" | "costUsd">;

export type { UsageTotalFlags };

/** `spans`, each with its UsageTotalFlags. */
export function withUsageTotalFlags<S extends UsageSpan>(spans: readonly S[]): Array<S & UsageTotalFlags> {
  const flags = usageTotalFlags(spans);
  return spans.map((span) => ({ ...span, ...(flags.get(span.spanId) as UsageTotalFlags) }));
}

export function hasTokens(span: Pick<UsageSpan, "inputTokens" | "outputTokens">): boolean {
  return span.inputTokens !== null || span.outputTokens !== null;
}

/**
 * For each span id, whether its tokens, and its cost, include usage
 * reported below it.
 * O(n): each walk up the parent links stops at the first span already
 * marked, whose ancestors are marked too. Parent links that form a cycle
 * stop the same way.
 */
export function usageTotalFlags(spans: readonly UsageSpan[]): Map<SpanId, UsageTotalFlags> {
  const parentOf = new Map<SpanId, SpanId | null>(spans.map((span) => [span.spanId, span.parentSpanId]));
  const tokensBelow = new Set<SpanId>();
  const costBelow = new Set<SpanId>();
  const markAncestors = (span: UsageSpan, marked: Set<SpanId>) => {
    let id = span.parentSpanId;
    while (id !== null && parentOf.has(id) && !marked.has(id)) {
      marked.add(id);
      id = parentOf.get(id) ?? null;
    }
  };
  for (const span of spans) {
    if (hasTokens(span)) {
      markAncestors(span, tokensBelow);
    }
    if (span.costUsd !== null) {
      markAncestors(span, costBelow);
    }
  }
  return new Map(
    spans.map((span) => [
      span.spanId,
      {
        tokensIncludeChildren: hasTokens(span) && tokensBelow.has(span.spanId),
        costIncludesChildren: span.costUsd !== null && costBelow.has(span.spanId),
      },
    ]),
  );
}

export interface UsageTotals {
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
}

/**
 * The totals of `spans` by the rule above: what a trace summary stores.
 * Null where no counted span reports the field, like SQL's sum().
 */
export function usageTotals(spans: readonly UsageSpan[]): UsageTotals {
  const flags = usageTotalFlags(spans);
  const totals: UsageTotals = { inputTokens: null, outputTokens: null, costUsd: null };
  const add = (total: number | null, value: number | null) => (value === null ? total : (total ?? 0) + value);
  for (const span of spans) {
    const flag = flags.get(span.spanId) as UsageTotalFlags;
    if (!flag.tokensIncludeChildren) {
      totals.inputTokens = add(totals.inputTokens, span.inputTokens);
      totals.outputTokens = add(totals.outputTokens, span.outputTokens);
    }
    if (!flag.costIncludesChildren) {
      totals.costUsd = add(totals.costUsd, span.costUsd);
    }
  }
  return totals;
}
