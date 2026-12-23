import assert from "node:assert/strict";
import test from "node:test";

import { ClaudeAgentReplayError, traceClaudeAgent } from "../src/index";
import type { ExportedSpan } from "../src/types";
import {
  assistant,
  MODEL,
  result,
  SESSION,
  toolResults,
  usage,
  weatherRun,
  type Timed,
} from "./helpers/claude-agent-fixtures";
import type { FakeClock } from "./helpers/fake-clock";
import { createTestTrace, type TestTrace } from "./helpers/test-trace";

/** An async iterator over timed messages that moves the clock as each arrives, and notes return(). */
class Stream implements AsyncIterableIterator<unknown> {
  returned = false;
  private readonly timed: Array<readonly [number, unknown]>;

  constructor(
    private readonly clock: FakeClock,
    private readonly startMs: number,
    timed: Timed,
  ) {
    this.timed = [...timed];
  }

  [Symbol.asyncIterator](): this {
    return this;
  }

  async next(): Promise<IteratorResult<unknown>> {
    const entry = this.timed.shift();
    if (entry === undefined) {
      return { done: true, value: undefined };
    }
    await this.clock.advance(this.startMs + entry[0] - this.clock.now());
    return { done: false, value: entry[1] };
  }

  async return(): Promise<IteratorResult<unknown>> {
    this.returned = true;
    return { done: true, value: undefined };
  }
}

function start(): { trace: TestTrace; t0: number; stream: (timed: Timed) => Stream } {
  const trace = createTestTrace();
  const t0 = trace.clock.now();
  return { trace, t0, stream: (timed) => new Stream(trace.clock, t0, timed) };
}

async function run(trace: TestTrace, stream: Stream, name = "weather-agent"): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const message of traceClaudeAgent(stream, { name, reincarn8: trace.at })) {
    out.push(message);
  }
  return out;
}

function ofKind(spans: readonly ExportedSpan[], kind: string): ExportedSpan[] {
  return spans.filter((span) => span.kind === kind).sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
}

function iso(t0: number, ms: number): string {
  return new Date(t0 + ms).toISOString();
}

function attributes(span: ExportedSpan | undefined): Record<string, unknown> {
  return (span?.attributes ?? {}) as Record<string, unknown>;
}

test("streamed frames are one llm span per message", async () => {
  const { trace, t0, stream } = start();
  await run(trace, stream(weatherRun()));
  const spans = await trace.sent();
  const [root] = ofKind(spans, "agent");
  const [first, second] = ofKind(spans, "llm");
  assert.ok(root && first && second);
  assert.equal(first.parentSpanId, root.spanId);
  assert.equal(second.parentSpanId, root.spanId);
  assert.equal(first.name, `chat ${MODEL}`);
  assert.equal(first.model, MODEL);
  assert.equal(first.provider, "anthropic");
  // Three frames, one message: their blocks in order (no thinking signature), usage merged, not summed.
  assert.deepEqual(first.output, {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Need the weather." },
      { type: "text", text: "Checking." },
      { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Oslo" } },
    ],
  });
  assert.equal(first.inputTokens, 12 + 2000 + 300);
  assert.equal(first.outputTokens, 31);
  assert.equal(attributes(first)["gen_ai.usage.cache_read.input_tokens"], 2000);
  assert.equal(attributes(first)["gen_ai.usage.cache_creation.input_tokens"], 300);
  assert.equal(attributes(first)["gen_ai.response.id"], "msg_01");
  assert.equal(first.costUsd, undefined); // The server prices it, as a wrapAnthropic call.
  // From the previous message's arrival (the run's start, then the tool result) to the last frame.
  assert.deepEqual([first.startTime, first.endTime], [iso(t0, 0), iso(t0, 600)]);
  assert.deepEqual([second.startTime, second.endTime], [iso(t0, 900), iso(t0, 1500)]);
  assert.deepEqual(attributes(second)["gen_ai.response.finish_reasons"], ["end_turn"]);
  const [tool] = ofKind(spans, "tool");
  assert.ok(tool);
  assert.equal(tool.parentSpanId, root.spanId);
  assert.equal(tool.name, "get_weather");
  assert.equal(tool.status, "ok");
  assert.deepEqual(tool.input, { city: "Oslo" });
  assert.equal(tool.output, "14°C, rain"); // What the model was shown.
  assert.deepEqual(attributes(tool)["claude_agent.tool_use_result"], { temperature: 14, sky: "rain" });
  assert.equal(attributes(tool)["claude_agent.tool_use_id"], "toolu_1");
  assert.deepEqual([tool.startTime, tool.endTime], [iso(t0, 600), iso(t0, 900)]);
  assert.ok((first.sequence ?? 0) < (tool.sequence ?? 0) && (tool.sequence ?? 0) < (second.sequence ?? 0));
});

