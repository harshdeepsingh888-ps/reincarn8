import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

import { readReports, renderSummary } from "./summary.mjs";

const SCRIPT = fileURLToPath(new URL("./summary.mjs", import.meta.url));
const dir = mkdtempSync(path.join(tmpdir(), "replay-summary-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const passed = {
  name: "weather agent",
  cassette: "test/cassettes/weather.cassette.json",
  status: "passed",
  durationMs: 41.6,
  calls: { cached: 3, live: 1, blocked: 0 },
  divergences: [],
  failure: null,
};
const failed = {
  name: "quiz | deadlocks",
  cassette: "test/cassettes/quiz.cassette.json",
  status: "failed",
  durationMs: 12,
  calls: { cached: 1, live: 1, blocked: 0 },
  divergences: [{ kind: "input_mismatch", region: "before", name: "chat", message: "changed" }],
  failure: "1 difference:\n  input_mismatch: chat ```changed```",
};

test("renderSummary: a table row per report, and the failures in full", () => {
  const markdown = renderSummary([passed, failed]);
  assert.match(markdown, /1 of 2 passed\./);
  assert.match(markdown, /\| weather agent \| ✅ passed \| 3 cached, 1 live, 0 blocked \| 0 \| 42 ms \|/);
  assert.match(markdown, /\| quiz \\\| deadlocks \| ❌ failed \| 1 cached, 1 live, 0 blocked \| 1 \| 12 ms \|/);
  // The failure's own backticks cannot close the fence around it.
  assert.match(markdown, /<summary>quiz \\\| deadlocks<\/summary>\n\n````\n1 difference:\n  input_mismatch: chat ```changed```\n````/);
});

test("renderSummary: no reports says so", () => {
  assert.match(renderSummary([]), /No reports were written/);
});

test("readReports: sorted, and a broken file is listed, not thrown", () => {
  writeFileSync(path.join(dir, "b.json"), JSON.stringify(failed));
  writeFileSync(path.join(dir, "a.json"), JSON.stringify(passed));
  writeFileSync(path.join(dir, "c.json"), "{ nope");
  writeFileSync(path.join(dir, "notes.txt"), "ignored");
  const reports = readReports(dir);
  assert.deepEqual(
    reports.map((report) => [report.name, report.status]),
    [
      ["weather agent", "passed"],
      ["quiz | deadlocks", "failed"],
      ["c.json", "unreadable"],
    ],
  );
  assert.deepEqual(readReports(path.join(dir, "missing")), []);
});

test("readReports and renderSummary: a report of Python's cassette_test", () => {
  // reincarn8.testing writes the same fields, with its own beside them and no durationMs.
  const python = mkdtempSync(path.join(dir, "python-"));
  const report = {
    name: "test_weather",
    mode: "replayed",
    cassette: "tests/cassettes/test_weather.json",
    status: "failed",
    calls: { cached: 1, live: 0, blocked: 1 },
    divergences: [{ kind: "input_mismatch", region: "before", name: "lookup", message: "changed" }],
    failure: "input_mismatch (before): changed",
    replay: { traceId: "d9b646da07adcffc4a37b232de6d9a4b", divergences: [] },
  };
  writeFileSync(path.join(python, "test_weather.json"), JSON.stringify(report));
  const reports = readReports(python);
  assert.deepEqual(reports.map((read) => [read.name, read.status]), [["test_weather", "failed"]]);
  const markdown = renderSummary(reports);
  assert.match(markdown, /0 of 1 passed./);
  assert.match(markdown, /\| test_weather \| ❌ failed \| 1 cached, 0 live, 1 blocked \| 1 \|\s*\|$/m);
  assert.match(markdown, /<summary>test_weather<\/summary>\n\n```\ninput_mismatch \(before\): changed\n```/);
});

test("the script appends to GITHUB_STEP_SUMMARY", () => {
  const summary = path.join(dir, "summary.md");
  writeFileSync(summary, "before\n");
  execFileSync(process.execPath, [SCRIPT, dir], { env: { ...process.env, GITHUB_STEP_SUMMARY: summary } });
  const text = readFileSync(summary, "utf8");
  assert.ok(text.startsWith("before\n### Reincarn8 replay tests"));
  assert.match(text, /⚠️ unreadable/);
});

test("renderSummary: a capped report shows divergenceCount; one from before it counts its list", () => {
  const capped = {
    format: "reincarn8.cassette-report",
    version: 1,
    ...failed,
    name: "long run",
    divergences: Array.from({ length: 50 }, (_, index) => ({ kind: "missing_call", region: "before", name: `step${index}`, message: "missing" })),
    divergenceCount: 79,
  };
  const old = { ...failed, name: "old report" };
  const summary = renderSummary([capped, old]);
  assert.match(summary, /\| long run \| ❌ failed \| 1 cached, 1 live, 0 blocked \| 79 \| 12 ms \|/);
  assert.match(summary, /\| old report \| ❌ failed \| 1 cached, 1 live, 0 blocked \| 1 \| 12 ms \|/);
});

test("readReports: reads reports with and without format and version", () => {
  const both = mkdtempSync(path.join(dir, "both-"));
  writeFileSync(path.join(both, "a.json"), JSON.stringify({ format: "reincarn8.cassette-report", version: 1, ...passed, divergenceCount: 0 }));
  writeFileSync(path.join(both, "b.json"), JSON.stringify(passed));
  assert.deepEqual(
    readReports(both).map((report) => [report.status, report.format ?? null]),
    [
      ["passed", "reincarn8.cassette-report"],
      ["passed", null],
    ],
  );
});
