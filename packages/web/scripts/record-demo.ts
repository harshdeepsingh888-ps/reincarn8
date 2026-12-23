/**
 * Records the demo's runs from a real server: npm run record:demo.
 *
 * With DATABASE_URL (or TEST_DATABASE_URL) naming a throwaway database, it
 * migrates it, creates a project and key, starts the server, and records:
 * the example agent's run (its weather call times out, the retry answers),
 * its replay from the failed call (examples/basic-agent), and a synthetic
 * run with many priced LLM calls and one unpriced. Then it fetches what the
 * viewer asks for, as the viewer asks, and writes .demo/demo-data.json:
 * ids and the start time made fixed (two recordings are identical apart
 * from the real runs' millisecond timings), the repository's path made neutral, and checked
 * for keys, local paths, other hosts and emails (src/demo/scrub.ts). The
 * build (npm run build:demo) serves that file next to the page.
 */
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import type { DemoData } from "../src/demo/demo-data";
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

/** The synthetic run with many LLM calls: priced models from the server's table, and one it has no price for. */
function costRunSpans(): unknown[] {
  const traceId = "c0570000000000000000000000000001";
  const start = Date.now() - 10 * 60_000;
  const at = (ms: number) => new Date(start + ms).toISOString();
  let next = 1;
  const id = () => (next++).toString(16).padStart(16, "0");
  const root = id();
  const spans: unknown[] = [
    {
      traceId,
      spanId: root,
      name: "demo-research-agent",
      kind: "agent",
      status: "ok",
      startTime: at(0),
      endTime: at(96_000),
      input: { task: "Summarize the attached notes" },
      output: { summary: "Three themes run through the notes: (synthetic demo text)." },
    },
  ];
  // Each step has its own prompt, as a real agent's would: the same prompt
  // three times in a row reads as a loop.
  const calls = [
    {
      name: "plan",
      model: "claude-sonnet-5-5",
      provider: "anthropic",
      inputTokens: 2400,
      outputTokens: 320,
      prompt: (note: number) => `Plan the summary of note ${note}.`,
      answer: (note: number) => `Note ${note}: three points, then a one-line verdict.`,
    },
    {
      name: "summarize",
      model: "gpt-5.4-mini",
      provider: "openai",
      inputTokens: 5200,
      outputTokens: 610,
      prompt: (note: number) => `Summarize note ${note}.`,
      answer: (note: number) => `Note ${note}: a short synthetic summary.`,
    },
    {
      name: "check",
      model: "gemini-3.5-flash-lite",
      provider: "gemini",
      inputTokens: 1800,
      outputTokens: 90,
      prompt: (note: number) => `Check the summary of note ${note}.`,
      answer: () => "Consistent with the note.",
    },
  ];
  for (let note = 0; note < 9; note += 1) {
    const offset = 1_000 + note * 10_000;
    const search = id();
    spans.push({
      traceId,
      spanId: search,
      parentSpanId: root,
      name: "search_notes",
      kind: "tool",
      status: "ok",
      startTime: at(offset),
      endTime: at(offset + 400),
      input: { query: `note ${note + 1}` },
      output: { matches: 3 },
    });
    calls.forEach((call, index) => {
      const begin = offset + 500 + index * 3_000;
      spans.push({
        traceId,
        spanId: id(),
        parentSpanId: root,
        name: call.name,
        kind: "llm",
        status: "ok",
        startTime: at(begin),
        endTime: at(begin + 2_500),
        input: [{ role: "user", content: call.prompt(note + 1) }],
        output: [{ role: "assistant", content: call.answer(note + 1) }],
        model: call.model,
        provider: call.provider,
        inputTokens: call.inputTokens + note * 100,
        outputTokens: call.outputTokens,
      });
    });
  }
  spans.push({
    traceId,
    spanId: id(),
    parentSpanId: root,
    name: "classify",
    kind: "llm",
    status: "ok",
    startTime: at(91_000),
    endTime: at(95_000),
    input: [{ role: "user", content: "Which theme does each note belong to?" }],
    output: [{ role: "assistant", content: "Notes 1-3: cost; 4-6: speed; 7-9: quality." }],
    model: "demo-model-1",
    provider: "acme",
    inputTokens: 3000,
    outputTokens: 120,
  });
  return spans;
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
  for (const trace of traces) {
    const outline = await getJson(apiKey, `/v1/traces/${trace.traceId}?payloads=false`);
    outlines[trace.traceId] = outline;
    const ids = outlineSpanIds(outline);
    const details: Record<string, unknown> = {};
    for (const spanId of ids) {
      details[spanId] = await getJson(apiKey, `/v1/traces/${trace.traceId}/spans/${spanId}`);
    }
    spans[trace.traceId] = details;
  }
  const diffs: DemoData["diffs"] = [];
  for (const [base, head] of diffPairs) {
    diffs.push({ base, head, body: await getJson(apiKey, `/v1/diff?base=${base}&head=${head}`) });
  }
  return { version: 1, traces, outlines, spans, diffs, pricing: await getJson(apiKey, "/v1/pricing") };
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

    const posted = await fetch(`${BASE_URL}/v1/spans`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ spans: costRunSpans() }),
    });
    if (!posted.ok) {
      throw new Error(`Posting the cost run: HTTP ${posted.status} ${await posted.text()}`);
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
    if (data.traces.length !== 3) {
      throw new Error(`Expected 3 recorded runs, found ${data.traces.length}.`);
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