test("cache writes keep their TTL split", async () => {
  const { trace, stream } = start();
  const split = { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 };
  await run(trace, stream([
    [100, assistant("m", [{ type: "text", text: "Hi." }], { usage: usage(4, { cache_creation: split }) })],
    [110, result()],
  ]));
  const [llm] = ofKind(await trace.sent(), "llm");
  assert.equal(attributes(llm)["anthropic.usage.cache_creation.ephemeral_5m_input_tokens"], 100);
  assert.equal(attributes(llm)["anthropic.usage.cache_creation.ephemeral_1h_input_tokens"], 200);
});

test("a failed tool call is an error span", async () => {
  const { trace, stream } = start();
  const content = [{ type: "text", text: "ls: /nope: No such file" }];
  await run(trace, stream([
    [100, assistant("m1", [{ type: "tool_use", id: "toolu_9", name: "Bash", input: { command: "ls /nope" } }])],
    [300, toolResults([{ id: "toolu_9", content, isError: true }], { toolUseResult: "Error: ls: /nope: No such file" })],
    [400, assistant("m2", [{ type: "text", text: "It does not exist." }])],
    [410, result()],
  ]));
  const spans = await trace.sent();
  const [tool] = ofKind(spans, "tool");
  assert.equal(tool?.status, "error");
  assert.equal(tool?.error?.type, "ClaudeAgentToolError");
  assert.equal(tool?.error?.message, "ls: /nope: No such file");
  assert.deepEqual(tool?.output, content);
  assert.equal(attributes(tool)["claude_agent.tool_use_result"], "Error: ls: /nope: No such file");
  assert.equal(ofKind(spans, "agent")[0]?.status, "ok"); // The agent recovered.
});

test("a subagent nests under its Agent tool span", async () => {
  const { trace, t0, stream } = start();
  await run(trace, stream([
    [100, assistant("m1", [{ type: "tool_use", id: "toolu_task", name: "Agent", input: { description: "Find it" } }])],
    [300, assistant("s1", [{ type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: "/app/c.toml" } }],
      { parent: "toolu_task" })],
    [350, toolResults([{ id: "toolu_read", content: "port = 8080" }], { parent: "toolu_task" })],
    // A subagent's text is streamed only with forwardSubagentText; its tool calls always are.
    [500, assistant("s2", [{ type: "text", text: "Port 8080." }], { parent: "toolu_task" })],
    [600, toolResults([{ id: "toolu_task", content: [{ type: "text", text: "Port 8080." }] }])],
    [700, assistant("m2", [{ type: "text", text: "It listens on 8080." }])],
    [710, result()],
  ]));
  const spans = await trace.sent();
  const [root] = ofKind(spans, "agent");
  const [task, read] = ofKind(spans, "tool");
  assert.deepEqual([task?.name, task?.parentSpanId], ["Agent", root?.spanId]);
  assert.deepEqual([read?.name, read?.parentSpanId], ["Read", task?.spanId]);
  const byMessage = Object.fromEntries(
    ofKind(spans, "llm").map((span) => [attributes(span)["gen_ai.response.id"], span.parentSpanId]),
  );
  assert.deepEqual(byMessage, { m1: root?.spanId, s1: task?.spanId, s2: task?.spanId, m2: root?.spanId });
  const subagentFirst = ofKind(spans, "llm").find((span) => attributes(span)["gen_ai.response.id"] === "s1");
  assert.equal(subagentFirst?.startTime, iso(t0, 100)); // From its Agent call's start.
  assert.deepEqual([task?.startTime, task?.endTime], [iso(t0, 100), iso(t0, 600)]);
});

