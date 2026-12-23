import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { JsonValue } from "../src/shared/json";
import { signalFacts, traceSignals, type SignalSpan } from "../src/modules/tracing/signals";
import type { SpanError, SpanKind } from "../src/modules/tracing/types";

const BASE = Date.UTC(2026, 11, 1, 9, 0, 0);
let counter = 0;

interface SpanSpec {
  name?: string;
  kind?: SpanKind;
  parent?: string | null;
  /** Start, in seconds after BASE; each span lasts one second unless `seconds` says. */
  at: number;
  seconds?: number;
  input?: JsonValue;
  output?: JsonValue;
  error?: SpanError;
  id?: string;
  attributes?: { [key: string]: JsonValue };
  /** An LLM call's model; left out, none is recorded. */
  model?: string | null;
}

function span(spec: SpanSpec): SignalSpan {
  counter += 1;
  const kind = spec.kind ?? "tool";
  const payloads: { kind: SpanKind; input?: JsonValue; output?: JsonValue; attributes?: { [key: string]: JsonValue } } = {
    kind,
  };
  if ("input" in spec) payloads.input = spec.input;
  if ("output" in spec) payloads.output = spec.output;
  if (spec.attributes !== undefined) payloads.attributes = spec.attributes;
  return {
    spanId: spec.id ?? `s${counter}`,
    parentSpanId: spec.parent === undefined ? "root" : spec.parent,
    sequence: spec.at,
    name: spec.name ?? (kind === "llm" ? "chat gpt-4o-mini" : "get_weather"),
    kind,
    ...(spec.model === undefined ? {} : { model: spec.model }),
    status: spec.error === undefined ? "ok" : "error",
    startTime: new Date(BASE + spec.at * 1000).toISOString(),
    endTime: new Date(BASE + (spec.at + (spec.seconds ?? 1)) * 1000).toISOString(),
    error: spec.error ?? null,
    ...signalFacts(payloads),
  };
}

const root = (at = 0, seconds = 100, error?: SpanError) =>
  span({ id: "root", kind: "agent", name: "weather-agent", parent: null, at, seconds, ...(error === undefined ? {} : { error }) });

const messages = (...contents: string[]): JsonValue => contents.map((content, index) => ({ role: index % 2 === 0 ? "user" : "assistant", content }));

