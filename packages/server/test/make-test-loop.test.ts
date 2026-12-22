import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

// The SDK from source, as an application would use it.
import { createReincarn8, type Reincarn8 } from "../../sdk/src/index";
import type { Cassette } from "../../sdk/src/replay/types";
import { CassetteTestError, cassetteTest, saveCassette } from "../../sdk/src/testing";
import { createApp, type V1Deps } from "../src/app";
import { DEFAULT_INGEST_MAX_BODY_BYTES } from "../src/config/limits";
import { generateApiKey } from "../src/modules/auth/api-keys";
import { findProjectIdByApiKey } from "../src/modules/auth/api-keys.service";
import {
  getCassette,
  getDiff,
  getSpan,
  getTraceDetail,
  getTraceOutline,
  ingestSpans,
  listTraces,
} from "../src/modules/tracing/tracing.service";
import { createInMemoryTracingRepository } from "./helpers/in-memory-tracing-repository";

/**
 * "Make this a test" for a run that failed: the test is made from the
 * replay that checked the fix, not from the failed run. That only works
 * when pulling the replay trace gives a whole cassette: the steps the
 * replay served from the recording as well as the ones it ran live, each
 * with what an offline replay needs to serve it again. This walks the
 * loop end to end over HTTP: the real app, ingestion, the cassette
 * endpoint and the SDK; only the repositories are in memory.
 */

const PROJECT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const KEY = generateApiKey();

async function startServer(t: TestContext): Promise<string> {
  const repository = createInMemoryTracingRepository();
  const v1: V1Deps = {
    findProjectIdByApiKey: (key) =>
      findProjectIdByApiKey(key, {
        repository: {
          findProjectIdByKeyHash: async (keyHash) => (keyHash === KEY.keyHash ? PROJECT : null),
          createApiKey: () => Promise.reject(new Error("not used")),
        },
      }),
    ingestSpans: (projectId, spans) => ingestSpans(projectId, spans, { repository }),
    listTraces: (projectId, query) => listTraces(projectId, query, { repository }),
    getTraceDetail: (projectId, traceId) => getTraceDetail(projectId, traceId, { repository }),
    getTraceOutline: (projectId, traceId) => getTraceOutline(projectId, traceId, { repository }),
    getSpan: (projectId, traceId, spanId) => getSpan(projectId, traceId, spanId, { repository }),
    getCassette: (projectId, traceId) => getCassette(projectId, traceId, { repository }),
    getDiff: (projectId, base, head) => getDiff(projectId, base, head, { repository }),
    ingestMaxBodyBytes: DEFAULT_INGEST_MAX_BODY_BYTES,
  };
  const server = createApp({ v1 }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected the test server to listen on a TCP port");
  }
  return `http://127.0.0.1:${address.port}`;
}

async function pull(baseUrl: string, traceId: string): Promise<Cassette> {
  const response = await fetch(`${baseUrl}/v1/traces/${traceId}/cassette`, {
    headers: { authorization: `Bearer ${KEY.key}` },
  });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Cassette;
}

/**
 * A small agent: a model call, a tool call, then its own code turns the
 * tool's answer into a sentence. The bug, when `fixed` is false, is in that
 * code (it reads a field the tool does not return), so the fix is in code
 * an offline replay runs again.
 */
function weatherAgent(r8: Reincarn8, fixed: boolean, onTrace?: (traceId: string) => void) {
  const plan = r8.wrap((question: string) => ({ tool: "lookup", city: question.includes("Oslo") ? "Oslo" : "Paris" }), {
    name: "plan",
    kind: "llm",
  });
  const lookup = r8.wrap((city: string) => ({ city, temperatureC: 4, rain: true }), { name: "lookup", kind: "tool" });
  const answer = r8.wrap(
    (weather: { city: string; temperatureC: number; rain: boolean; temp?: number }) => {
      const degrees = fixed ? weather.temperatureC : weather.temp;
      if (degrees === undefined) {
        throw new TypeError("no temperature in the weather");
      }
      return `${weather.city}: ${degrees}°C${weather.rain ? ", take an umbrella" : ""}`;
    },
    { name: "answer", kind: "function" },
  );
  return () =>
    r8.trace("weather agent", { kind: "agent" }, (span) => {
      onTrace?.(span.traceId);
      const step = plan("Do I need an umbrella in Oslo?");
      return answer(lookup(step.city));
    });
}

test("a replay from the failed step pulls as a whole cassette, and its offline test passes only with the fix", async (t) => {
  const baseUrl = await startServer(t);
  const r8 = createReincarn8({ apiKey: KEY.key, baseUrl });
  t.after(() => r8.shutdown());

  // 1. The run fails in production.
  let failedTraceId = "";
  await assert.rejects(weatherAgent(r8, false, (id) => (failedTraceId = id))(), /no temperature/);
  await r8.flush();
  const failed = await pull(baseUrl, failedTraceId);
  const failedStep = failed.spans.find((span) => span.status === "error" && span.parentSpanId !== null);
  assert.ok(failedStep !== undefined, "the failed run has a failed step");
  assert.equal(failedStep.name, "answer");

  // 2. The fix, checked by replaying from the failed step: plan and lookup
  //    are served from the recording, answer and after run live.
  const replay = await r8.replay({ sourceTraceId: failedTraceId, fromSpanId: failedStep.spanId }, weatherAgent(r8, true));
  assert.equal(replay.outcome.ok, true);
  assert.deepEqual(replay.divergences, []);
  assert.deepEqual(
    replay.steps.map((step) => [step.name, step.mode]),
    [
      ["weather agent", "live"],
      ["plan", "cached"],
      ["lookup", "cached"],
      ["answer", "live"],
    ],
  );
  await r8.flush();

  // 3. The replay trace pulls as a whole cassette: every step, the served
  //    ones with the recorded input and output, in order.
  const pulled = await pull(baseUrl, replay.traceId);
  assert.deepEqual(
    pulled.spans.map((span) => [span.name, span.status]),
    [
      ["weather agent", "ok"],
      ["plan", "ok"],
      ["lookup", "ok"],
      ["answer", "ok"],
    ],
  );
  for (const name of ["plan", "lookup"]) {
    const served = pulled.spans.find((span) => span.name === name);
    const recorded = failed.spans.find((span) => span.name === name);
    assert.ok(served !== undefined && recorded !== undefined);
    assert.deepEqual(served.input, recorded.input, `${name}: the input`);
    assert.deepEqual(served.output, recorded.output, `${name}: the output`);
    assert.equal(served.attributes["reincarn8.replay.mode"], "cached");
  }
  assert.deepEqual(
    pulled.spans.map((span) => span.sequence),
    [...pulled.spans.map((span) => span.sequence)].sort((a, b) => a - b),
  );

  // 4. That cassette is an offline test: it passes with the fix, with no
  //    server and no key, and fails without it.
  const dir = mkdtempSync(path.join(tmpdir(), "reincarn8-make-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "weather.cassette.json");
  saveCassette(file, pulled);
  const offline = createReincarn8({ enabled: false });

  const passing = await cassetteTest({ reincarn8: offline, cassette: file, record: "none", run: weatherAgent(offline, true) });
  assert.equal(passing.value, "Oslo: 4°C, take an umbrella");
  assert.equal(passing.replay?.calls.cached, 2);

  await assert.rejects(
    cassetteTest({ reincarn8: offline, cassette: file, record: "none", run: weatherAgent(offline, false) }),
    (error: unknown) =>
      error instanceof CassetteTestError && error.failures.some((failure) => failure.startsWith("outcome: the recording succeeded")),
  );
});
