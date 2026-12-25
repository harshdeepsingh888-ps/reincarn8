// scripts/release-guard.mjs, which release.yml and release-python.yml run
// before publishing: it finds each pre-release note's marker for the release
// it is asked about, in every comment form, and nothing else.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { malformedMarkers, preReleaseNotes, trackedFiles } from "./release-guard.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const GUARD = join(root, "scripts", "release-guard.mjs");
/** "pre-release-note", built so that no line of this file is a marker itself. */
const NOTE = ["pre", "release", "note"].join("-");

const marked = [
  { path: "README.md", text: `# Title\n\n<!-- ${NOTE}: npm pypi -->\n> Not on npm or PyPI yet.\n` },
  { path: "packages/sdk/README.md", text: `<!-- ${NOTE}: npm -->\n> Use it from a clone.\n` },
  { path: "python/README.md", text: `Intro\r\n<!-- ${NOTE}: pypi -->\r\nNot on PyPI yet.\r\n` },
  { path: "ci.yml", text: `steps:\n  # ${NOTE}: pypi\n  - run: pip install git+https://example.invalid\n` },
  { path: "make-test.ts", text: `  // ${NOTE}: npm\n  export const CLONE = "<x>";\n` },
  { path: "Panel.tsx", text: `      {/* ${NOTE}: npm pypi */}\n      <p>Not on npm yet.</p>\n` },
];
/** The same tree with the notes and their markers removed. */
const released = [
  { path: "README.md", text: "# Title\n\n" },
  { path: "packages/sdk/README.md", text: "npm install @reincarn8/sdk\n" },
  { path: "python/README.md", text: "Intro\r\npip install reincarn8\r\n" },
  { path: "ci.yml", text: "steps:\n  - run: pip install -r requirements.txt\n" },
  { path: "make-test.ts", text: 'export const INSTALL = "npm install";\n' },
  { path: "Panel.tsx", text: "<p>Install it first:</p>\n" },
];

test("a tree with pre-release notes fails each release its markers name, in every comment form", () => {
  assert.deepEqual(
    preReleaseNotes(marked, "npm").map((note) => `${note.path}:${note.line}`),
    ["README.md:3", "packages/sdk/README.md:1", "make-test.ts:1", "Panel.tsx:1"],
  );
  assert.deepEqual(
    preReleaseNotes(marked, "pypi").map((note) => `${note.path}:${note.line}`),
    ["README.md:3", "python/README.md:2", "ci.yml:2", "Panel.tsx:1"],
  );
  assert.equal(preReleaseNotes(marked, "npm")[0].text, `<!-- ${NOTE}: npm pypi -->`);
});

test("the same tree with the notes removed passes both releases", () => {
  assert.deepEqual(preReleaseNotes(released, "npm"), []);
  assert.deepEqual(preReleaseNotes(released, "pypi"), []);
});

test("only a marker line counts: the name in prose, in backticks or after code is no marker", () => {
  const prose = [
    {
      path: "CHANGELOG.md",
      text: [
        `- Each note has a \`<!-- ${NOTE}: npm -->\` marker on the line before it.`,
        `The ${NOTE}: npm marker is checked by release.yml.`,
        `const marker = "// ${NOTE}: npm";`,
      ].join("\n"),
    },
  ];
  assert.deepEqual(preReleaseNotes(prose, "npm"), []);
  assert.deepEqual(preReleaseNotes(prose, "pypi"), []);
});

test("a malformed marker (a typo, no release, extra text) is reported, and named by no release", () => {
  const typos = [
    {
      path: "README.md",
      text: [
        `<!-- ${NOTE}: nmp -->`,
        `<!-- ${NOTE}: -->`,
        `# ${NOTE}`,
        `// ${NOTE}: npm, pypi`,
        `{/* ${NOTE}: npm pip */}`,
        `<!-- ${NOTE}s: npm -->`,
        `<!-- ${NOTE}: npm --> and more text after it`,
        `<!-- ${NOTE}: npm pypi -->`,
      ].join("\n"),
    },
  ];
  assert.deepEqual(
    malformedMarkers(typos).map((marker) => marker.line),
    [1, 2, 3, 4, 5, 6, 7],
  );
  assert.deepEqual(preReleaseNotes(typos, "npm").map((note) => note.line), [8]);
  assert.deepEqual(malformedMarkers(marked), []);
  assert.deepEqual(malformedMarkers(released), []);
});

test("a malformed marker fails the guard for either release, with an annotation naming it", () => {
  const dir = mkdtempSync(join(tmpdir(), "reincarn8-guard-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, "README.md"), `# Title\n\n<!-- ${NOTE}: nmp -->\nNot on npm yet.\n`);
    execFileSync("git", ["add", "README.md"], { cwd: dir });
    for (const release of ["npm", "pypi"]) {
      assert.throws(
        () => execFileSync(process.execPath, [GUARD, release, dir], { encoding: "utf8", stdio: "pipe" }),
        (error) => error.status === 1 && error.stdout.includes("::error file=README.md,line=3::A malformed"),
      );
    }
    writeFileSync(join(dir, "README.md"), "# Title\n");
    for (const release of ["npm", "pypi"]) {
      const out = execFileSync(process.execPath, [GUARD, release, dir], { encoding: "utf8", stdio: "pipe" });
      assert.equal(out.trim(), `No pre-release notes for ${release}.`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every marker in the repository is well-formed", () => {
  assert.deepEqual(malformedMarkers(trackedFiles(root)), []);
});

test("an unknown release is an error, not a pass", () => {
  assert.throws(() => preReleaseNotes(marked, "pip"), /unknown release "pip"/);
});

/** What may still say that it is not published: @reincarn8/mcp is not in a release yet. */
const NOT_PUBLISHED = { npm: ["packages/mcp/README.md"], pypi: [] };

test("only what is not published yet has a pre-release note, and the guard stops the release until it is gone", () => {
  const files = trackedFiles(root);
  for (const release of ["npm", "pypi"]) {
    const notes = preReleaseNotes(files, release);
    assert.deepEqual(notes.filter(({ path }) => !NOT_PUBLISHED[release].includes(path)), []);
    const guard = () => execFileSync(process.execPath, [GUARD, release, root], { encoding: "utf8", stdio: "pipe" });
    if (notes.length === 0) {
      assert.equal(guard().trim(), `No pre-release notes for ${release}.`);
    } else {
      assert.throws(guard, (error) => error.status === 1 && error.stdout.includes(`::error file=${notes[0].path},line=${notes[0].line}::`));
    }
  }
});
