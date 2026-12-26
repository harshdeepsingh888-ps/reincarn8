#!/usr/bin/env node
// A burst of SDK-like clients posting span batches to POST /v1/spans, then a
// check, through the API, that every span landed. Not part of any test run:
// a measurement to make by hand, against a server with its PostgreSQL.
// Start that server with REINCARN8_RATE_LIMIT=off: its ingest limit (1,200
// requests a minute per key) would otherwise answer most of the burst 429.
//
// How to run it, from the repository root, on a disposable database:
//
//   npm ci && npm run build
//   npm run db:migrate -w @reincarn8/server          # DATABASE_URL in .env
//   npm run keys:create -w @reincarn8/server -- --project "load test"
//   (cd packages/server && NODE_ENV=production REINCARN8_RATE_LIMIT=off node dist/server.js) & echo $! > /tmp/r8.pid
//   node scripts/load-ingest.mjs --key <the key> --clients 10 \
//     --server-pid $(cat /tmp/r8.pid) --database-url "$DATABASE_URL"
//
// Options (defaults in brackets):
//   --base-url [http://127.0.0.1:4000]  --key (or REINCARN8_API_KEY)
//   --clients [10] --traces [100] per client --spans [20] per trace
//   --batch [200] spans per request (the SDK's default maxBatchSize)
//   --split [1]: each trace in k parts, in separate batches, as a long
//     agent's spans arrive: its summary is recomputed k times
//   --payload [1024] bytes of input and output text per call
//   --server-pid: the server's peak RSS (Linux /proc; restart the server
//     between runs, VmHWM is its lifetime peak)
//   --database-url: pg_stat_activity samples (connections, active, idle in
//     transaction, lock waits, wait events); the server exposes no pool
//     metrics. pg comes from packages/server/node_modules: no new dependency
//   --verify-concurrency [20]  --json <file>: the results as JSON
//
// Each client is one SDK: one request in flight at a time. It reports
// spans/s, request latency p50/p95/p99/max and every non-2xx status (5xx and
// 429 counted), then reads GET /v1/traces/:id for every trace: spanCount and
// the spans in its tree must both equal --spans. Exit 1 on any 5xx, network
// error or incomplete trace.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";

function option(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : process.argv[at + 1];
}
const BASE = (option("base-url", process.env.REINCARN8_BASE_URL ?? "http://127.0.0.1:4000")).replace(/\/+$/, "");
const KEY = option("key", process.env.REINCARN8_API_KEY);
const CLIENTS = Number(option("clients", 10));
const TRACES = Number(option("traces", 100));
const SPANS = Number(option("spans", 20));
const BATCH = Number(option("batch", 200));
const SPLIT = Number(option("split", 1));
const PAYLOAD = Number(option("payload", 1024));
const SERVER_PID = option("server-pid", undefined);
const DATABASE_URL = option("database-url", undefined);
const VERIFY_CONCURRENCY = Number(option("verify-concurrency", 20));
const JSON_OUT = option("json", undefined);
if (!KEY) {
  console.error("Pass --key (or set REINCARN8_API_KEY): create one with npm run keys:create -w @reincarn8/server");
  process.exit(2);
}
if (SPANS < 1 || SPLIT < 1 || SPLIT > SPANS || BATCH < 1 || BATCH > 1000) {
  console.error("--spans >= 1, 1 <= --split <= --spans, 1 <= --batch <= 1000");
  process.exit(2);
}

const hex = (bytes) => randomBytes(bytes).toString("hex");
const text = (bytes) => "lorem ipsum dolor sit amet ".repeat(Math.ceil(bytes / 27)).slice(0, bytes);

