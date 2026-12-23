import { describe, expect, test } from "vitest";

import { INDENT_PX, indentCapped, indentPx, MAX_INDENT_DEPTH } from "./indent";

describe("indentPx", () => {
  test("indents a level at a time up to the cap, then holds", () => {
    expect(indentPx(0)).toBe(4);
    expect(indentPx(1)).toBe(4 + INDENT_PX);
    expect(indentPx(MAX_INDENT_DEPTH)).toBe(4 + MAX_INDENT_DEPTH * INDENT_PX);
    expect(indentPx(MAX_INDENT_DEPTH + 1)).toBe(indentPx(MAX_INDENT_DEPTH));
    expect(indentPx(1999)).toBe(indentPx(MAX_INDENT_DEPTH));
  });

  test("a row is marked with its depth only past the cap", () => {
    expect(indentCapped(MAX_INDENT_DEPTH)).toBe(false);
    expect(indentCapped(MAX_INDENT_DEPTH + 1)).toBe(true);
  });
});
