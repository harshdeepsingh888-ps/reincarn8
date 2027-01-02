/**
 * Records the demo's runs from a real server: npm run record:demo.
 *
 * With DATABASE_URL (or TEST_DATABASE_URL) naming a throwaway database, it
 * migrates it, creates a project and key, starts the server, and records:
 * the example agent's run (its weather call times out, the retry answers),
 * its replay from the failed call (examples/basic-agent), and the synthetic
 * runs of src/demo/demo-runs.ts: one with many priced LLM calls and one
 * unpriced, one that loops, and one that fails; and scores two of them. Then it fetches what the
 * viewer asks for, as the viewer asks, and writes .demo/demo-data.json:
 * ids and the start time made fixed (two recordings differ only in the real
 * runs' timings, and in updatedAt, which no page shows), the repository's
 * path made neutral, and checked for keys, local paths, other hosts and
 * emails (src/demo/scrub.ts). The build (npm run build:demo) serves that
 * file next to the page.
 */
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import type { DemoData } from "../src/demo/demo-data";
import { DEMO_RUNS, DEMO_SCORES, REAL_RUNS_AT, syntheticRuns } from "../src/demo/demo-runs";
import { normalizeRecording, outlineSpanIds } from "../src/demo/normalize";
import { scrubFindings } from "../src/demo/scrub";

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(WEB_DIR, "..", "..");
const SERVER_DIR = path.join(REPO_ROOT, "packages", "server");
const EXAMPLE_DIR = path.join(REPO_ROOT, "examples", "basic-agent");
const OUTPUT = path.join(WEB_DIR, ".demo", "demo-data.json");
const PORT = Number(process.env.DEMO_RECORD_PORT ?? 4300);
const BASE_URL = `http://localhost:${PORT}`;
/** The earliest recorded run starts here; the others keep their offsets from it. */
const FIXED_START = Date.parse("2026-03-02T09:00:00.000Z");
/** How long after a run ended it was scored, as the demo tells it. */
const SCORED_AFTER = 5 * 60_000;
const MAX_BYTES = 1024 * 1024;

function runTs(cwd: string, file: string, args: string[], env: NodeJS.ProcessEnv): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ["--import", "tsx", file, ...args], { cwd, env, encoding: "utf8" });
}

function check(step: string, result: SpawnSyncReturns<string>): string {
  if (result.status !== 0) {
    // stderr only: stdout of keys:create holds the key.
    throw new Error(`${step} failed (exit ${result.status}):\n${result.stderr || result.error?.message || ""}`);
  }
  return result.stdout;
}

async function waitForHealth(output: () => string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${BASE_URL}/health`)).ok) {
        return;
      }
    } catch {
      // Not listening yet.
    }
    await sleep(200);
  }
  throw new Error(`The server did not start on port ${PORT}:\n${output()}`);
}

async function postJson(apiKey: string, path: string, body: unknown): Promise<void> {
  const response = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`POST ${path}: HTTP ${response.status} ${await response.text()}`);
  }
}

async function getJson(apiKey: string, pathAndQuery: string): Promise<unknown> {
  const response = await fetch(`${BASE_URL}${pathAndQuery}`, {
    headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`GET ${pathAndQuery}: HTTP ${response.status} ${await response.text()}`);
  }
  return response.json();
}

/** What the viewer asks the server for, for every recorded run. */
async function fetchAll(apiKey: string, diffPairs: Array<[string, string]>): Promise<DemoData> {
  const traces: DemoData["traces"] = [];
  let cursor: string | null = null;
  do {
    const query: string = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`;
    const page = (await getJson(apiKey, `/v1/traces?limit=100${query}`)) as DemoData & { nextCursor: string | null };
    traces.push(...page.traces);
    cursor = page.nextCursor;
  } while (cursor !== null);

  const outlines: DemoData["outlines"] = {};
  const spans: DemoData["spans"] = {};
  const scores: NonNullable<DemoData["scores"]> = {};
  for (const trace of traces) {
    const outline = await getJson(apiKey, `/v1/traces/${trace.traceId}?payloads=false`);
    outlines[trace.traceId] = outline;
    const ids = outlineSpanIds(outline);
    const details: Record<string, unknown> = {};
    for (const spanId of ids) {
      details[spanId] = await getJson(apiKey, `/v1/traces/${trace.traceId}/spans/${spanId}`);
    }
    spans[trace.traceId] = details;
    if (trace.score !== null) {
      const body = (await getJson(apiKey, `/v1/traces/${trace.traceId}/scores`)) as { scores: object[] };
      const at = new Date(Date.parse(trace.endTime) + SCORED_AFTER).toISOString();
      scores[trace.traceId] = { scores: body.scores.map((score) => ({ ...score, at })) };
    }
  }
  const diffs: DemoData["diffs"] = [];
  for (const [base, head] of diffPairs) {
    diffs.push({ base, head, body: await getJson(apiKey, `/v1/diff?base=${base}&head=${head}`) });
  }
  return { version: 1, traces, outlines, spans, scores, diffs, pricing: await getJson(apiKey, "/v1/pricing") };
}

