import type { SpanOutlineNode } from "../api/types";

/**
 * What r8.replay would do from a span, as far as the outline tells: the
 * SDK's rules, with every span's replay option at its default.
 *
 * - The replay goes live at the chosen span P. P and its ancestors run.
 * - Spans that started before P (a lower sequence) of kind llm, tool or
 *   retrieval are served from the recording; what ran inside a served span
 *   does not run at all, so its subtree counts as served too.
 * - Everything else runs live.
 *
 * The SDK replays the tree under the trace's first root, so a span outside
 * it (an orphan, or under a second root) cannot be replayed from, and nor
 * can a span with no sequence: it was recorded by an SDK from before
 * replay, or sent by another client, and its place in the run is unknown.
 * A trace with no sequence at all (an OTLP trace, or one sent to
 * /v1/spans by an older SDK or another client) gets a reason of its own.
 *
 * A replay that needs a recorded result it cannot serve is refused by the
 * SDK before it runs anything. The outline says which spans those are; one
 * from an older server does not, and the plan then foresees no refusal.
 */

export const SERVED_KINDS: ReadonlySet<string> = new Set(["llm", "tool", "retrieval"]);

/** Why the SDK would refuse the replay, with not_replayable. */
export interface ReplayRefusal {
  /**
   * The first of the served spans, in the order they started, whose
   * recorded result cannot be served. A replay from it runs it live.
   */
  span: SpanOutlineNode;
  /** Why not, as a clause: "its output was cut by …". */
  reason: string;
  /** How many of the served spans cannot be. */
  count: number;
}

/**
 * The spans a replay serves in the tree under `root`: calls that do not run,
 * nor does anything inside them, so what is under one is not listed.
 */
function servedSpans(root: SpanOutlineNode, runs: (span: SpanOutlineNode) => boolean): SpanOutlineNode[] {
  const served: SpanOutlineNode[] = [];
  const stack: SpanOutlineNode[] = [root];
  while (stack.length > 0) {
    const span = stack.pop() as SpanOutlineNode;
    if (SERVED_KINDS.has(span.kind) && !runs(span)) {
      served.push(span);
    } else {
      stack.push(...span.children);
    }
  }
  return served;
}

/** Whether the SDK refuses a replay that serves these spans. */
function refusalOf(served: readonly SpanOutlineNode[]): ReplayRefusal | null {
  const refused = served
    .flatMap((span) => (typeof span.unservable === "string" ? [{ span, reason: span.unservable }] : []))
    .sort((a, b) => (a.span.sequence ?? 0) - (b.span.sequence ?? 0));
  const first = refused[0];
  return first === undefined ? null : { ...first, count: refused.length };
}

/**
 * Why the SDK would refuse to replay the whole run, as a cassette test
 * does, or null when it would not. With no replay point, every llm, tool
 * and retrieval call is served. The SDKs differ on a root span that is
 * itself such a call: the TypeScript SDK serves it, and the Python SDK runs
 * it and serves the calls inside (`rootRuns`).
 */
export function fullReplayRefusal(
  roots: readonly SpanOutlineNode[],
  { rootRuns }: { rootRuns: boolean },
): ReplayRefusal | null {
  const root = roots[0];
  return root === undefined ? null : refusalOf(servedSpans(root, (span) => rootRuns && span === root));
}

export type ReplayPlan =
  | {
      available: true;
      /** Served spans with no served ancestor: the calls a replay does not make. */
      steps: number;
      /** Recorded usage of the served spans and everything under them. */
      inputTokens: number;
      outputTokens: number;
      /**
       * Their recorded cost; null unless every one of them recorded a cost
       * (a tool or an unpriced model records none), so a partial sum is
       * never shown as the total.
       */
      costUsd: number | null;
      /** Some of that cost is the server's estimate, not a reported one. */
      costEstimated: boolean;
      /** Null when the replay would start, as far as the outline tells. */
      refusal: ReplayRefusal | null;
    }
  | { available: false; reason: string };

