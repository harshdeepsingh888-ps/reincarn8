/** The parts of a cassette (GET /v1/traces/:traceId/cassette) the CLI reads. */
export interface CassetteSpan {
  spanId: string;
  parentSpanId: string | null;
  name: string;
  kind: string;
  status: string;
  model?: string | null;
  usage?: { inputTokens?: number | null; outputTokens?: number | null; costUsd?: number | null };
}

export interface Cassette {
  format: "reincarn8.cassette";
  version: number;
  trace: {
    traceId: string;
    name: string | null;
    status: string | null;
    durationMs: number | null;
    spanCount: number;
  };
  spans: CassetteSpan[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The cassette, or a sentence saying what is wrong with it. */
export function readCassette(value: unknown): Cassette | string {
  if (!isObject(value) || value.format !== "reincarn8.cassette") {
    return 'not a Reincarn8 cassette (its "format" is not "reincarn8.cassette")';
  }
  if (value.version !== 1) {
    return `cassette version ${JSON.stringify(value.version)} is not supported; this CLI reads version 1`;
  }
  if (!isObject(value.trace) || typeof value.trace.traceId !== "string") {
    return 'the cassette has no "trace" with a traceId';
  }
  if (!Array.isArray(value.spans)) {
    return 'the cassette has no "spans" list';
  }
  for (const [index, span] of value.spans.entries()) {
    if (!isObject(span) || typeof span.spanId !== "string" || typeof span.name !== "string" || typeof span.kind !== "string") {
      return `span ${index} has no spanId, name or kind`;
    }
  }
  return treeProblem(value.spans as CassetteSpan[]) ?? (value as unknown as Cassette);
}

/** Ids a "never reaches a root" sentence lists before "and N more". */
const MAX_LISTED_IDS = 3;

/**
 * A sentence when the spans cannot be drawn as a tree: an id two spans
 * share (named by the 1-based positions of its first two spans), or spans
 * whose parent chain never reaches a root, because the parents form a
 * cycle. The same sentences as the Python CLI's.
 */
function treeProblem(spans: readonly CassetteSpan[]): string | null {
  const first = new Map<string, number>();
  for (const [index, span] of spans.entries()) {
    const seen = first.get(span.spanId);
    if (seen !== undefined) {
      return `span id ${JSON.stringify(span.spanId)} appears twice (spans ${seen} and ${index + 1})`;
    }
    first.set(span.spanId, index + 1);
  }
  const children = new Map<string | null, string[]>();
  for (const span of spans) {
    const parent = typeof span.parentSpanId === "string" && first.has(span.parentSpanId) ? span.parentSpanId : null;
    const siblings = children.get(parent);
    if (siblings === undefined) children.set(parent, [span.spanId]);
    else siblings.push(span.spanId);
  }
  const reached = new Set<string>();
  const stack = [...(children.get(null) ?? [])];
  while (stack.length > 0) {
    const spanId = stack.pop() as string;
    reached.add(spanId);
    stack.push(...(children.get(spanId) ?? []));
  }
  const stranded = spans.map((span) => span.spanId).filter((spanId) => !reached.has(spanId));
  if (stranded.length === 0) {
    return null;
  }
  const listed = stranded.slice(0, MAX_LISTED_IDS).map((spanId) => JSON.stringify(spanId)).join(", ");
  const more = stranded.length > MAX_LISTED_IDS ? ` and ${stranded.length - MAX_LISTED_IDS} more` : "";
  return stranded.length === 1
    ? `1 span never reaches a root (its parent chain is a cycle): ${listed}`
    : `${stranded.length} spans never reach a root (their parents form a cycle): ${listed}${more}`;
}

/** "Weather agent!" -> "weather-agent": a file name part. */
export function slug(text: string | null): string {
  const result = (text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return result === "" ? "trace" : result;
}

function tokens(span: CassetteSpan): string {
  const input = span.usage?.inputTokens;
  const output = span.usage?.outputTokens;
  if (typeof input !== "number" && typeof output !== "number") {
    return "";
  }
  return `  ${typeof input === "number" ? input : "?"} in / ${typeof output === "number" ? output : "?"} out tokens`;
}

/**
 * The cassette as a tree, one span a line: kind, name, status, tokens, then
 * the span id in brackets, whole, to paste as fromSpanId. ASCII only, so it
 * reads the same in every console.
 */
export function renderTree(cassette: Cassette): string[] {
  const { trace, spans } = cassette;
  const ids = new Set(spans.map((span) => span.spanId));
  const children = new Map<string | null, CassetteSpan[]>();
  for (const span of spans) {
    // A span whose parent is not in the cassette shows at the top.
    const parent = span.parentSpanId !== null && ids.has(span.parentSpanId) ? span.parentSpanId : null;
    // Appended, not copied: a copy per span made a flat trace quadratic.
    const siblings = children.get(parent);
    if (siblings === undefined) children.set(parent, [span]);
    else siblings.push(span);
  }

  const duration = trace.durationMs === null ? "" : `  ${trace.durationMs} ms`;
  const lines = [
    `Trace ${trace.traceId}  ${trace.name ?? "(no root)"}  ${trace.status ?? "?"}  ${trace.spanCount} span${trace.spanCount === 1 ? "" : "s"}${duration}`,
  ];
  // Depth first, in order, with a stack: a deep recording would overflow
  // the call stack. Each span id's children are drawn once, so spans that
  // share an id cannot draw each other forever (readCassette rejects them;
  // this keeps renderTree safe on its own). The drawing stops at
  // MAX_DRAWN_DEPTH levels: a deeper span keeps that much of its prefix and
  // says its depth instead. The same drawing as the Python CLI's.
  const roots = children.get(null) ?? [];
  const expanded = new Set<string>();
  const stack: Array<{ span: CassetteSpan; prefix: string; last: boolean; depth: number }> = roots
    .map((span, index) => ({ span, prefix: "", last: index === roots.length - 1, depth: 0 }))
    .reverse();
  while (stack.length > 0) {
    const { span, prefix, last, depth } = stack.pop() as (typeof stack)[number];
    const model = typeof span.model === "string" && span.model !== "" ? ` (${span.model})` : "";
    const shownDepth = depth > MAX_DRAWN_DEPTH ? `[depth ${depth}] ` : "";
    lines.push(`${prefix}${last ? "`- " : "|- "}${shownDepth}${span.kind}  ${span.name}${model}  ${span.status}${tokens(span)}  [${span.spanId}]`);
    const kids = expanded.has(span.spanId) ? [] : (children.get(span.spanId) ?? []);
    expanded.add(span.spanId);
    const below = `${prefix}${last ? "   " : "|  "}`.slice(0, 3 * MAX_DRAWN_DEPTH);
    for (let index = kids.length - 1; index >= 0; index -= 1) {
      stack.push({ span: kids[index] as CassetteSpan, prefix: below, last: index === kids.length - 1, depth: depth + 1 });
    }
  }
  return lines;
}

/** The levels inspect draws; a deeper span is drawn at this indentation, with "[depth N] " (roots are depth 0). */
export const MAX_DRAWN_DEPTH = 32;