test("a subagent whose tool call was not seen goes under the agent span", async () => {
  const { trace, stream } = start();
  await run(trace, stream([
    [100, assistant("s1", [{ type: "text", text: "Looking." }], { parent: "toolu_gone" })],
    [110, result()],
  ]));
  const spans = await trace.sent();
  assert.equal(ofKind(spans, "llm")[0]?.parentSpanId, ofKind(spans, "agent")[0]?.spanId);
});

test("the result message goes on the agent span, with no costUsd", async () => {
  const { trace, stream } = start();
  await run(trace, stream(weatherRun()));
  const [root] = ofKind(await trace.sent(), "agent");
  assert.equal(root?.name, "weather-agent");
  assert.equal(root?.status, "ok");
  assert.equal(root?.output, "It is 14°C and raining in Oslo.");
  const found = attributes(root);
  assert.equal(found["claude_agent.total_cost_usd"], 0.0123);
  assert.equal(found["claude_agent.num_turns"], 2);
  assert.equal(found["claude_agent.duration_ms"], 4200);
  assert.equal(found["claude_agent.duration_api_ms"], 3100);
  assert.equal(found["claude_agent.session_id"], SESSION);
  assert.equal(found["claude_agent.result_subtype"], "success");
  assert.deepEqual(found["claude_agent.model_usage"], { [MODEL]: { inputTokens: 24, outputTokens: 40, costUSD: 0.0123 } });
  // The SDK's total is an attribute, not costUsd: each llm span is priced, so the run is counted once.
  assert.equal(root?.costUsd, undefined);
  assert.equal(root?.inputTokens, undefined);
});

test("a failed run is an error on the agent span", async () => {
  const { trace, stream } = start();
  await run(trace, stream([
    [100, result({ subtype: "error_max_turns", is_error: true, result: undefined,
      errors: ["Reached the maximum number of turns (3)"] })],
  ]));
  const [root] = ofKind(await trace.sent(), "agent");
  assert.equal(root?.status, "error");
  assert.equal(root?.error?.type, "ClaudeAgentRunError");
  assert.equal(root?.error?.message, "Reached the maximum number of turns (3)");
  assert.equal(attributes(root)["claude_agent.result_subtype"], "error_max_turns");
});

test("an API error message is an error llm span", async () => {
  const { trace, stream } = start();
  await run(trace, stream([
    [100, assistant("m", [{ type: "text", text: "API Error: overloaded" }], { error: "server_error" })],
    [110, result({ is_error: true, result: "API Error: overloaded" })],
  ]));
  const spans = await trace.sent();
  const [llm] = ofKind(spans, "llm");
  assert.equal(llm?.status, "error");
  assert.deepEqual([llm?.error?.type, llm?.error?.message], ["ClaudeAgentRunError", "server_error"]);
  assert.equal(ofKind(spans, "agent")[0]?.status, "error");
});