/** One trace: an agent root, then llm and tool calls under it, as an agent run looks. */
function makeTrace(start) {
  const traceId = hex(16);
  const rootId = hex(8);
  const spans = [];
  for (let index = 0; index < SPANS; index += 1) {
    const root = index === 0;
    const llm = index % 2 === 1;
    const begin = new Date(start + index * 50);
    spans.push({
      traceId,
      spanId: root ? rootId : hex(8),
      parentSpanId: root ? null : rootId,
      name: root ? "agent" : llm ? "chat" : "lookup",
      kind: root ? "agent" : llm ? "llm" : "tool",
      status: "ok",
      startTime: begin.toISOString(),
      endTime: new Date(begin.getTime() + (root ? SPANS * 50 : 40)).toISOString(),
      sequence: index,
      input: root ? { question: text(PAYLOAD / 4) } : llm ? { messages: [{ role: "user", content: text(PAYLOAD) }] } : { query: text(PAYLOAD / 4) },
      output: root ? { answer: text(PAYLOAD / 4) } : llm ? { content: text(PAYLOAD) } : { result: text(PAYLOAD / 2) },
      error: null,
      model: llm ? "gpt-4o-mini" : null,
      provider: llm ? "openai" : null,
      inputTokens: llm ? 120 + index : null,
      outputTokens: llm ? 30 + index : null,
      costUsd: null,
      attributes: { "load.test": true },
    });
  }
  return { traceId, spans };
}

/** A client's batches: its traces' spans in --split parts, interleaved, packed --batch at a time. */
function clientBatches(traces) {
  const parts = [];
  for (let part = 0; part < SPLIT; part += 1) {
    for (const trace of traces) {
      const size = Math.ceil(trace.spans.length / SPLIT);
      parts.push(...trace.spans.slice(part * size, (part + 1) * size));
    }
  }
  const batches = [];
  for (let at = 0; at < parts.length; at += BATCH) batches.push(parts.slice(at, at + BATCH));
  return batches;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

// --- samplers ---------------------------------------------------------------
const samples = { rssPeakKb: 0, hwmKb: 0, pg: { maxConnections: 0, maxActive: 0, maxLockWaits: 0, maxIdleInTx: 0, waitEvents: {} } };
let pgClient;
async function sample() {
  if (SERVER_PID !== undefined) {
    try {
      const status = readFileSync(`/proc/${SERVER_PID}/status`, "utf8");
      const rss = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0);
      const hwm = Number(/VmHWM:\s+(\d+)/.exec(status)?.[1] ?? 0);
      samples.rssPeakKb = Math.max(samples.rssPeakKb, rss);
      samples.hwmKb = Math.max(samples.hwmKb, hwm);
    } catch {
      // Not Linux, or the pid is gone: no RSS.
    }
  }
  if (pgClient !== undefined) {
    const { rows } = await pgClient.query(
      `SELECT state, wait_event_type, wait_event FROM pg_stat_activity
       WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`,
    );
    const pg = samples.pg;
    pg.maxConnections = Math.max(pg.maxConnections, rows.length);
    pg.maxActive = Math.max(pg.maxActive, rows.filter((row) => row.state === "active").length);
    pg.maxIdleInTx = Math.max(pg.maxIdleInTx, rows.filter((row) => row.state === "idle in transaction").length);
    pg.maxLockWaits = Math.max(pg.maxLockWaits, rows.filter((row) => row.wait_event_type === "Lock").length);
    for (const row of rows) {
      if (row.state === "active" && row.wait_event_type) {
        const key = `${row.wait_event_type}:${row.wait_event}`;
        pg.waitEvents[key] = (pg.waitEvents[key] ?? 0) + 1;
      }
    }
  }
}

// --- the burst ----------------------------------------------------------------
async function post(batch) {
  const body = JSON.stringify({ spans: batch });
  const started = performance.now();
  try {
    const response = await fetch(`${BASE}/v1/spans`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body,
    });
    const answer = await response.text();
    return { ms: performance.now() - started, status: response.status, bytes: body.length, answer };
  } catch (error) {
    return { ms: performance.now() - started, status: 0, bytes: body.length, answer: String(error?.cause ?? error) };
  }
}