/** A weather agent's run: plan, a tool call that times out and is retried once, a rate-limited LLM call retried. */
function normalRun(): SignalSpan[] {
  return [
    root(),
    span({ kind: "llm", at: 1, input: messages("Rain in Oslo?"), output: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Oslo"}' } }] } }),
    span({ at: 3, input: ["Oslo"], error: { type: "TimeoutError", message: "weather API timed out" } }),
    span({ at: 5, input: ["Oslo"], output: { rainMm: 3 } }),
    // Two different cities: the same tool, different inputs.
    span({ at: 7, input: ["Bergen"], output: { rainMm: 9 } }),
    span({ at: 9, input: ["Tromsø"], output: { rainMm: 0 } }),
    span({ kind: "llm", at: 11, input: messages("Rain in Oslo?", "…", "3 mm"), error: { type: "RateLimitError", message: "Error code: 429 - rate limited" } }),
    span({ kind: "llm", at: 13, input: messages("Rain in Oslo?", "…", "3 mm"), output: { role: "assistant", content: "Yes." } }),
    // The same prompt sampled three times in parallel: overlapping calls are not a loop.
    span({ kind: "llm", at: 20, seconds: 2, input: messages("Rate this answer") }),
    span({ kind: "llm", at: 20, seconds: 2, input: messages("Rate this answer") }),
    span({ kind: "llm", at: 20, seconds: 2, input: messages("Rate this answer") }),
    // No-argument tool calls, empty arguments, free-text input, a truncated output.
    span({ kind: "llm", at: 30, input: messages("time?"), output: { role: "assistant", tool_calls: [{ id: "c2", type: "function", function: { name: "now", arguments: "" } }] } }),
    span({ kind: "llm", at: 32, input: messages("run"), output: [{ type: "custom_tool_call", call_id: "c3", name: "shell", input: "ls -la {" }] }),
    span({ kind: "llm", at: 34, input: messages("long"), output: { "reincarn8.truncated": true, limitBytes: 1000, preview: '{"tool_calls":[{"function":{"arguments":"{\\"ci…' } }),
    span({ at: 36, name: "search", input: "rain in Oslo today" }),
    // A failure that is the agent's: not a provider's, not a limit.
    span({ at: 38, name: "parse_date", input: ["tomorrow-ish"], error: { type: "ValueError", message: "unknown date: tomorrow-ish" } }),
  ];
}

describe("failure signals", () => {
  test("a normal run with retries, parallel sampling and odd but valid arguments raises nothing", () => {
    // The 429 was retried: the run recovered from it, so it is not flagged.
    assert.deepEqual(traceSignals(normalRun()), []);
  });

  test("provider_error: only a failure the run did not recover from, with the retries before it", () => {
    const rateLimited = (id: string, at: number) =>
      span({ id, kind: "llm", at, input: messages("Rain in Oslo?"), error: { type: "RateLimitError", message: "Error code: 429" } });
    // Retries exhausted: the first two attempts were retried, the third ended the run.
    const exhausted = traceSignals([root(0, 100, { type: "RateLimitError", message: "Error code: 429" }), rateLimited("a1", 1), rateLimited("a2", 3), rateLimited("a3", 5)]);
    assert.deepEqual(exhausted.map((signal) => [signal.kind, signal.spanIds]), [["provider_error", ["a3"]]]);
    assert.equal(exhausted[0]?.message, "1 LLM call failed on the provider's rate limit (429), after 2 retries: a provider failure, not the agent's mistake.");
    // Not retried: no "after".
    assert.equal(
      traceSignals([root(), rateLimited("b1", 1)])[0]?.message,
      "1 LLM call failed on the provider's rate limit (429): a provider failure, not the agent's mistake.",
    );
    // A 429 under a sub-agent, retried by its own loop, is recovered; one under
    // another parent does not recover it.
    const nested = traceSignals([
      root(),
      span({ id: "sub", kind: "agent", at: 1, seconds: 10 }),
      span({ id: "c1", parent: "sub", kind: "llm", at: 2, input: messages("x"), error: { type: "RateLimitError", message: "Error code: 429" } }),
      span({ id: "c2", parent: "sub", kind: "llm", at: 4, input: messages("x") }),
      span({ id: "d1", parent: "other", kind: "llm", at: 20, input: messages("y"), error: { type: "RateLimitError", message: "Error code: 429" } }),
      span({ id: "other", kind: "agent", at: 19, seconds: 2 }),
      span({ id: "d2", kind: "llm", at: 30, input: messages("y") }),
    ]);
    assert.deepEqual(nested.map((signal) => signal.spanIds), [["d1"]]);
  });

  test("a run with no failures at all raises nothing", () => {
    const run = normalRun().filter((s) => s.status === "ok");
    assert.deepEqual(traceSignals(run), []);
  });

  test("repeated_tool_call: the same tool and input three times in a row under one parent", () => {
    const spans = [
      root(),
      span({ id: "t1", at: 1, input: { city: "Oslo", days: 2 } }),
      span({ id: "t2", at: 3, input: { days: 2, city: "Oslo" } }),
      span({ id: "t3", at: 5, input: { city: "Oslo", days: 2 } }),
      span({ id: "t4", at: 7, input: { city: "Oslo", days: 2 } }),
    ];
    assert.deepEqual(traceSignals(spans), [
      {
        kind: "repeated_tool_call",
        spanIds: ["t1", "t2", "t3", "t4"],
        message: "get_weather was called 4 times in a row with the same input: the agent may be stuck in a loop.",
      },
    ]);
  });

  test("repeated_tool_call: twice is not a loop; nor three times under different parents, with another name, or failed", () => {
    const twice = [root(), span({ at: 1, input: ["Oslo"] }), span({ at: 3, input: ["Oslo"] })];
    const parents = [root(), span({ at: 1, input: ["Oslo"], parent: "a" }), span({ at: 3, input: ["Oslo"], parent: "b" }), span({ at: 5, input: ["Oslo"], parent: "c" })];
    const names = [root(), span({ at: 1, input: ["Oslo"], name: "a" }), span({ at: 3, input: ["Oslo"], name: "b" }), span({ at: 5, input: ["Oslo"], name: "c" })];
    const timeout = { type: "TimeoutError", message: "timed out" };
    const retries = [root(), span({ at: 1, input: ["Oslo"], error: timeout }), span({ at: 3, input: ["Oslo"], error: timeout }), span({ at: 5, input: ["Oslo"] })];
    const unrecorded = [root(), span({ at: 1 }), span({ at: 3 }), span({ at: 5 })];
    for (const spans of [twice, parents, names, retries, unrecorded]) {
      assert.deepEqual(traceSignals(spans), []);
    }
  });

  test("repeated_llm_call: the same input sent three times, each after the last answered", () => {
    const spans = [
      root(),
      span({ id: "l1", kind: "llm", at: 1, input: messages("Plan the trip") }),
      span({ id: "x", at: 3, input: ["noop"] }),
      span({ id: "l2", kind: "llm", at: 5, input: messages("Plan the trip") }),
      span({ id: "l3", kind: "llm", at: 7, input: messages("Plan the trip") }),
    ];
    assert.deepEqual(traceSignals(spans), [
      {
        kind: "repeated_llm_call",
        spanIds: ["l1", "l2", "l3"],
        message: "The model was sent the same input 3 times in a row: the agent may be stuck in a loop.",
      },
    ]);
  });

  test("repeated_llm_call: one input sent to several models in turn is not a loop; to one model, or with none recorded, it is", () => {
    const call = (id: string, at: number, model?: string | null) =>
      span({ id, kind: "llm", at, input: messages("Summarize the notes"), ...(model === undefined ? {} : { model }) });
    const kinds = (spans: SignalSpan[]) => traceSignals(spans).map((signal) => [signal.kind, signal.spanIds]);

    // An ensemble, a judge, a comparison: three models, one prompt.
    assert.deepEqual(kinds([root(), call("a", 1, "claude-sonnet-5-5"), call("b", 3, "gpt-5.4-mini"), call("c", 5, "gemini-3.5-flash-lite")]), []);
    // The same model three times.
    assert.deepEqual(kinds([root(), call("a", 1, "gpt-5.4-mini"), call("b", 3, "gpt-5.4-mini"), call("c", 5, "gpt-5.4-mini")]), [
      ["repeated_llm_call", ["a", "b", "c"]],
    ]);
    // No model recorded, as before: the input alone.
    assert.deepEqual(kinds([root(), call("a", 1), call("b", 3), call("c", 5)]), [["repeated_llm_call", ["a", "b", "c"]]]);
    assert.deepEqual(kinds([root(), call("a", 1, null), call("b", 3, null), call("c", 5, null)]), [
      ["repeated_llm_call", ["a", "b", "c"]],
    ]);
    // A, A, B: two of one model is not a run of three.
    assert.deepEqual(kinds([root(), call("a", 1, "gpt-5.4-mini"), call("b", 3, "gpt-5.4-mini"), call("c", 5, "gemini-3.5-flash-lite")]), []);
  });

  test("repeated_llm_call: an input truncated without the whole one's hash is never compared", () => {
    const marker = { "reincarn8.truncated": true, limitBytes: 100, preview: "[{…" };
    const hashed = { ...marker, sha256: "ab".repeat(32) };
    const at = (seconds: number, input: JsonValue) => span({ kind: "llm", at: seconds, input });
    assert.deepEqual(traceSignals([root(), at(1, marker), at(3, marker), at(5, marker)]), []);
    assert.deepEqual(traceSignals([root(), at(1, hashed), at(3, hashed), at(5, hashed)]).map((s) => s.kind), ["repeated_llm_call"]);
  });

  test("provider_error: rate limits, overload, 5xx, timeouts, content filters and refusals, by class or message, grouped", () => {
    // Overlapping calls, so none is retried by the next: each is a failure of its own.
    const llm = (id: string, error: SpanError) => span({ id, kind: "llm", at: 1 + Number(id.slice(1)), seconds: 50, input: messages(id), error });
    const spans = [
      root(),
      llm("p1", { type: "openai.RateLimitError", message: "rate limited" }),
      llm("p2", { message: "429 Rate limit reached for gpt-4o-mini" }),
      llm("p3", { type: "OverloadedError", message: "Overloaded" }),
      llm("p4", { type: "APIStatusError", message: "Error code: 529 - {'type': 'error', 'error': {'type': 'overloaded_error'}}" }),
      llm("p5", { type: "InternalServerError", message: "Error code: 500" }),
      llm("p6", { type: "Error", message: "Request failed with status code: 503" }),
      llm("p7", { type: "APITimeoutError", message: "Request timed out." }),
      llm("p8", { type: "ModelTimeoutError", message: "Model call timed out after 30 seconds." }),
      llm("p9", { type: "ContentFilterFinishReasonError", message: "Could not parse response content as the request was rejected by the content filter" }),
      llm("p10", { type: "BadRequestError", message: "The response was filtered due to the prompt triggering Azure OpenAI's content management policy." }),
      llm("p11", { type: "agents.exceptions.ModelRefusalError", message: "Model refused to produce output: I can't help with that." }),
    ];
    const signals = traceSignals(spans);
    assert.deepEqual(
      signals.map((signal) => [signal.kind, signal.spanIds]),
      [
        ["provider_error", ["p1", "p2"]],
        ["provider_error", ["p3", "p4"]],
        ["provider_error", ["p5", "p6"]],
        ["provider_error", ["p7", "p8"]],
        ["provider_error", ["p9", "p10"]],
        ["provider_error", ["p11"]],
      ],
    );
    assert.equal(signals[0]?.message, "2 LLM calls failed on the provider's rate limit (429): a provider failure, not the agent's mistake.");
    assert.equal(signals[5]?.message, "1 LLM call failed on a model refusal: a provider failure, not the agent's mistake.");
  });

  test("provider_error: the agent's own errors, numbers in messages, and failed tools are not provider failures", () => {
    const spans = [
      root(),
      span({ kind: "llm", at: 1, input: messages("a"), error: { type: "ValueError", message: "expected 500 items, got 3" } }),
      span({ kind: "llm", at: 3, input: messages("b"), error: { type: "TypeError", message: "Cannot read properties of undefined (reading 'content')" } }),
      span({ kind: "llm", at: 5, input: messages("c"), error: { type: "ValidationError", message: "timeout must be a positive number" } }),
      span({ at: 7, input: ["Oslo"], error: { type: "RateLimitError", message: "weather API: 429" } }),
    ];
    assert.deepEqual(traceSignals(spans), []);
  });

  test("turn_limit: the frameworks' classes and messages, deepest span first", () => {
    const limit = (type: string | undefined, message: string) => {
      const error: SpanError = type === undefined ? { message } : { type, message };
      return traceSignals([
        root(0, 100, error),
        span({ id: "agent", kind: "agent", name: "planner", at: 1, seconds: 90, error }),
        span({ id: "inner", kind: "function", parent: "agent", at: 2, seconds: 80, error }),
      ]);
    };
    for (const [type, message] of [
      ["MaxTurnsExceeded", "Max turns (10) exceeded"],
      ["agents.exceptions.MaxTurnsExceeded", "Max turns (10) exceeded"],
      ["MaxTurnsExceededError", "Max turns (10) exceeded"],
      ["GraphRecursionError", "Recursion limit of 25 reached without hitting a stop condition."],
      [undefined, "Recursion limit of 25 reached without hitting a stop condition."],
      ["Error", "Max turns (3) exceeded"],
    ] as const) {
      assert.deepEqual(limit(type, message), [
        { kind: "turn_limit", spanIds: ["inner", "agent", "root"], message: "The run hit its framework's turn or step limit before finishing." },
      ]);
    }
    assert.deepEqual(limit("RecursionError", "maximum recursion depth exceeded"), []);
  });

  test("turn_limit: a Claude Agent SDK run whose result is error_max_turns, by its attribute", () => {
    const run = (subtype: JsonValue, message = "the run failed") =>
      traceSignals([
        root(),
        span({
          id: "claude",
          kind: "agent",
          name: "claude-agent",
          at: 1,
          seconds: 50,
          error: { type: "ClaudeAgentRunError", message },
          attributes: { "claude_agent.result_subtype": subtype, "claude_agent.num_turns": 3 },
        }),
      ]);
    assert.deepEqual(run("error_max_turns"), [
      { kind: "turn_limit", spanIds: ["claude"], message: "The run hit its framework's turn or step limit before finishing." },
    ]);
    // Other error subtypes are not a limit, whatever the error says; nor is a value that is not text.
    assert.deepEqual(run("error_during_execution"), []);
    assert.deepEqual(run("error_max_budget_usd"), []);
    assert.deepEqual(run(["error_max_turns"]), []);
    // The attribute on a span that did not fail is no limit either.
    const ok = span({ kind: "agent", name: "claude-agent", at: 1, attributes: { "claude_agent.result_subtype": "error_max_turns" } });
    assert.deepEqual(traceSignals([root(), ok]), []);
    assert.equal(signalFacts({ kind: "agent", attributes: { "claude_agent.result_subtype": "error_max_turns" } }).turnLimitReported, true);
    assert.equal(signalFacts({ kind: "agent" }).turnLimitReported, false);
  });

  test("malformed_tool_arguments: tool-call arguments in an llm output, or a tool's JSON-looking input, that do not parse", () => {
    const call = (args: string) => ({ role: "assistant", tool_calls: [{ id: "c", type: "function", function: { name: "get_weather", arguments: args } }] });
    const spans = [
      root(),
      span({ id: "m1", kind: "llm", at: 1, input: messages("a"), output: call('{"city": "Os') }),
      span({ id: "ok1", kind: "llm", at: 3, input: messages("b"), output: call('{"city":"Oslo"}') }),
      span({ id: "m2", kind: "llm", at: 5, input: messages("c"), output: [{ type: "function_call", call_id: "c", name: "f", arguments: "{city: Oslo}" }] }),
      span({ id: "m3", kind: "llm", at: 7, input: messages("d"), output: [{ role: "assistant", parts: [{ type: "tool_call", id: "c", name: "f", arguments: "Oslo" }] }] }),
      span({ id: "m4", at: 9, input: '{"city": "Oslo",}' }),
      span({ id: "ok2", at: 11, input: '{"city": "Oslo"}' }),
    ];
    assert.deepEqual(traceSignals(spans), [
      { kind: "malformed_tool_arguments", spanIds: ["m1", "m2", "m3", "m4"], message: "4 tool calls have arguments that are not valid JSON." },
    ]);
  });

  test("signals are ordered by when their first span started", () => {
    const spans = [
      root(),
      span({ kind: "llm", at: 50, input: messages("x"), error: { type: "RateLimitError", message: "429" } }),
      span({ id: "bad", kind: "llm", at: 10, input: messages("y"), output: { tool_calls: [{ function: { arguments: "{" } }] } }),
    ];
    assert.deepEqual(traceSignals(spans).map((signal) => signal.kind), ["malformed_tool_arguments", "provider_error"]);
  });
});