/** The hosts the server's own price table cites: the only ones besides localhost the data may name. */
function priceTableHosts(): string[] {
  const table = readFileSync(path.join(SERVER_DIR, "src", "modules", "pricing", "prices.json"), "utf8");
  return [...new Set([...table.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/g)].map((m) => (m[1] as string).toLowerCase()))];
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl.trim() === "") {
    throw new Error("Set DATABASE_URL (or TEST_DATABASE_URL) to a throwaway database to record the demo.");
  }
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: databaseUrl };
  check("Migrating the database", runTs(SERVER_DIR, "src/config/migrate.ts", [], env));
  const created = check(
    "Creating an API key",
    runTs(SERVER_DIR, "src/scripts/create-key.ts", ["--project", `demo-${Date.now()}`], env),
  );
  const apiKey = /^\s*(at_[A-Za-z0-9_-]{20,})\s*$/m.exec(created)?.[1];
  if (apiKey === undefined) {
    throw new Error("keys:create printed no key.");
  }

  let output = "";
  const server = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: SERVER_DIR,
    env: { ...env, PORT: String(PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  server.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));

  try {
    await waitForHealth(() => output);

    const synthetic = syntheticRuns(Date.now() - REAL_RUNS_AT);
    await postJson(apiKey, "/v1/spans", { spans: synthetic });
    for (const { run: name, score } of DEMO_SCORES) {
      const scored = synthetic.find((span) => span.parentSpanId === undefined && span.name === name);
      await postJson(apiKey, `/v1/traces/${scored?.traceId}/scores`, score);
    }

    const exampleEnv = { ...env, REINCARN8_API_KEY: apiKey, REINCARN8_BASE_URL: BASE_URL };
    const run = check("Running the example agent", runTs(EXAMPLE_DIR, "src/main.ts", [], exampleEnv));
    const baseId = /Trace ID: ([0-9a-f]{32}) \(5 spans sent, 0 dropped\)/.exec(run)?.[1];
    if (baseId === undefined) {
      throw new Error(`The example agent did not report 5 spans sent:\n${run}`);
    }
    const replay = check("Replaying the example agent", runTs(EXAMPLE_DIR, "src/replay.ts", [baseId], exampleEnv));
    const replayId = /Replay trace ID: ([0-9a-f]{32}) \(4 spans sent, 0 dropped\)/.exec(replay)?.[1];
    if (replayId === undefined) {
      throw new Error(`The replay script did not report a replay of 4 spans:\n${replay}`);
    }

    const data = await fetchAll(apiKey, [[baseId, replayId]]);
    // In this order: the runs' fixed ids go by it.
    const names = data.traces.map((trace) => trace.name);
    if (names.join() !== DEMO_RUNS.join()) {
      throw new Error(`Expected the runs ${DEMO_RUNS.join(", ")}; found ${names.join(", ")}.`);
    }
    const text = normalizeRecording(data, {
      start: FIXED_START,
      repoRoot: REPO_ROOT,
      fixedId: (kind, index, length) =>
        createHash("sha256").update(`reincarn8-demo/${kind}/${index}`).digest("hex").slice(0, length),
    });

    const findings = scrubFindings(text, priceTableHosts());
    if (findings.length > 0) {
      throw new Error(
        `The recording holds what the demo must not publish:\n${findings
          .slice(0, 20)
          .map((finding) => `  ${finding.kind}: ${finding.match}`)
          .join("\n")}`,
      );
    }
    const bytes = Buffer.byteLength(text);
    if (bytes >= MAX_BYTES) {
      throw new Error(`The recording is ${bytes} bytes; the demo's limit is ${MAX_BYTES}.`);
    }
    mkdirSync(path.dirname(OUTPUT), { recursive: true });
    writeFileSync(OUTPUT, text);
    const sha256 = createHash("sha256").update(text).digest("hex");
    console.log(
      `Recorded ${data.traces.length} runs, ${bytes} bytes, sha256 ${sha256}: ${path.relative(REPO_ROOT, OUTPUT)}`,
    );
  } finally {
    if (server.exitCode === null) {
      server.kill();
    }
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
