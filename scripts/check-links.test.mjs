// scripts/check-links.mjs: GitHub's heading slugs on real headings of this
// repository, and the broken links it must find (and the ones it must skip)
// in a throwaway repository.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { anchorsOf, check, checkedFile, slug } from "./check-links.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("slug: GitHub's anchors for tricky headings in this repository", () => {
  const cases = [
    // README.md: a colon dropped, spaces to -.
    ["Quickstart: the first 10 minutes", "quickstart-the-first-10-minutes"],
    // packages/sdk/README.md: backticks, dots, parentheses, brackets and commas dropped.
    ["`r8.trace(name, [options], fn)`", "r8tracename-options-fn"],
    ["`wrapOpenAI(client, options?)` and `wrapAnthropic(client, options?)`", "wrapopenaiclient-options-and-wrapanthropicclient-options"],
    // docs/INGESTION_API.md: slashes and braces dropped, so the words run together.
    ["GET /v1/traces/{traceId}/cassette", "get-v1tracestraceidcassette"],
    // packages/cli/README.md: @ and / dropped, - kept.
    ["@reincarn8/cli", "reincarn8cli"],
    // _ is kept, and spaces aren't collapsed: "A / B" is two dashes.
    ["record_mode and RECORD_MODES", "record_mode-and-record_modes"],
    ["Replay / diff", "replay--diff"],
    // A link in a heading keeps its text.
    ["See [the list](docs/INTEGRATIONS.md)", "see-the-list"],
  ];
  for (const [heading, expected] of cases) {
    assert.equal(slug(heading), expected, heading);
  }
  // The real headings are where these cases say.
  const sdk = anchorsOf(readFileSync(join(root, "packages", "sdk", "README.md"), "utf8"));
  assert.ok(sdk.has("r8tracename-options-fn"));
  assert.ok(sdk.has("try-it-offline"));
  assert.ok(anchorsOf(readFileSync(join(root, "README.md"), "utf8")).has("quickstart-the-first-10-minutes"));
  assert.ok(anchorsOf(readFileSync(join(root, "docs", "INGESTION_API.md"), "utf8")).has("get-v1tracestraceidcassette"));
});

test("anchors: a repeated heading gets -1, -2; setext headings, <a id> and <a name> count; code blocks don't", () => {
  const anchors = anchorsOf(
    ["# Setup", "## Setup", "### Setup", "Title", "=====", '<a id="custom"></a>', '<a name="legacy"></a>', "```", "# Not a heading", "```"].join("\n"),
  );
  assert.deepEqual([...anchors].sort(), ["custom", "legacy", "setup", "setup-1", "setup-2", "title"]);
});

test("checkedFile: the READMEs, docs/**/*.md and actions/**/*.md", () => {
  for (const file of ["README.md", "CONTRIBUTING.md", "SECURITY.md", "python/README.md", "packages/sdk/README.md", "examples/basic-agent/README.md", "docs/TESTING.md", "docs/launch/blog-draft.md", "actions/replay-tests/README.md"]) {
    assert.equal(checkedFile(file), true, file);
  }
  for (const file of ["CHANGELOG.md", "python/RELEASING.md", "packages/sdk/docs/x.md", "examples/basic-agent/docs/x.md"]) {
    assert.equal(checkedFile(file), false, file);
  }
});

test("check: finds missing files and anchors, and skips URLs, code blocks and inline code", () => {
  const dir = mkdtempSync(join(tmpdir(), "reincarn8-links-"));
  try {
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs", "GUIDE.md"), "# Guide\n\n## Quickstart: the first 10 minutes\n\n## Setup\n\n## Setup\n");
    writeFileSync(
      join(dir, "README.md"),
      [
        "[ok](docs/GUIDE.md) [ok](docs/GUIDE.md#quickstart-the-first-10-minutes) [ok](docs/GUIDE.md#setup-1) [ok](#top)",
        "[ok, a folder](docs) ![ok, an image](docs/GUIDE.md) [ok, a title](docs/GUIDE.md \"Guide\")",
        "[web](https://example.invalid/nope) [mail](mailto:a@example.invalid) `[code](missing.md)`",
        "```md",
        "[in a fence](missing.md)",
        "```",
        "# Top",
        "[no file](docs/MISSING.md)",
        "[no anchor](docs/GUIDE.md#setup-2) [no anchor here](#nope)",
        "[ref]: docs/ALSO-MISSING.md",
      ].join("\n"),
    );
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    const { files, checked, broken } = check(dir);
    assert.equal(files, 2);
    // Only relative links count: the https and mailto ones are skipped, not checked.
    assert.equal(checked, 11);
    assert.deepEqual(
      broken.map(({ file, line, problem }) => `${file}:${line}: ${problem}`),
      [
        "README.md:8: docs/MISSING.md: docs/MISSING.md does not exist",
        "README.md:9: docs/GUIDE.md#setup-2: no heading #setup-2 in GUIDE.md",
        "README.md:9: #nope: no heading #nope in README.md",
        "README.md:10: docs/ALSO-MISSING.md: docs/ALSO-MISSING.md does not exist",
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("this repository's links all resolve", () => {
  const { checked, broken } = check(root);
  assert.ok(checked > 250, String(checked));
  assert.deepEqual(broken, []);
});
