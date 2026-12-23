/**
 * How far a tree row is indented: INDENT_PX a level, up to MAX_INDENT_DEPTH
 * levels (60 px). Past that, every row is indented the same, and a marker in
 * the indent (DepthMarker) gives its depth, so the name always keeps its room:
 * uncapped, a row 2,000 levels deep was padded 28,000 px and showed nothing,
 * and at 1024 px wide the trace page's Span column has room for about 60 px of
 * indent beside a 120 px name. aria-level keeps the true depth.
 */
export const INDENT_PX = 14;
export const MAX_INDENT_DEPTH = 4;

/** The row's left padding, in px, for a depth counted from 0. */
export function indentPx(depth: number): number {
  return 4 + Math.min(depth, MAX_INDENT_DEPTH) * INDENT_PX;
}

/** Whether the row is deeper than its indent shows: it then carries a DepthMarker. */
export function indentCapped(depth: number): boolean {
  return depth > MAX_INDENT_DEPTH;
}
