import type { SpanOutlineNode, TraceOutline } from "../api/types";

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
 * it (an orphan, or under a second root) cannot be replayed from. Some
 * traces cannot be replayed from any span: see notReplayable.
 *
 * fixtures/contract/replay-regions.json holds the cases that this and the
 * TypeScript SDK's replay are both checked against.
 *
 * A replay that needs a recorded result it cannot serve is refused by the
 * SDK before it runs anything. The outline says which spans those are; one
 * from an older server does not, and the plan then foresees no refusal.
 */

export const SERVED_KINDS: ReadonlySet<string> = new Set(["llm", "tool", "retrieval"]);

/** Whether a span of a replay was served from the recording: the call did not run. */
export function isServed(span: Pick<SpanOutlineNode, "replayMode">): boolean {
  return span.replayMode === "cached";
}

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

const quoted = ({ name, spanId }: SpanOutlineNode) => `"${name}" (${spanId})`;

/**
 * Why no replay of the trace can start, from any span or whole, or null.
 * The sequence says in which order the spans started, and a replay follows
 * it, so every span needs one of its own, those no replay reaches included
 * (orphans, a second root's tree):
 *
 * - A span with none came from another client (OTLP) or from an SDK from
 *   before replay. The server gives no cassette of such a trace (409).
 * - Two spans with the same one: the SDK refuses the cassette.
 */
export function notReplayable({ spans, orphans }: Pick<TraceOutline, "spans" | "orphans">): string | null {
  const unnumbered: SpanOutlineNode[] = [];
  const bySequence = new Map<number, SpanOutlineNode>();
  let repeated: { sequence: number; first: SpanOutlineNode; second: SpanOutlineNode } | null = null;
  // In tree order, so the span named is the first one the user sees.
  const stack = [...spans, ...orphans].reverse();
  for (let span = stack.pop(); span !== undefined; span = stack.pop()) {
    stack.push(...[...span.children].reverse());
    const { sequence } = span;
    if (sequence === null) {
      unnumbered.push(span);
      continue;
    }
    const first = bySequence.get(sequence);
    if (first === undefined) {
      bySequence.set(sequence, span);
    } else if (repeated === null || sequence < repeated.sequence) {
      repeated = { sequence, first, second: span };
    }
  }
  const [unknown] = unnumbered;
  if (unknown !== undefined && bySequence.size === 0) {
    return (
      "This trace can't be replayed: its spans don't record their place in the run, as with " +
      "OpenTelemetry (OTLP) traces. Record the run with the Reincarn8 SDK to replay it."
    );
  }
  if (unknown !== undefined) {
    const which =
      unnumbered.length === 1
        ? `its span ${quoted(unknown)} has no sequence number, so its place in the run is unknown`
        : `${unnumbered.length.toLocaleString("en-US")} of its spans have no sequence number, the first ${quoted(unknown)}, so their place in the run is unknown`;
    return (
      `This trace can't be replayed: ${which}, and the server refuses to give such a trace's cassette. ` +
      "Spans recorded by a Reincarn8 SDK with replay support have one."
    );
  }
  if (repeated !== null) {
    const { sequence, first, second } = repeated;
    return (
      `This trace can't be replayed: sequence ${sequence} appears twice, on its spans ${quoted(first)} and ${quoted(second)}, ` +
      "so which of them started first is unknown."
    );
  }
  return null;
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
 * and retrieval call is served, a root span that is itself one included.
 */
export function fullReplayRefusal(roots: readonly SpanOutlineNode[]): ReplayRefusal | null {
  const root = roots[0];
  return root === undefined ? null : refusalOf(servedSpans(root, () => false));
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
       * Their recorded cost; null when one that spent tokens has none (an
       * unpriced model), so a partial sum is never shown as the total. A
       * step that spends none, such as a tool, adds nothing to it.
       */
      costUsd: number | null;
      /** Some of that cost is the server's estimate, not a reported one. */
      costEstimated: boolean;
      /** Null when the replay would start, as far as the outline tells. */
      refusal: ReplayRefusal | null;
    }
  | { available: false; reason: string };

export function replayPlan(trace: Pick<TraceOutline, "spans" | "orphans">, spanId: string): ReplayPlan {
  const root = trace.spans[0];
  if (root === undefined) {
    return { available: false, reason: "This trace has no root span to replay." };
  }
  const refused = notReplayable(trace);
  if (refused !== null) {
    return { available: false, reason: refused };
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
  // Every span has a sequence: notReplayable.
  const startedBefore = (span: SpanOutlineNode) => (span.sequence ?? 0) < (point.sequence ?? 0);
  const ancestors = new Set(path.slice(0, -1));
  const served = servedSpans(root, (span) => ancestors.has(span) || !startedBefore(span));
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

/**
 * Whether a span without a cost leaves one out: a model call, or any span
 * that reports tokens, unless those are a total over the spans below it.
 */
function spendsTokens(span: SpanOutlineNode): boolean {
  return (
    span.tokensIncludeChildren !== true &&
    (span.kind === "llm" || span.inputTokens !== null || span.outputTokens !== null)
  );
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
      if (span.costUsd !== null) {
        plan.costUsd = plan.costUsd === null ? null : plan.costUsd + span.costUsd;
      } else if (spendsTokens(span)) {
        // One such span without a cost makes the total unknown.
        plan.costUsd = null;
      }
      plan.costEstimated ||= span.costSource === "estimated";
    }
    stack.push(...span.children);
  }
}

/**
 * A script that replays the trace, ids filled in: the first block of
 * docs/REPLAY.md, as replay.test.ts checks. runAgent stands for the user's
 * entry point. One option per line, so the dialog shows every line whole,
 * with no scrolling.
 *
 * r8 is imported from the agent, not made here: a replay reaches only the
 * spans of its own Reincarn8. With another one nothing is served, and the
 * whole agent runs live, its side effects included.
 */
export function replaySnippet(sourceTraceId: string, fromSpanId: string): string {
  return [
    "// Your agent's entry point, and the r8 it is traced with.",
    'import { r8, runAgent } from "./agent";',
    "",
    "const result = await r8.replay(",
    "  {",
    `    sourceTraceId: ${JSON.stringify(sourceTraceId)},`,
    `    fromSpanId: ${JSON.stringify(fromSpanId)},`,
    "  },",
    "  () => runAgent(), // called as the recorded run was",
    ");",
    "await r8.flush();",
    "",
    "console.log(result.traceId, result.divergences);",
  ].join("\n");
}

/**
 * The same script for the Python SDK, whose r8.replay takes the function
 * first, then the ids as keyword arguments. No flush: the SDK sends what is
 * queued when the process exits.
 */
export function pythonReplaySnippet(sourceTraceId: string, fromSpanId: string): string {
  return [
    "# Your agent's entry point, and the r8 it is traced with.",
    "from agent import r8, run_agent",
    "",
    "result = r8.replay(",
    "    run_agent,  # called as the recorded run was",
    `    source_trace_id=${JSON.stringify(sourceTraceId)},`,
    `    from_span_id=${JSON.stringify(fromSpanId)},`,
    ")",
    "print(result.trace_id, result.divergences)",
  ].join("\n");
}
