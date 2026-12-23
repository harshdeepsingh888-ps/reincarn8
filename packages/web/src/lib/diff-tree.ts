import type { DiffRow, DiffState } from "../api/types";

/**
 * The diff's rows arrive flattened in tree order with a depth each. This
 * recovers the tree (parent, children, position among siblings) in one
 * pass, and lists the rows a user sees with some branches collapsed.
 */

export interface DiffTreeIndex {
  rows: readonly DiffRow[];
  /** Index of each row's parent row, -1 for a top-level row. */
  parent: Int32Array;
  hasChildren: Uint8Array;
  /** 1-based position among siblings, and their number. */
  position: Int32Array;
  siblings: Int32Array;
  indexByKey: Map<string, number>;
}

export function indexDiffRows(rows: readonly DiffRow[]): DiffTreeIndex {
  const parent = new Int32Array(rows.length).fill(-1);
  const hasChildren = new Uint8Array(rows.length);
  const position = new Int32Array(rows.length);
  const siblings = new Int32Array(rows.length);
  const indexByKey = new Map<string, number>();
  const childCount = new Map<number, number>();

  const open: number[] = [];
  rows.forEach((row, index) => {
    indexByKey.set(row.key, index);
    // A depth that skips levels (never sent by the server) hangs off the
    // nearest shallower row.
    while (open.length > 0 && (rows[open[open.length - 1] as number] as DiffRow).depth >= row.depth) {
      open.pop();
    }
    const up = open.length === 0 ? -1 : (open[open.length - 1] as number);
    parent[index] = up;
    if (up !== -1) {
      hasChildren[up] = 1;
    }
    const count = (childCount.get(up) ?? 0) + 1;
    childCount.set(up, count);
    position[index] = count;
    open.push(index);
  });
  rows.forEach((_, index) => {
    siblings[index] = childCount.get(parent[index] as number) ?? 1;
  });
  return { rows, parent, hasChildren, position, siblings, indexByKey };
}

export interface VisibleDiffRow {
  row: DiffRow;
  /** The row's index in the diff. */
  index: number;
  /** Depth in the tree: level - 1. */
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
  position: number;
  siblings: number;
  /** Key of the parent row, null at the top. */
  parentKey: string | null;
  /** Set on the summary row of a run of not_run rows: `row` is its first, keyed notRunKey. */
  notRun?: NotRunGroup;
}

/** A run of consecutive not_run rows, shown as one row until opened. */
export interface NotRunGroup {
  /** The key of the group's own row: see notRunKey. */
  key: string;
  /** The rows in it, the first and the last named in the summary. */
  count: number;
  first: DiffRow;
  last: DiffRow;
  /** Which of the recording's spans of its kind and name the first (last) is, 1-based, in row order. */
  firstNth: number;
  lastNth: number;
}

const NOT_RUN_PREFIX = "not-run:";

/** The key of the row that stands for the not_run rows starting at `firstKey`. */
export function notRunKey(firstKey: string): string {
  return NOT_RUN_PREFIX + firstKey;
}

export function isNotRunKey(key: string): boolean {
  return key.startsWith(NOT_RUN_PREFIX);
}

/** Each maximal run of consecutive not_run rows, in tree order, by the index of its first row. */
export function notRunGroups(rows: readonly DiffRow[]): Map<number, NotRunGroup> {
  const groups = new Map<number, NotRunGroup>();
  // The recording's spans of each kind and name so far, as the SDKs count calls.
  const seen = new Map<string, number>();
  let start = -1;
  rows.forEach((row, at) => {
    let nth = 0;
    if (row.base !== null) {
      const key = `${row.base.kind}\u0000${row.base.name}`;
      nth = (seen.get(key) ?? 0) + 1;
      seen.set(key, nth);
    }
    if (row.state !== "not_run") {
      start = -1;
      return;
    }
    if (start === -1) {
      start = at;
      groups.set(at, { key: notRunKey(row.key), count: 0, first: row, last: row, firstNth: nth, lastNth: nth });
    }
    const group = groups.get(start) as NotRunGroup;
    group.count += 1;
    group.last = row;
    group.lastNth = nth;
  });
  return groups;
}

