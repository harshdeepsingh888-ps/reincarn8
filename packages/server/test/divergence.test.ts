import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { classifyDivergence, toolCallsOf, type DivergenceSide } from "../src/modules/tracing/divergence";
import type { JsonValue } from "../src/shared/json";

const chat = (content: string | null, calls: Array<[string, string]> = []): JsonValue => ({
  role: "assistant",
  content,
  ...(calls.length === 0
    ? {}
    : { tool_calls: calls.map(([name, args], index) => ({ id: `call_${index}`, type: "function", function: { name, arguments: args } })) }),
});

const llm = (output: JsonValue | undefined, status: "ok" | "error" = "ok"): DivergenceSide => ({
  name: "chat",
  kind: "llm",
  status,
  errorType: null,
  toolCalls: toolCallsOf(output),
});
const tool = (name = "get_weather", status: "ok" | "error" = "ok", errorType: string | null = status === "error" ? "TimeoutError" : null): DivergenceSide => ({
  name,
  kind: "tool",
  status,
  errorType,
  toolCalls: null,
});

describe("toolCallsOf", () => {
  test("reads OpenAI Chat, legacy function_call, Anthropic, Responses and GenAI tool calls", () => {
    assert.deepEqual(toolCallsOf(chat(null, [["get_weather", '{"city": "Oslo"}']])), [{ name: "get_weather", arguments: '{"city":"Oslo"}' }]);
    assert.deepEqual(toolCallsOf({ role: "assistant", function_call: { name: "f", arguments: "{}" } }), [{ name: "f", arguments: "{}" }]);
    assert.deepEqual(
      toolCallsOf({ content: [{ type: "text", text: "Let me check." }, { type: "tool_use", id: "t", name: "get_weather", input: { city: "Oslo" } }] }),
      [{ name: "get_weather", arguments: '{"city":"Oslo"}' }],
    );
    assert.deepEqual(toolCallsOf([{ type: "function_call", call_id: "c", name: "f", arguments: '{"b":1,"a":2}' }]), [{ name: "f", arguments: '{"a":2,"b":1}' }]);
    assert.deepEqual(
      toolCallsOf([{ role: "assistant", parts: [{ type: "tool_call", id: "c", name: "f", arguments: { x: [1, 2] } }] }]),
      [{ name: "f", arguments: '{"x":[1,2]}' }],
    );
  });

  test("no calls is an empty list; an output not recorded or truncated is unknown", () => {
    assert.deepEqual(toolCallsOf(chat("Sunny.")), []);
    assert.deepEqual(toolCallsOf("plain text"), []);
    assert.equal(toolCallsOf(undefined), null);
    assert.equal(toolCallsOf({ "reincarn8.truncated": true, limitBytes: 10, preview: "{…" }), null);
  });
});

describe("classifyDivergence", () => {
  test("wording: other text, same tool calls, even with arguments in another key order and spacing", () => {
    const base = llm(chat("Let me check the weather.", [["get_weather", '{"city":"Oslo","days":2}']]));
    const head = llm(chat("Checking the forecast now.", [["get_weather", '{ "days": 2,\n  "city": "Oslo" }']]));
    assert.equal(classifyDivergence("changed", base, head, ["output"]), "wording");
    assert.equal(classifyDivergence("changed", llm(chat("Sunny.")), llm(chat("It is sunny.")), ["output"]), "wording");
    // Parallel calls that come back in another order.
    assert.equal(
      classifyDivergence("changed", llm(chat(null, [["a", "{}"], ["b", "{}"]])), llm(chat(null, [["b", "{}"], ["a", "{}"]])), ["output"]),
      "wording",
    );
  });

  test("wording: a tool with the same input and another output; both sides failing with another message", () => {
    assert.equal(classifyDivergence("changed", tool(), tool(), ["output"]), "wording");
    assert.equal(classifyDivergence("changed", tool("t", "error"), tool("t", "error"), ["error"]), "wording");
    assert.equal(classifyDivergence("changed", { ...tool("agent"), kind: "agent" }, { ...tool("agent"), kind: "agent" }, ["input", "output"]), "wording");
  });

  test("arguments: the same tool called with other arguments, by an llm or as a tool span", () => {
    assert.equal(
      classifyDivergence("changed", llm(chat(null, [["get_weather", '{"city":"Oslo"}']])), llm(chat(null, [["get_weather", '{"city":"Bergen"}']])), ["output"]),
      "arguments",
    );
    assert.equal(classifyDivergence("changed", tool(), tool(), ["input", "output"]), "arguments");
  });

  test("path: another tool, calls where there were none (or the reverse), another name or kind, a missing or extra span", () => {
    assert.equal(classifyDivergence("changed", llm(chat(null, [["get_weather", "{}"]])), llm(chat(null, [["search", "{}"]])), ["output"]), "path");
    assert.equal(classifyDivergence("changed", llm(chat("Sunny.")), llm(chat(null, [["get_weather", "{}"]])), ["output"]), "path");
    assert.equal(classifyDivergence("changed", llm(chat(null, [["a", "{}"]])), llm(chat(null, [["a", "{}"], ["a", "{}"]])), ["output"]), "path");
    assert.equal(classifyDivergence("changed", tool("get_weather"), tool("get_forecast"), ["name"]), "path");
    assert.equal(classifyDivergence("changed", tool(), { ...tool(), kind: "retrieval" }, []), "path");
    assert.equal(classifyDivergence("added", undefined, tool(), []), "path");
    assert.equal(classifyDivergence("removed", tool(), undefined, []), "path");
  });

  test("status beats everything; rows that do not differ have no class", () => {
    assert.equal(classifyDivergence("changed", tool("a"), tool("b", "error"), ["name", "status", "error"]), "status");
    assert.equal(classifyDivergence("same", tool(), tool(), []), null);
    assert.equal(classifyDivergence("cached", tool(), tool(), []), null);
    assert.equal(classifyDivergence("skipped", tool(), undefined, []), null);
  });

  test("arguments: another model, with the same tool calls or none; a path change still wins", () => {
    const same = chat(null, [["get_weather", '{"city":"Pune"}']]);
    assert.equal(classifyDivergence("changed", llm(same), llm(same), ["model"]), "arguments");
    assert.equal(classifyDivergence("changed", llm(chat("Sunny.")), llm(chat("It is sunny.")), ["output", "model"]), "arguments");
    assert.equal(classifyDivergence("changed", llm(undefined), llm(undefined), ["model"]), "arguments");
    assert.equal(classifyDivergence("changed", llm(chat("Sunny.")), llm(same), ["output", "model"]), "path");
  });

  test("both sides failing: another error type is status, only another message is wording", () => {
    assert.equal(classifyDivergence("changed", tool("t", "error", "TimeoutError"), tool("t", "error", "RateLimitError"), ["error"]), "status");
    assert.equal(classifyDivergence("changed", tool("t", "error", "TimeoutError"), tool("t", "error", null), ["error"]), "status");
    assert.equal(classifyDivergence("changed", tool("t", "error", "TimeoutError"), tool("t", "error", "TimeoutError"), ["error"]), "wording");
  });

  test("an llm output that is unknown on one side cannot tell its tool calls apart: wording", () => {
    assert.equal(classifyDivergence("changed", llm(undefined), llm(chat(null, [["f", "{}"]])), ["input"]), "wording");
  });
});