export function replayPlan(
  roots: readonly SpanOutlineNode[],
  spanId: string,
): ReplayPlan {
  const root = roots[0];
  if (root === undefined) {
    return { available: false, reason: "This trace has no root span to replay." };
  }
  const path = pathTo(root, spanId);
  if (path === null) {
    return {
      available: false,
      reason:
        "This span is not under the trace's first root span, so a replay of the trace never reaches it.",
    };
  }
  const point = path[path.length - 1] as SpanOutlineNode;
  if (point.sequence === null) {
    return {
      available: false,
      reason: hasAnySequence(roots)
        ? "This span has no sequence number, so its place in the run is unknown. Spans recorded by a " +
          "Reincarn8 SDK with replay support have one."
        : "This trace can't be replayed: its spans don't record their place in the run, as with " +
          "OpenTelemetry (OTLP) traces. Record the run with the Reincarn8 SDK to replay it.",
    };
  }

  const from = point.sequence;
  const ancestors = new Set(path.slice(0, -1));
  const served = servedSpans(
    root,
    (span) => span === point || ancestors.has(span) || span.sequence === null || span.sequence >= from,
  );
  const plan = {
    available: true as const,
    steps: served.length,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0 as number | null,
    costEstimated: false,
    refusal: refusalOf(served),
  };
  for (const span of served) {
    addUsage(plan, span);
  }
  plan.costUsd = plan.costUsd === null ? null : Math.round(plan.costUsd * 1e8) / 1e8;
  return plan;
}

/** The spans from `root` down to the span with `spanId`, or null if it is not under `root`. */
function pathTo(root: SpanOutlineNode, spanId: string): SpanOutlineNode[] | null {
  const stack: Array<{ span: SpanOutlineNode; path: SpanOutlineNode[] }> = [{ span: root, path: [root] }];
  while (stack.length > 0) {
    const { span, path } = stack.pop() as { span: SpanOutlineNode; path: SpanOutlineNode[] };
    if (span.spanId === spanId) {
      return path;
    }
    for (const child of span.children) {
      stack.push({ span: child, path: [...path, child] });
    }
  }
  return null;
}

function addUsage(
  plan: { inputTokens: number; outputTokens: number; costUsd: number | null; costEstimated: boolean },
  top: SpanOutlineNode,
): void {
  const stack = [top];
  while (stack.length > 0) {
    const span = stack.pop() as SpanOutlineNode;
    // Usage that is a total over the spans below is left out, as the
    // server leaves it out of the trace's totals: those spans count instead.
    if (span.tokensIncludeChildren !== true) {
      plan.inputTokens += span.inputTokens ?? 0;
      plan.outputTokens += span.outputTokens ?? 0;
    }
    if (span.costIncludesChildren !== true) {
      // One span without a cost makes the total unknown.
      plan.costUsd = plan.costUsd === null || span.costUsd === null ? null : plan.costUsd + span.costUsd;
      plan.costEstimated ||= span.costSource === "estimated";
    }
    stack.push(...span.children);
  }
}

/**
 * The code to paste into the user's program, ids filled in. One option
 * per line, so the dialog shows every line whole, with no scrolling. It
 * parses as pasted; runAgent stands for the user's entry point, as in the
 * Python snippet and the cassette test (make-test.ts).
 */
export function replaySnippet(sourceTraceId: string, fromSpanId: string): string {
  return [
    "const result = await r8.replay(",
    "  {",
    `    sourceTraceId: ${JSON.stringify(sourceTraceId)},`,
    `    fromSpanId: ${JSON.stringify(fromSpanId)},`,
    "  },",
    "  // TODO: your agent's entry point, called as the recorded run was.",
    "  () => runAgent(),",
    ");",
    "console.log(result.traceId, result.divergences);",
  ].join("\n");
}

/** Whether any span of the tree has a sequence number. */
function hasAnySequence(nodes: readonly SpanOutlineNode[]): boolean {
  return nodes.some((node) => node.sequence !== null || hasAnySequence(node.children));
}

/**
 * The same replay for the Python SDK (python/README.md): r8.replay takes
 * the function first, then the ids as keyword arguments.
 */
export function pythonReplaySnippet(sourceTraceId: string, fromSpanId: string): string {
  return [
    "# TODO: your agent's entry point, called as the recorded run was.",
    "result = r8.replay(",
    "    run_agent,",
    `    source_trace_id=${JSON.stringify(sourceTraceId)},`,
    `    from_span_id=${JSON.stringify(fromSpanId)},`,
    ")",
    "print(result.trace_id, result.divergences)",
  ].join("\n");
}
