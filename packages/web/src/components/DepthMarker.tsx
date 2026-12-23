import { indentCapped, MAX_INDENT_DEPTH } from "../lib/indent";

/**
 * "depth 1,999" on a row nested deeper than its indent shows (see
 * lib/indent.ts). Hidden from screen readers: the row's aria-level already
 * says how deep it is.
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
      title={`Nested ${text} levels down: indented as ${MAX_INDENT_DEPTH}`}
      className="shrink-0 rounded bg-gray-100 px-1 text-[10px] leading-4 text-gray-500 tabular-nums dark:bg-gray-800 dark:text-gray-400"
    >
      depth {text}
    </span>
  );
}
