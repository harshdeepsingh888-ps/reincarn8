import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

// The SDK from source, as an application would use it.
import { createReincarn8 } from "../../sdk/src/index";
import type { Cassette } from "../../sdk/src/replay/types";
import { cassetteTest, saveCassette } from "../../sdk/src/testing";
import { loadPricing } from "../src/modules/pricing/pricing.config";
import { SAMPLE_PREFIX, sampleRuns, sampleTraceIds } from "../src/modules/samples/sample-runs";
import { validateSpanBatch } from "../src/modules/tracing/span-validation";
import { getCassette, getDiff, getTraceOutline, ingestSpans } from "../src/modules/tracing/tracing.service";
import type { SpanOutlineNode } from "../src/modules/tracing/types";
import { createInMemoryTracingRepository } from "./helpers/in-memory-tracing-repository";

/** What the sample runs show: that each is the example it is meant to be. How they are loaded is in samples.integration.test.ts. */

const PROJECT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOW = new Date();
const [FAILED, REPLAY, LOOPING, LONG] = sampleTraceIds(PROJECT);

const withChildren = (span: SpanOutlineNode): SpanOutlineNode[] => [span, ...span.children.flatMap(withChildren)];

/** The runs as a server with its built-in prices has them. */
async function loaded() {
  const deps = { repository: createInMemoryTracingRepository(), ...loadPricing({}) };
  const batch = validateSpanBatch({ spans: sampleRuns(PROJECT, NOW) });
  assert.ok(batch.ok, JSON.stringify(batch));
  await ingestSpans(PROJECT, batch.spans, deps);
  const outline = async (traceId: string) => {
    const found = await getTraceOutline(PROJECT, traceId, deps);
    assert.ok(found !== null);
    return { ...found, steps: found.spans.flatMap(withChildren) };
  };
  return { deps, outline };
}

function scratch(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "reincarn8-samples-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("ids are the same for a project each time, a sample's to see, and of no two projects", () => {
  const ids = sampleTraceIds(PROJECT);
  assert.deepEqual(sampleTraceIds(PROJECT), ids);
  assert.deepEqual([...new Set(sampleRuns(PROJECT, NOW).map(({ traceId }) => traceId))].sort(), ids);
  for (const id of ids) {
    assert.match(id, /^[0-9a-f]{32}$/);
    assert.ok(id.startsWith(SAMPLE_PREFIX));
  }
  assert.equal(new Set([...ids, ...sampleTraceIds("bbbbbbbb-aaaa-4aaa-8aaa-aaaaaaaaaaaa")]).size, 8);
});

test("all ended in the hour before now, and every model call has a price", async () => {
  for (const { name, startTime, endTime } of sampleRuns(PROJECT, NOW)) {
    assert.ok(Date.parse(startTime) > NOW.getTime() - 3_600_000 && Date.parse(endTime) < NOW.getTime(), name);
  }
  const { outline } = await loaded();
  for (const traceId of [FAILED, REPLAY, LOOPING, LONG]) {
    const { trace, steps } = await outline(traceId);
    assert.ok(trace.name?.startsWith("sample-"), "the name says what it is, wherever it is listed");
    const calls = steps.filter(({ kind, inputTokens }) => kind === "llm" && inputTokens !== null);
    assert.ok(calls.length > 0 && calls.every(({ costUsd }) => (costUsd ?? 0) > 0), String(trace.name));
  }
});

test("the refund fails at the shop, one step after the model read cents as euros", async () => {
  const { outline } = await loaded();
  const { trace, steps, failureSpanId } = await outline(FAILED);
  assert.equal(trace.status, "error");
  assert.deepEqual(
    steps.map(({ name, status }) => `${name} ${status}`),
    ["sample-refund-agent error", "read_request ok", "get_order ok", "decide_refund ok", "issue_refund error"],
  );
  assert.equal(steps.find(({ spanId }) => spanId === failureSpanId)?.name, "issue_refund");
});

test("its replay parts from it at that decision, and saved what came before", async () => {
  const { deps, outline } = await loaded();
  assert.equal((await outline(REPLAY)).trace.status, "ok");
  const compared = await getDiff(PROJECT, FAILED, REPLAY, deps);
  assert.ok(compared.ok);
  const { relation, rows, summary } = compared.diff;
  assert.equal(relation, "replay");
  const first = rows.find(({ key }) => key === summary.firstDivergence);
  assert.equal((first?.base ?? first?.head)?.name, "decide_refund");
  assert.equal(summary.saved?.inputTokens, 3_200);
  assert.ok((summary.saved?.costUsd ?? 0) > 0);
});

test("the looping run is flagged for its loop, and the long one for nothing", async () => {
  const { outline } = await loaded();
  assert.ok((await outline(LOOPING)).signals.some(({ message }) => message.includes("search_docs")));
  const long = await outline(LONG);
  assert.deepEqual([long.signals, long.steps.length], [[], 17]);
});

test("a test made from the replay passes with the fix, and fails with the prompt as it was", async (t) => {
  const { deps } = await loaded();
  const pulled = await getCassette(PROJECT, REPLAY, deps);
  assert.ok(pulled !== null);
  const file = path.join(scratch(t), "refund.cassette.json");
  saveCassette(file, JSON.parse(JSON.stringify(pulled)) as Cassette);

  const inputs = new Map(sampleRuns(PROJECT, NOW).filter(({ traceId }) => traceId === REPLAY).map(({ name, input }) => [name, input]));
  const broken = sampleRuns(PROJECT, NOW).find(({ traceId, name }) => traceId === FAILED && name === "decide_refund")?.input;
  const reincarn8 = createReincarn8({ enabled: false });
  /** The agent the runs would be of. */
  const agent = (prompt: unknown) => () =>
    reincarn8.trace("sample-refund-agent", { kind: "agent", input: inputs.get("sample-refund-agent") }, async () => {
      const call = (name: string, kind: "llm" | "tool", input = inputs.get(name)): Promise<{ content: string }> =>
        reincarn8.span(name, { kind, input }, () => assert.fail("offline, every call is served"));
      await call("read_request", "llm");
      await call("get_order", "tool");
      await call("decide_refund", "llm", prompt);
      await call("issue_refund", "tool");
      return { answer: (await call("answer", "llm")).content };
    });

  const { replay } = await cassetteTest({ reincarn8, cassette: file, record: "none", run: agent(inputs.get("decide_refund")) });
  assert.equal(replay?.calls.cached, 5);
  await assert.rejects(cassetteTest({ reincarn8, cassette: file, record: "none", run: agent(broken) }), /decide_refund/);
});
