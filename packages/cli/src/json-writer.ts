/**
 * JSON.stringify(value, null, 2), written in pieces instead of built whole,
 * as the Python CLI's write_js_json does: depth first with a stack, so a
 * deep value cannot overflow the call stack, and handed to `write` about
 * every `pieceSize` characters. A large cassette's text was built whole and
 * held next to the parsed value: several times its size.
 *
 * The text is JSON.stringify's, byte for byte, for any value it accepts:
 * toJSON(key) is called; undefined, functions and symbols are left out of
 * objects and become null in arrays; non-finite numbers are null; boxed
 * primitives are their values. pull writes parsed JSON, where none of that
 * arises, but the writer does not rely on it. A bigint throws, as there.
 * A top-level value JSON.stringify returns undefined for writes nothing.
 */
export function writeJson(value: unknown, write: (piece: string) => void, pieceSize = 1 << 20): void {
  for (const piece of jsonPieces(value, pieceSize)) {
    write(piece);
  }
}

/**
 * writeJson's pieces, one at a time: the caller can wait between them (pull
 * does, so that Ctrl-C is handled part-way through a large write).
 */
export function* jsonPieces(value: unknown, pieceSize = 1 << 20): Generator<string, void, undefined> {
  const pieces: string[] = [];
  let size = 0;
  const put = (text: string): void => {
    pieces.push(text);
    size += text.length;
  };

  interface Frame {
    /** The container's items: [key, value] for an object, values for an array. */
    keys: string[] | null;
    container: Record<string, unknown> | unknown[];
    next: number;
    depth: number;
    written: boolean;
  }
  const stack: Frame[] = [];

  /** The value as JSON.stringify sees it: after toJSON, unboxed; undefined when it is left out. */
  const resolve = (holderKey: string, item: unknown): unknown => {
    const type = typeof item;
    // Parsed JSON is all of these: nothing to look up.
    if (type === "string" || type === "number" || type === "boolean" || item === null) {
      return item;
    }
    let current: unknown = item;
    if (typeof current === "object" && current !== null && typeof (current as { toJSON?: unknown }).toJSON === "function") {
      current = (current as { toJSON(key: string): unknown }).toJSON(holderKey);
    }
    if (current instanceof Number || current instanceof String || current instanceof Boolean) {
      current = current.valueOf();
    }
    if (current === undefined || typeof current === "function" || typeof current === "symbol") {
      return undefined;
    }
    return current;
  };

  /** "\n" and the indentation of each depth, made once. */
  const breaks: string[] = [];
  const lineAt = (depth: number): string => {
    let line = breaks[depth];
    if (line === undefined) {
      line = `\n${"  ".repeat(depth)}`;
      breaks[depth] = line;
    }
    return line;
  };

  /** Writes a resolved value, or opens its container. */
  const start = (item: unknown, depth: number): void => {
    if (typeof item === "object" && item !== null) {
      if (Array.isArray(item)) {
        if (item.length === 0) {
          put("[]");
          return;
        }
        put("[");
        stack.push({ keys: null, container: item, next: 0, depth, written: false });
        return;
      }
      const keys = Object.keys(item);
      // Opened lazily: an object whose every value is left out is "{}".
      stack.push({ keys, container: item as Record<string, unknown>, next: 0, depth, written: false });
      return;
    }
    // A string, number, boolean or null: JSON.stringify's own text (null for NaN and ±Infinity; a bigint throws).
    put(JSON.stringify(item) as string);
  };

  const top = resolve("", value);
  if (top === undefined) {
    return;
  }
  start(top, 0);
  while (stack.length > 0) {
    if (size >= pieceSize) {
      yield pieces.join("");
      pieces.length = 0;
      size = 0;
    }
    const frame = stack[stack.length - 1] as Frame;
    const { keys, container, depth } = frame;
    if (keys === null) {
      const items = container as unknown[];
      if (frame.next >= items.length) {
        stack.pop();
        put(`${lineAt(depth)}]`);
        continue;
      }
      const index = frame.next;
      frame.next += 1;
      put(frame.written ? `,${lineAt(depth + 1)}` : lineAt(depth + 1));
      frame.written = true;
      const item = resolve(String(index), items[index]);
      start(item === undefined ? null : item, depth + 1);
      continue;
    }
    let key: string | undefined;
    let item: unknown;
    while (frame.next < keys.length) {
      const candidate = keys[frame.next] as string;
      frame.next += 1;
      item = resolve(candidate, (container as Record<string, unknown>)[candidate]);
      if (item !== undefined) {
        key = candidate;
        break;
      }
    }
    if (key === undefined) {
      stack.pop();
      put(frame.written ? `${lineAt(depth)}}` : "{}");
      continue;
    }
    put(`${frame.written ? "," : "{"}${lineAt(depth + 1)}${JSON.stringify(key)}: `);
    frame.written = true;
    start(item, depth + 1);
  }
  if (pieces.length > 0) {
    yield pieces.join("");
  }
}