/** The group row's key for the not_run row at `at`, or null when that row is not not_run. */
export function notRunGroupOf(rows: readonly DiffRow[], at: number): string | null {
  if (rows[at]?.state !== "not_run") {
    return null;
  }
  let start = at;
  while (start > 0 && rows[start - 1]?.state === "not_run") {
    start -= 1;
  }
  return notRunKey((rows[start] as DiffRow).key);
}

/**
 * The rows on screen: every row whose ancestors are all expanded. Each run
 * of not_run rows (a replay that stopped) is one summary row, `notRun`,
 * at the depth of its first visible row; its rows follow it only when its
 * key is in `openNotRun`.
 */
export function visibleDiffRows(
  index: DiffTreeIndex,
  collapsed: ReadonlySet<string>,
  openNotRun: ReadonlySet<string> = new Set(),
): VisibleDiffRow[] {
  const visible: VisibleDiffRow[] = [];
  const groups = notRunGroups(index.rows);
  let hiddenBelowDepth = Number.POSITIVE_INFINITY;
  let group: NotRunGroup | null = null;
  let groupShown = false;
  index.rows.forEach((row, at) => {
    const starts = groups.get(at);
    if (starts !== undefined) {
      group = starts;
      groupShown = false;
    } else if (row.state !== "not_run") {
      group = null;
    }
    if (row.depth > hiddenBelowDepth) {
      return;
    }
    hiddenBelowDepth = Number.POSITIVE_INFINITY;
    const current = group as NotRunGroup | null;
    if (current !== null) {
      const open = openNotRun.has(current.key);
      if (!groupShown) {
        groupShown = true;
        const up = index.parent[at] as number;
        visible.push({
          row: { ...current.first, key: current.key },
          index: at,
          depth: row.depth,
          hasChildren: true,
          expanded: open,
          position: index.position[at] as number,
          siblings: index.siblings[at] as number,
          parentKey: up === -1 ? null : (index.rows[up] as DiffRow).key,
          notRun: current,
        });
      }
      if (!open) {
        return;
      }
    }
    const hasChildren = index.hasChildren[at] === 1;
    const expanded = hasChildren && !collapsed.has(row.key);
    const up = index.parent[at] as number;
    visible.push({
      row,
      index: at,
      depth: row.depth,
      hasChildren,
      expanded,
      position: index.position[at] as number,
      siblings: index.siblings[at] as number,
      parentKey: up === -1 ? null : (index.rows[up] as DiffRow).key,
    });
    if (hasChildren && !expanded) {
      hiddenBelowDepth = row.depth;
    }
  });
  return visible;
}

/** Keys of the row's ancestors, nearest first. */
export function ancestorKeys(index: DiffTreeIndex, key: string): string[] {
  const keys: string[] = [];
  const at = index.indexByKey.get(key);
  if (at === undefined) {
    return keys;
  }
  for (let up = index.parent[at] as number; up !== -1; up = index.parent[up] as number) {
    keys.push((index.rows[up] as DiffRow).key);
  }
  return keys;
}

export const STATE_LABELS: Record<DiffState, string> = {
  same: "same",
  changed: "changed",
  added: "only in head",
  removed: "only in base",
  cached: "served from recording",
  skipped: "skipped",
  not_run: "not run",
};

/** The same, short, for a narrow screen's tree rows; the full label is the badge's title. */
export const STATE_SHORT_LABELS: Record<DiffState, string> = {
  same: "same",
  changed: "changed",
  added: "only head",
  removed: "only base",
  cached: "served",
  skipped: "skipped",
  not_run: "not run",
};

/** The span a row is named after: head's, or base's when only base has one. */
export function rowName(row: DiffRow): string {
  return (row.head ?? row.base)?.name ?? "(unknown span)";
}