test("a tool result between frames of one message keeps one llm span", async () => {
  const { trace, t0, stream } = start();
  await run(trace, stream([
    [100, assistant("m", [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a" } }], { usage: usage(5) })],
    [150, toolResults([{ id: "t1", content: "A" }])],
    [200, assistant("m", [{ type: "tool_use", id: "t2", name: "Read", input: { file_path: "b" } }], { usage: usage(20) })],
    [260, toolResults([{ id: "t2", content: "B" }])],
    [300, assistant("m2", [{ type: "text", text: "Both read." }], { usage: usage(3) })],
    [310, result()],
  ]));
  const spans = await trace.sent();
  const [first, second] = ofKind(spans, "llm");
  const content = (first?.output as { content: Array<{ id?: string }> }).content;
  assert.deepEqual(content.map((block) => block.id), ["t1", "t2"]);
  assert.equal(first?.outputTokens, 20);
  assert.equal(first?.inputTokens, 12 + 2000 + 300); // Counted once.
  assert.deepEqual([first?.startTime, first?.endTime], [iso(t0, 0), iso(t0, 200)]);
  assert.equal(second?.startTime, iso(t0, 260));
  assert.deepEqual(ofKind(spans, "tool").map((tool) => tool.status), ["ok", "ok"]);
});

test("leaving the loop early closes every span and the SDK's iterator", async () => {
  const { trace, t0, stream } = start();
  const source = stream(weatherRun());
  for await (const message of traceClaudeAgent(source, { name: "weather-agent", reincarn8: trace.at })) {
    const content = (message as { message?: { content?: Array<{ type?: string }> } }).message?.content;
    if (content?.[0]?.type === "tool_use") {
      await trace.clock.advance(100);
      break;
    }
  }
  assert.ok(source.returned);
  const spans = await trace.sent();
  const [root] = ofKind(spans, "agent");
  const [tool] = ofKind(spans, "tool");
  const [llm] = ofKind(spans, "llm");
  for (const span of [root, tool]) {
    assert.equal(span?.status, "error");
    assert.equal(span?.error?.type, "ClaudeAgentStreamError");
    assert.equal(span?.error?.message, "the message stream was closed before it finished");
  }
  assert.equal(llm?.status, "ok");
  assert.equal(llm?.endTime, iso(t0, 600));
  assert.equal(root?.endTime, iso(t0, 700));
});

test("a failing stream records the error and throws it", async () => {
  const { trace } = start();
  async function* failing(): AsyncGenerator<unknown> {
    yield assistant("m", [{ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Oslo" } }]);
    throw new Error("the CLI exited");
  }
  await assert.rejects(async () => {
    for await (const _ of traceClaudeAgent(failing(), { reincarn8: trace.at })) {
      // consume
    }
  }, /the CLI exited/);
  const spans = await trace.sent();
  for (const span of [...ofKind(spans, "agent"), ...ofKind(spans, "tool")]) {
    assert.equal(span.status, "error");
    assert.equal(span.error?.message, "the CLI exited");
  }
});

test("every message passes through untouched; unknown types make no span", async () => {
  const { trace, stream } = start();
  const odd = { type: "stream_event", event: { type: "ping" } };
  const timed: Timed = [
    ...weatherRun().slice(0, 2),
    [510, odd],
    [515, "not even an object"],
    [530, assistant("msg_01", [{ type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} }])],
    [540, { type: "system", subtype: "compact_boundary" }],
    [550, result()],
  ];
  const out = await run(trace, stream(timed));
  assert.equal(out.length, timed.length);
  timed.forEach(([, sent], index) => assert.equal(out[index], sent));
  const spans = await trace.sent();
  assert.deepEqual(ofKind(spans, "tool"), []); // A server tool runs inside the model call: no tool span.
  assert.deepEqual(spans.map((span) => span.status), ["ok", "ok"]);
});

test("without a recorder it only passes messages through, and closes the SDK's iterator", async () => {
  const { trace, stream } = start();
  const source = stream(weatherRun());
  const notAReincarn8 = {} as unknown as TestTrace["at"];
  for await (const message of traceClaudeAgent(source, { reincarn8: notAReincarn8 })) {
    assert.equal((message as { type: string }).type, "system");
    break;
  }
  assert.ok(source.returned);
  assert.deepEqual(await trace.sent(), []);
});

test("it records, but refuses to replay", async () => {
  const { trace, stream } = start();
  const agent = () => trace.at.trace("agent", async () => (await run(trace, stream(weatherRun()))).length);
  const recorded = await trace.at.record(agent);
  assert.ok(recorded.outcome.ok);
  assert.equal(recorded.cassette.spans.filter((span) => span.kind === "llm").length, 2);
  const source = stream(weatherRun());
  const replayed = await trace.at.replay({ cassette: recorded.cassette }, () =>
    trace.at.trace("agent", async () => {
      for await (const _ of traceClaudeAgent(source, { reincarn8: trace.at })) {
        // never reached
      }
    }),
  );
  assert.equal(replayed.outcome.ok, false);
  const error = replayed.outcome.ok ? undefined : replayed.outcome.error;
  assert.ok(error instanceof ClaudeAgentReplayError);
  assert.match(error.message, /cannot be replayed/);
  assert.match(error.message, /packages\/sdk\/README\.md#claude-agent-sdk/);
  assert.ok(source.returned);
});