async function main() {
  if (DATABASE_URL !== undefined) {
    const require = createRequire(path.resolve("packages/server/package.json"));
    const { Client } = require("pg");
    pgClient = new Client({ connectionString: DATABASE_URL });
    await pgClient.connect();
  }
  const now = Date.now();
  const clients = Array.from({ length: CLIENTS }, (_, client) => {
    const traces = Array.from({ length: TRACES }, (_, index) => makeTrace(now + (client * TRACES + index) * 1000));
    return { traces, batches: clientBatches(traces) };
  });
  const totalSpans = CLIENTS * TRACES * SPANS;
  const totalBatches = clients.reduce((sum, c) => sum + c.batches.length, 0);
  console.log(
    `${CLIENTS} clients x ${TRACES} traces x ${SPANS} spans = ${totalSpans} spans in ${totalBatches} requests ` +
      `(batch ${BATCH}, split ${SPLIT}, ~${PAYLOAD} B payloads) -> ${BASE}`,
  );

  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      await sample().catch((error) => console.error(`sample: ${error.message}`));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();

  const results = [];
  const started = performance.now();
  await Promise.all(
    clients.map(async ({ batches }) => {
      for (const batch of batches) results.push({ ...(await post(batch)), spans: batch.length });
    }),
  );
  const wallMs = performance.now() - started;
  sampling = false;
  await sampler;
  await sample().catch(() => undefined);

  const latencies = results.map((r) => r.ms).sort((a, b) => a - b);
  const statuses = {};
  for (const r of results) statuses[r.status] = (statuses[r.status] ?? 0) + 1;
  const ok = results.filter((r) => r.status === 200);
  let accepted = 0;
  let duplicates = 0;
  for (const r of ok) {
    try {
      const parsed = JSON.parse(r.answer);
      accepted += parsed.accepted ?? 0;
      duplicates += parsed.duplicates ?? 0;
    } catch {
      // counted below as an unparsable answer
    }
  }
  const failures = results.filter((r) => r.status !== 200);
  const round = (ms) => (ms === null ? null : Math.round(ms * 10) / 10);
  const burst = {
    wallMs: Math.round(wallMs),
    requests: results.length,
    spansPerSecond: Math.round((accepted / wallMs) * 1000),
    accepted,
    duplicates,
    statuses,
    count5xx: failures.filter((r) => r.status >= 500).length,
    count429: failures.filter((r) => r.status === 429).length,
    networkErrors: failures.filter((r) => r.status === 0).length,
    firstFailures: failures.slice(0, 5).map((r) => `${r.status}: ${r.answer.slice(0, 300)}`),
    latencyMs: {
      p50: round(percentile(latencies, 50)),
      p95: round(percentile(latencies, 95)),
      p99: round(percentile(latencies, 99)),
      max: round(latencies.at(-1) ?? null),
    },
    meanRequestBytes: Math.round(results.reduce((sum, r) => sum + r.bytes, 0) / Math.max(1, results.length)),
    server:
      SERVER_PID === undefined
        ? "pass --server-pid for its RSS"
        : { peakRssMbSampled: Math.round(samples.rssPeakKb / 1024), vmHwmMb: Math.round(samples.hwmKb / 1024) },
    postgres: pgClient === undefined ? "pass --database-url for pg_stat_activity samples" : samples.pg,
  };
  console.log(JSON.stringify({ burst }, null, 2));

  // --- did every span land? --------------------------------------------------
  const traceIds = clients.flatMap((c) => c.traces.map((t) => t.traceId));
  const countNodes = (nodes) => nodes.reduce((sum, node) => sum + 1 + countNodes(node.children ?? []), 0);
  const wrong = [];
  let checked = 0;
  const verifyStarted = performance.now();
  await Promise.all(
    Array.from({ length: VERIFY_CONCURRENCY }, async () => {
      while (checked < traceIds.length) {
        const traceId = traceIds[checked];
        checked += 1;
        const response = await fetch(`${BASE}/v1/traces/${traceId}`, { headers: { authorization: `Bearer ${KEY}` } });
        if (response.status !== 200) {
          wrong.push({ traceId, status: response.status });
          continue;
        }
        const outline = await response.json();
        const inTree = countNodes(outline.spans ?? []) + countNodes(outline.orphans ?? []);
        if (outline.trace?.spanCount !== SPANS || inTree !== SPANS) {
          wrong.push({ traceId, spanCount: outline.trace?.spanCount, inTree });
        }
      }
    }),
  );
  const verify = {
    traces: traceIds.length,
    complete: traceIds.length - wrong.length,
    wrong: wrong.length,
    firstWrong: wrong.slice(0, 5),
    ms: Math.round(performance.now() - verifyStarted),
  };
  console.log(JSON.stringify({ verify }, null, 2));
  if (JSON_OUT !== undefined) writeFileSync(JSON_OUT, `${JSON.stringify({ burst, verify }, null, 2)}\n`);
  await pgClient?.end();
  process.exitCode = burst.count5xx + burst.networkErrors + wrong.length > 0 ? 1 : 0;
}

await main();
