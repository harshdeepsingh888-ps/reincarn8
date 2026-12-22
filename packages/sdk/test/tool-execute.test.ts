import assert from "node:assert/strict";
import test from "node:test";

import { ReplayBlockedError, traceToolExecute } from "../src/index";
import type { Reincarn8 } from "../src/types";
import { createTestTrace, only } from "./helpers/test-trace";

/**
 * How the OpenAI Agents SDK calls a function tool (agents-core 0.25.0,
 * src/tool.ts, _invoke): execute(parsed, runContext, details), with the
 * parsed JSON input first. A fake of that caller, so no install is needed.
 */
interface RunContext {
  context: { userId: string };
  usage: { requests: number };
}
interface ToolCallDetails {
  toolCall: { callId: string; name: string; arguments: string };
  signal: AbortSignal;
}
type Execute = (input: { city: string }, runContext?: RunContext, details?: ToolCallDetails) => unknown;

/** What the last invoke passed after the input, to check execute got the same objects. */
const last: { runContext?: RunContext; details?: ToolCallDetails } = {};

function invoke(execute: Execute, city: string, callId = `call_${city}`): Promise<unknown> {
  const runContext: RunContext = { context: { userId: "u1" }, usage: { requests: 1 } };
  const details: ToolCallDetails = {
    toolCall: { callId, name: "get_weather", arguments: JSON.stringify({ city }) },
    signal: new AbortController().signal,
  };
  const parsed = JSON.parse(details.toolCall.arguments) as { city: string };
  last.runContext = runContext;
  last.details = details;
  return Promise.resolve(execute(parsed, runContext, details));
}

function weather(calls: Array<{ input: unknown; runContext: unknown; details: unknown; self: unknown }>) {
  return async function (this: unknown, input: { city: string }, runContext?: RunContext, details?: ToolCallDetails) {
    calls.push({ input, runContext, details, self: this });
    if (input.city === "Atlantis") {
      throw new Error("no such city: Atlantis");
    }
    return `${input.city}: 14°C, rain`;
  };
}

test("only the tool's input is recorded; the run context and details reach execute untouched", async () => {
  const { at, sent } = createTestTrace();
  const calls: Array<{ input: unknown; runContext: unknown; details: unknown; self: unknown }> = [];
  const execute = traceToolExecute("get_weather", weather(calls), { reincarn8: at });
  const result = await at.trace("agent", () => invoke(execute, "Oslo"));
  assert.equal(result, "Oslo: 14°C, rain");
  const span = only(await sent(), "get_weather");
  assert.equal(span.kind, "tool");
  assert.deepEqual(span.input, { city: "Oslo" });
  assert.equal(span.output, "Oslo: 14°C, rain");
  const [call] = calls;
  assert.equal(call?.runContext, last.runContext);
  assert.equal(call?.details, last.details);
  assert.equal(calls.length, 1);
});

test("`this` passes through", async () => {
  const { at } = createTestTrace();
  const calls: Array<{ input: unknown; runContext: unknown; details: unknown; self: unknown }> = [];
  const holder = { execute: traceToolExecute("get_weather", weather(calls), { reincarn8: at }) };
  await at.trace("agent", () => holder.execute({ city: "Oslo" }));
  assert.equal(calls[0]?.self, holder);
});

test("a throw is an error span, and the error still reaches the caller", async () => {
  const { at, sent } = createTestTrace();
  const execute = traceToolExecute("get_weather", weather([]), { reincarn8: at });
  await at.trace("agent", async () => {
    await assert.rejects(invoke(execute, "Atlantis"), /no such city: Atlantis/);
  });
  const span = only(await sent(), "get_weather");
  assert.equal(span.status, "error");
  assert.equal(span.error?.message, "no such city: Atlantis");
});

test("untraced, it only calls execute", async () => {
  const calls: Array<{ input: unknown; runContext: unknown; details: unknown; self: unknown }> = [];
  const notAReincarn8 = {} as unknown as Reincarn8;
  const execute = traceToolExecute("get_weather", weather(calls), { reincarn8: notAReincarn8 });
  assert.equal(await invoke(execute, "Oslo"), "Oslo: 14°C, rain");
  assert.equal(calls.length, 1);
});

test("the name is required", () => {
  assert.throws(() => traceToolExecute("", async () => 1), /name must be a non-empty string/);
});

test("in a replay: served before the point; after it, a new input is blocked unless the tool is in liveTools", async () => {
  const { at } = createTestTrace();
  const calls: Array<{ input: unknown; runContext: unknown; details: unknown; self: unknown }> = [];
  const execute = traceToolExecute("get_weather", weather(calls), { reincarn8: at });
  // The third call's input changes after the recording: a tool after the
  // replay point is blocked only when its input is new.
  let third = "Tromsø";
  const agent = () =>
    at.trace("agent", async () => {
      const results: unknown[] = [];
      for (const city of ["Oslo", "Bergen", third]) {
        try {
          results.push(await invoke(execute, city));
        } catch (error) {
          results.push(error);
        }
      }
      return results;
    });
  const recorded = await at.record(agent);
  assert.ok(recorded.outcome.ok);
  const bergen = recorded.cassette.spans.find((span) => span.kind === "tool" && (span.input as { city: string }).city === "Bergen");
  assert.ok(bergen);

  calls.length = 0;
  third = "Narvik";
  const replayed = await at.replay({ cassette: recorded.cassette, fromSpanId: bergen.spanId }, agent);
  assert.ok(replayed.outcome.ok);
  const [oslo, bergenResult, tromso] = replayed.outcome.value;
  assert.equal(oslo, "Oslo: 14°C, rain"); // Served: execute was not called for it.
  assert.equal(bergenResult, "Bergen: 14°C, rain");
  assert.ok(tromso instanceof ReplayBlockedError);
  assert.deepEqual(calls.map((call) => (call.input as { city: string }).city), ["Bergen"]);
  assert.deepEqual(replayed.steps.filter((step) => step.kind === "tool").map((step) => step.mode), ["cached", "live", "blocked"]);

  calls.length = 0;
  const live = await at.replay({ cassette: recorded.cassette, fromSpanId: bergen.spanId, liveTools: ["get_weather"] }, agent);
  assert.ok(live.outcome.ok);
  assert.equal(live.outcome.value[2], "Narvik: 14°C, rain");
  assert.deepEqual(calls.map((call) => (call.input as { city: string }).city), ["Bergen", "Narvik"]);
  assert.deepEqual(live.steps.filter((step) => step.kind === "tool").map((step) => step.mode), ["cached", "live", "live"]);
});

/**
 * Compile-time: the README's pattern, an unannotated execute inside a
 * generic tool({ parameters, execute }) like the Agents SDK's, still gets
 * its input type from parameters.
 */
interface Schema<P> {
  parse(value: unknown): P;
}
declare function agentsTool<P>(options: {
  name: string;
  parameters: Schema<P>;
  execute: (input: P, runContext?: RunContext, details?: ToolCallDetails) => unknown;
}): { name: string };
type IsString<T> = [T] extends [string] ? ([string] extends [T] ? true : false) : false;
export function readmePatternTypechecks(): void {
  const cityParams: Schema<{ city: string }> = { parse: (value) => value as { city: string } };
  agentsTool({
    name: "get_weather",
    parameters: cityParams,
    execute: traceToolExecute("get_weather", async ({ city }) => {
      const isString: IsString<typeof city> = true;
      return `${city}: ${String(isString)}`;
    }),
  });
}
