import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import ts from "typescript";

const root = path.join(__dirname, "..");

/** Names in src/index.ts's exports deliberately left out of README.md. */
const UNDOCUMENTED: ReadonlySet<string> = new Set();

/** Names in src/testing.ts's exports (@reincarn8/sdk/testing) deliberately left out of docs/TESTING.md. */
const UNDOCUMENTED_TESTING: ReadonlySet<string> = new Set();

/** Every name a module exports, values and types, read with the TypeScript parser. */
function exportedNames(module = "index.ts"): string[] {
  const file = path.join(root, "src", module);
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      // `export * from "./x"` would export names this test cannot list: fail rather than miss them.
      assert.ok(clause !== undefined && ts.isNamedExports(clause), `src/${module} has an \`export *\`; list its names instead`);
      names.push(...clause.elements.map((element) => element.name.text));
      continue;
    }
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    if (!modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) names.push(declaration.name.text);
      }
    } else if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name !== undefined
    ) {
      names.push(statement.name.text);
    }
  }
  return names;
}

test("src/index.ts's exports are read, values and types", () => {
  const names = exportedNames();
  for (const name of ["createReincarn8", "SDK_VERSION", "Reincarn8Options", "ReplayResult", "wrapOpenAI"]) {
    assert.ok(names.includes(name), name);
  }
});

/** The names that do not appear in text as words of their own. */
function missingFrom(text: string, names: readonly string[], allowed: ReadonlySet<string>): string[] {
  return names.filter((name) => {
    const escaped = name.replace(/[$]/g, "\\$");
    return !allowed.has(name) && !new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`).test(text);
  });
}

test("every name src/index.ts exports is in README.md", () => {
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  const missing = missingFrom(readme, exportedNames(), UNDOCUMENTED);
  assert.deepEqual(missing, [], "exported, but not in README.md (document it, or add it to UNDOCUMENTED)");
});

/**
 * docs/TESTING.md is the reference for both SDKs' testing APIs. The check is per name, not per section: a
 * name both SDKs export (OutcomeMatcher, RunOutcome) is satisfied by either language's mention, so each
 * language names it at its own spot.
 */
test("every name src/testing.ts exports is in docs/TESTING.md", () => {
  const names = exportedNames("testing.ts");
  assert.ok(names.includes("cassetteTest") && names.includes("RecordMode"), names.join(", "));
  const testing = readFileSync(path.join(root, "..", "..", "docs", "TESTING.md"), "utf8");
  const missing = missingFrom(testing, names, UNDOCUMENTED_TESTING);
  assert.deepEqual(missing, [], "exported, but not in docs/TESTING.md (document it, or add it to UNDOCUMENTED_TESTING)");
});
