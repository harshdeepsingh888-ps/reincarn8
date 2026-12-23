import { describe, expect, test } from "vitest";

import type { DiffRow } from "../api/types";
import { ancestorKeys, indexDiffRows, notRunGroupOf, notRunKey, visibleDiffRows } from "./diff-tree";

function row(key: string, depth: number): DiffRow {
  return {
    key,
    depth,
    base: null,
    head: null,
    state: "same",
    changes: [],
    deltas: { durationMs: null, inputTokens: null, outputTokens: null, costUsd: null },
  };
}

// a
//   b
//     c
//   d
// e
const ROWS = [row("a", 0), row("b", 1), row("c", 2), row("d", 1), row("e", 0)];

describe("the diff tree", () => {
  test("recovers parents, children and sibling positions from depths", () => {
    const index = indexDiffRows(ROWS);

    expect([...index.parent]).toEqual([-1, 0, 1, 0, -1]);
    expect([...index.hasChildren]).toEqual([1, 1, 0, 0, 0]);
    expect([...index.position]).toEqual([1, 1, 1, 2, 2]);
    expect([...index.siblings]).toEqual([2, 2, 1, 2, 2]);
  });

  test("hides the rows under a collapsed row", () => {
    const index = indexDiffRows(ROWS);

    expect(visibleDiffRows(index, new Set()).map((visible) => visible.row.key)).toEqual(["a", "b", "c", "d", "e"]);
    expect(visibleDiffRows(index, new Set(["b"])).map((visible) => visible.row.key)).toEqual(["a", "b", "d", "e"]);
    expect(visibleDiffRows(index, new Set(["a"])).map((visible) => visible.row.key)).toEqual(["a", "e"]);
    const [a, b] = visibleDiffRows(index, new Set(["b"]));
    expect(a).toMatchObject({ hasChildren: true, expanded: true, parentKey: null });
    expect(b).toMatchObject({ hasChildren: true, expanded: false, parentKey: "a" });
  });

  test("lists a row's ancestors, nearest first", () => {
    const index = indexDiffRows(ROWS);

    expect(ancestorKeys(index, "c")).toEqual(["b", "a"]);
    expect(ancestorKeys(index, "e")).toEqual([]);
    expect(ancestorKeys(index, "nope")).toEqual([]);
  });

  test("a 10,000-deep chain indexes without recursion", () => {
    const chain = Array.from({ length: 10_000 }, (_, depth) => row(`r${depth}`, depth));
    const index = indexDiffRows(chain);

    expect(ancestorKeys(index, "r9999")).toHaveLength(9999);
    expect(visibleDiffRows(index, new Set(["r5000"]))).toHaveLength(5001);
  });
  test("each run of not_run rows is one row, at its first row's depth, until opened; a nested tail included", () => {
    // a
    //   b
    //   x (not run)
    //     y (not run)
    //   z (not run)
    // e
    const notRun = (key: string, depth: number): DiffRow => ({ ...row(key, depth), state: "not_run" });
    const rows = [row("a", 0), row("b", 1), notRun("x", 1), notRun("y", 2), notRun("z", 1), row("e", 0)];
    const index = indexDiffRows(rows);
    const keys = (open: Set<string>, collapsed = new Set<string>()) =>
      visibleDiffRows(index, collapsed, open).map((visible) => visible.row.key);

    const closed = visibleDiffRows(index, new Set());
    expect(closed.map((visible) => visible.row.key)).toEqual(["a", "b", notRunKey("x"), "e"]);
    const summary = closed[2];
    expect(summary?.depth).toBe(1);
    expect(summary?.expanded).toBe(false);
    expect(summary?.notRun?.count).toBe(3);
    expect([summary?.notRun?.first.key, summary?.notRun?.last.key]).toEqual(["x", "z"]);

    expect(keys(new Set([notRunKey("x")]))).toEqual(["a", "b", notRunKey("x"), "x", "y", "z", "e"]);
    // Under a collapsed parent, the group is hidden with it.
    expect(keys(new Set(), new Set(["a"]))).toEqual(["a", "e"]);
    expect([notRunGroupOf(rows, 3), notRunGroupOf(rows, 1)]).toEqual([notRunKey("x"), null]);
  });

  test("two runs apart are two rows", () => {
    const notRun = (key: string, depth: number): DiffRow => ({ ...row(key, depth), state: "not_run" });
    const index = indexDiffRows([row("a", 0), notRun("p", 1), row("b", 1), notRun("q", 1)]);
    expect(visibleDiffRows(index, new Set()).map((visible) => visible.row.key)).toEqual([
      "a",
      notRunKey("p"),
      "b",
      notRunKey("q"),
    ]);
  });
});
