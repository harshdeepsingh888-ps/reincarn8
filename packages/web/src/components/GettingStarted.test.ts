import ts from "typescript";
import { expect, test } from "vitest";

import { SDK_SNIPPET } from "./GettingStarted";

/** The awaits outside any function: top-level await, which a .ts file in a CommonJS project cannot use. */
function topLevelAwaits(code: string): string[] {
  const source = ts.createSourceFile("snippet.ts", code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node, inFunction: boolean): void => {
    if (ts.isAwaitExpression(node) && !inFunction) {
      found.push(node.getText(source));
    }
    const entering = ts.isFunctionLike(node);
    node.forEachChild((child) => visit(child, inFunction || entering));
  };
  visit(source, false);
  return found;
}

test("the SDK snippet parses and runs in a CommonJS project: no top-level await", () => {
  const source = ts.createSourceFile("snippet.ts", SDK_SNIPPET, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const diagnostics = (source as unknown as { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics;
  expect(diagnostics).toEqual([]);
  expect(topLevelAwaits(SDK_SNIPPET)).toEqual([]);
  expect(SDK_SNIPPET).toContain("async function main()");
  expect(SDK_SNIPPET).toContain("await r8.shutdown();");
  // The check itself finds one.
  expect(topLevelAwaits("await f();\nasync function g() { await h(); }")).toEqual(["await f()"]);
});
