import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

import { importRuns } from "../src/import-runs";

const KEY = "at_test_key";

type Answer = { status: number; body: unknown; headers?: Record<string, string> };
type Batch = { spans: Array<{ traceId: string; spanId: string }> };

let server: Server;
let baseUrl: string;
let scratch: string;
/** What the server is sent, and what it answers before it records again. */
let sent: Batch[] = [];
let answers: Answer[] = [];
let asked: string[] = [];
const stored = new Set<string>();
/** The scores the server has of each run, by name; undefined for a server from before there were any. */
let scores: Map<string, Map<string, unknown>> | undefined;

before(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "reincarn8-import-"));
  server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk: Buffer) => (text += chunk.toString()));
    request.on("end", () => {
      const send = ({ status, body, headers }: Answer) => {
        response.writeHead(status, { "content-type": "application/json", ...headers });
        response.end(JSON.stringify(body));
      };
      if (request.headers.authorization !== `Bearer ${KEY}`) {
        send({ status: 401, body: { error: { code: "UNAUTHORIZED", message: "Invalid API key" } } });
        return;
      }
      const run = /^\/v1\/traces\/(.+)\/scores$/.exec(request.url ?? "")?.[1];
      if (run !== undefined) {
        asked.push(`${request.method} ${run}`);
        send(scoresOf(run, text));
        return;
      }
      const batch = JSON.parse(text) as Batch;
      sent.push(batch);
      const answer = answers.shift();
      if (answer !== undefined) {
        send(answer);
        return;
      }
      const fresh = batch.spans.filter(({ spanId }) => !stored.has(spanId));
      fresh.forEach(({ spanId }) => stored.add(spanId));
      send({ status: 200, body: { accepted: fresh.length, duplicates: batch.spans.length - fresh.length } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

function scoresOf(run: string, text: string): Answer {
  const missing = (message: string) => ({ status: 404, body: { error: { code: "NOT_FOUND", message } } });
  const has = scores?.get(run);
  if (scores === undefined) {
    return missing(`No route for GET /v1/traces/${run}/scores`);
  }
  if (has === undefined) {
    return missing(`Trace not found: ${run}`);
  }
  if (text !== "") {
    const score = JSON.parse(text) as { name: string };
    if (score.name === "refused") {
      return { status: 400, body: { error: { code: "VALIDATION_ERROR", message: "good is required: true or false" } } };
    }
    has.set(score.name, score);
  }
  return { status: 200, body: { scores: [...has.values()] } };
}

beforeEach(() => {
  asked = [];
  scores = new Map([["t1", new Map()], ["t2", new Map()]]);
  sent = [];
  answers = [];
  stored.clear();
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(scratch, { recursive: true, force: true });
});

/** With so much in each span that no two lines go in one request, unless `input` is less. */
const line = (project: string, traceId: string, spanIds: string[], input = `é\u2028${"x".repeat(600_000)}`) =>
  `${JSON.stringify({ project, spans: spanIds.map((spanId) => ({ traceId, spanId, input })) })}\n`;

let files = 0;
function fileOf(text: string): string {
  const file = path.join(scratch, `runs-${(files += 1)}.jsonl`);
  writeFileSync(file, text);
  return file;
}

const run = (file: string, options: { project?: string; apiKey?: string; baseUrl?: string } = {}) =>
  importRuns({ file, project: undefined, baseUrl, apiKey: KEY, retryMs: 1, ...options });

const RUNS = line("bot", "t1", ["a", "b"]) + line("bot", "t1", ["c"]) + line("quiz", "t2", ["d"]);

test("every line is recorded as it is, and a second time adds nothing", async () => {
  const file = fileOf(RUNS);
  assert.equal(await run(file), "Recorded 4 steps in 2 runs.");
  assert.deepEqual(sent, RUNS.trimEnd().split("\n").map((text) => ({ spans: (JSON.parse(text) as Batch).spans })));
  assert.equal(await run(file), "Nothing new: the project has these 2 runs already.");
  stored.delete("d");
  assert.equal(await run(file), "Recorded 1 step in 2 runs. It had 3 steps of them already.");
  stored.clear();
  assert.equal(await run(fileOf(RUNS.trimEnd().replaceAll("\n", "\r\n"))), "Recorded 4 steps in 2 runs.", "as an editor may leave it");
  assert.match(await run(fileOf("")), /runs-\d+\.jsonl has no runs\.$/);
});

test("short lines go together, up to what the server takes at once", async () => {
  const lines = Array.from({ length: 7 }, (_, run) => line("bot", `t${run}`, Array.from({ length: 300 }, (_, index) => `${run}-${index}`), "?"));
  assert.equal(await run(fileOf(lines.join(""))), "Recorded 2,100 steps in 7 runs.");
  assert.deepEqual(sent.map(({ spans }) => spans.length), [900, 900, 300]);

  answers = [{ status: 400, body: { error: { code: "VALIDATION_ERROR", message: "Batch rejected" } } }];
  await assert.rejects(run(fileOf(lines.join(""))), /lines 1 to 3: the server answered 400: Batch rejected$/);
});

test("--project takes the runs of one, and says which there are when it isn't one", async () => {
  const file = fileOf(RUNS);
  assert.equal(await run(file, { project: "quiz" }), "Recorded 1 step in 1 run.");
  await assert.rejects(run(file, { project: "Quiz" }), /has no project "Quiz"\. It has "bot", "quiz"\.$/);
  assert.equal(sent.length, 1);
});

test("a line is sent again while the server is busy or fails, but not for ever", async () => {
  const failed = { status: 503, body: { error: { code: "INTERNAL_ERROR", message: "Not now" } } };
  answers = [{ status: 429, body: {}, headers: { "retry-after": "0" } }, failed];
  assert.equal(await run(fileOf(RUNS)), "Recorded 4 steps in 2 runs.");
  assert.equal(sent.length, 5);

  sent = [];
  stored.clear();
  answers = Array.from({ length: 6 }, () => failed);
  await assert.rejects(run(fileOf(RUNS)), /line 1: the server answered 503: Not now$/);
  assert.equal(sent.length, 6);
  await assert.rejects(run(fileOf(RUNS), { baseUrl: "http://127.0.0.1:9" }), /Could not reach the Reincarn8 server at http:\/\/127\.0\.0\.1:9/);
});

test("a line the server refuses stops it, with the reason and how far it came", async () => {
  const full = { status: 403, body: { error: { code: "STORAGE_FULL", message: "This workspace keeps 100 MB of runs, the most it can." } } };
  answers = [{ status: 200, body: { accepted: 2, duplicates: 0 } }, full];
  await assert.rejects(
    run(fileOf(RUNS)),
    /line 2: the server answered 403: This workspace keeps 100 MB of runs, the most it can\. Recorded before it: 2 steps\. Run it again to go on\.$/,
  );
  assert.equal(sent.length, 2);
  await assert.rejects(run(fileOf(RUNS), { apiKey: "at_other" }), /refused the API key \(401\)/);
});

test("another file is refused before anything of it is sent", async () => {
  for (const text of ["{}\n", "not json\n", '{\n  "format": "reincarn8.cassette"\n}\n', '{"spans":[]}\n']) {
    await assert.rejects(run(fileOf(text)), /line 1: not a line of a file from "Download the runs"\.$/, text);
  }
  await assert.rejects(run(path.join(scratch, "nowhere.jsonl")), /Could not read .*nowhere\.jsonl: ENOENT/);
  await assert.rejects(run(scratch), /Could not read .*: EISDIR/);
  assert.equal(sent.length, 0);
});

const scored = (text: string, ...given: unknown[]) => `${JSON.stringify({ ...(JSON.parse(text) as object), scores: given })}\n`;
const BAD = { name: "right city", good: false, value: 0.2, note: "Lyon, not Paris", by: null, at: "2026-12-28T10:00:00.000Z" };
const REVIEW = { name: "review", good: true, value: null, note: null, by: "Asha", at: "2026-12-29T10:00:00.000Z" };
const sentAs = ({ name, good, value, note }: typeof BAD | typeof REVIEW) => ({ name, good, value, note });

test("a run gets its scores, but for those it has", async () => {
  const file = fileOf(line("bot", "t1", ["a", "b"]) + scored(line("bot", "t1", ["c"]), REVIEW, BAD) + scored(line("quiz", "t2", ["d"]), BAD));
  assert.equal(await run(file), "Recorded 4 steps in 2 runs, with 3 scores.");
  assert.deepEqual([...(scores?.get("t1")?.values() ?? [])], [sentAs(REVIEW), sentAs(BAD)]);
  assert.deepEqual(asked, ["GET t1", "POST t1", "POST t1", "GET t2", "POST t2"]);
  assert.equal(await run(file), "Nothing new: the project has these 2 runs already.");

  const since = { name: "review", good: false, value: null, note: "No, it is wrong" };
  scores = new Map([["t1", new Map([["review", since]])], ["t2", new Map()]]);
  assert.equal(await run(file), "Recorded 2 scores. The project had the 2 runs already.");
  assert.equal(scores.get("t1")?.get("review"), since, "what was said since stays");
  assert.equal(await run(fileOf(scored(line("quiz", "t2", ["d"]), BAD)), { project: "quiz" }), "Nothing new: the project has this run already.");
});

test("a server without scores gets the runs all the same, and so does one that deleted a run again", async () => {
  const file = fileOf(scored(line("bot", "t1", ["a"]), BAD) + scored(line("quiz", "t2", ["d"]), BAD));
  scores = undefined;
  assert.equal(await run(file), "Recorded 2 steps in 2 runs. Without their scores: this server is from before there were any.");
  assert.deepEqual(asked, ["GET t1"]);
  assert.equal(await run(file), "Nothing new: the project has these 2 runs already. Without their scores: this server is from before there were any.");

  stored.clear();
  scores = new Map([["t2", new Map()]]);
  assert.equal(await run(file), "Recorded 2 steps in 2 runs, with 1 score.");
});

test("a score the server refuses stops it, with its line and how far it came", async () => {
  const file = fileOf(line("bot", "t1", ["a"]) + scored(line("quiz", "t2", ["d"]), BAD, { ...BAD, name: "refused" }));
  await assert.rejects(
    run(file),
    /line 2: the server answered 400: good is required: true or false Recorded before it: 2 steps and 1 score\. Run it again to go on\.$/,
  );
  await assert.rejects(run(fileOf('{"project":"bot","spans":[],"scores":{}}\n')), /line 1: not a line of a file/);
});
