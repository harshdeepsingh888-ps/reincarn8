import { indentCapped, indentPx, MAX_INDENT_DEPTH } from "../lib/indent";

/**
 * "↳1,999" on a row nested deeper than its indent shows (see lib/indent.ts).
 * It sits in the row's indent, which is empty at that depth, so it takes no
 * room from the name; the row's cell must be `relative`. Hidden from screen
 * readers: the row's aria-level already says how deep it is.
 */
export function DepthMarker({ depth }: { depth: number }) {
  if (!indentCapped(depth)) {
    return null;
  }
  const text = depth.toLocaleString("en-US");
  return (
    <span
      aria-hidden="true"
      data-depth-marker=""
      title={`Nested ${text} levels down (indented as ${MAX_INDENT_DEPTH})`}
      style={{ maxWidth: indentPx(depth) - 6 }}
      className="pointer-events-none absolute left-1 top-1/2 -translate-y-1/2 overflow-hidden whitespace-nowrap text-[10px] leading-4 tabular-nums text-gray-500 dark:text-gray-400"
    >
      ↳{text}
    </span>
  );
}
