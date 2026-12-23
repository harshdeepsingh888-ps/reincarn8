/** The calls a replay serves whole, and which of a trace's spans sit inside one. */

/** Kinds a replay serves from the recording: their insides are not replayed. */
export const SERVED_KINDS: ReadonlySet<string> = new Set(["llm", "tool", "retrieval"]);

export interface TreeItem {
  spanId: string;
  parentSpanId: string | null;
  kind: string;
}

/**
 * For each of `items`, its outermost llm, tool or retrieval ancestor among
 * them, or undefined: a replay serves that one whole. A parent that is not
 * among them ends the chain. Each chain is walked once and remembered, so
 * this is linear; walking every span's ancestors made deep runs quadratic.
 */
export function outermostServedAncestors<S extends TreeItem>(items: readonly S[]): Map<string, S | undefined> {
  const byId = new Map(items.map((item) => [item.spanId, item]));
  const outermost = new Map<string, S | undefined>();
  for (const item of items) {
    // Up to an item already known, or the top; then back down.
    const path: S[] = [];
    const onPath = new Set<string>();
    let current: S | undefined = item;
    while (current !== undefined && !outermost.has(current.spanId) && !onPath.has(current.spanId)) {
      path.push(current);
      onPath.add(current.spanId);
      current = current.parentSpanId === null ? undefined : byId.get(current.parentSpanId);
    }
    // What the item above the path holds for its children: its own outermost, else itself if served.
    let above: S | undefined;
    if (current !== undefined && outermost.has(current.spanId)) {
      above = outermost.get(current.spanId) ?? (SERVED_KINDS.has(current.kind) ? current : undefined);
    }
    for (let index = path.length - 1; index >= 0; index -= 1) {
      const node = path[index] as S;
      outermost.set(node.spanId, above);
      above ??= SERVED_KINDS.has(node.kind) ? node : undefined;
    }
  }
  return outermost;
}
