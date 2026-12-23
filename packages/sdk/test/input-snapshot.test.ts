import assert from "node:assert/strict";
import test from "node:test";

import { wrapOpenAI } from "../src/index";
import type { CassetteSpan } from "../src/replay/types";
import { serializePayload } from "../src/serialize";
import { createReincarn8With } from "../src/tracer";
import type { Reincarn8, Reincarn8Options } from "../src/types";
import { createFakeOpenAI, FakeStream } from "./helpers/fake-llm";
import { createTestTrace } from "./helpers/test-trace";

/**
 * A span's input is what the function was called with: taken when the call
 * starts, not when the span ends. Agents mutate their arguments all the
 * time (a state object, a messages list appended to inside a step); a
 * recording of the later state would make the replay, which compares the
 * call-time input, diverge on a call it should serve.
 */

function keyless(options: Partial<Reincarn8Options> = {}): Reincarn8 {
  return createReincarn8With({ logger: () => {}, ...options }, { env: {}, onBeforeExit: () => () => {} });
}

function spanNamed(spans: readonly CassetteSpan[], name: string): CassetteSpan {
  const found = spans.find((span) => span.name === name);
  assert.ok(found !== undefined, `no span ${name}`);
  return found;
}

/** The reviewer's repro: a tool that writes into the memo it is given. */
function memoAgent(at: Reincarn8, ran: string[], replay?: "cache" | "rerun") {
  const remember = at.wrap(
    (city: string, memo: Record<string, string>) => {
      ran.push(`remember ${city}`);
      memo.city = city;
      return "ok";
    },
    { name: "remember", kind: "tool", ...(replay === undefined ? {} : { replay }) },
  );
  const plain = at.wrap(
    (city: string, memo: Record<string, string>) => {
      ran.push(`plain ${city}`);
      return `${city} after ${memo.city ?? "nothing"}`;
    },
    { name: "plain", kind: "tool" },
  );
  return () =>
    at.trace("ask", () => {
      const memo: Record<string, string> = {};
      remember("Oslo", memo);
      return plain("Rome", memo);
    });
}

for (const replay of [undefined, "rerun"] as const) {
  test(`a function that mutates its argument records the call-time value, and replays${replay === undefined ? "" : ` (replay: "${replay}")`}`, async () => {
    const at = keyless();
    const ran: string[] = [];
    const recorded = await at.record(memoAgent(at, ran, replay));
    assert.equal(recorded.outcome.ok, true);
    assert.deepEqual(spanNamed(recorded.cassette.spans, "remember").input, ["Oslo", {}]);
    assert.deepEqual(spanNamed(recorded.cassette.spans, "plain").input, ["Rome", { city: "Oslo" }]);

    ran.length = 0;
    const result = await at.replay({ cassette: recorded.cassette }, memoAgent(at, ran, replay));
    if (replay === "rerun") {
      // Run again: it writes into the memo again, so the next call matches and is served.
      assert.deepEqual(result.divergences, []);
      assert.equal(result.outcome.ok, true);
      assert.deepEqual(ran, ["remember Oslo"]);
    } else {
      // Served: remember matches its recorded call-time input (before this fix it did not). Served, it does
      // not write into the memo, so plain really is called with another input than in the recording.
      assert.deepEqual(
        result.divergences.map((divergence) => [divergence.kind, divergence.name]),
        [["input_mismatch", "plain"]],
      );
      assert.equal(result.steps.find((step) => step.name === "remember")?.mode, "cached");
      assert.deepEqual(ran, []);
    }
  });
}

test("a list appended to inside the function is recorded as it was at the call", async () => {
  const at = keyless();
  const step = at.wrap(
    (messages: string[]) => {
      messages.push("assistant: done");
      return messages.length;
    },
    // Run again in a replay: served, it would not append, and the 2nd call would get another list.
    { name: "step", kind: "llm", replay: "rerun" },
  );
  const agent = () =>
    at.trace("agent", () => {
      const messages = ["user: hi"];
      step(messages);
      return step(messages);
    });
  const recorded = await at.record(agent);
  const steps = recorded.cassette.spans.filter((span) => span.name === "step");
  assert.deepEqual(
    steps.map((span) => span.input),
    [[["user: hi"]], [["user: hi", "assistant: done"]]],
  );
  const result = await at.replay({ cassette: recorded.cassette }, agent);
  assert.deepEqual(result.divergences, []);
  assert.equal(result.outcome.ok && result.outcome.value, 3);
});

test("an async tool that mutates its argument across an await records the call-time value", async () => {
  const at = keyless();
  const fetchInto = at.wrap(
    async (state: { city: string; weather?: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      state.weather = "rain";
      state.city = state.city.toUpperCase();
      return state.weather;
    },
    { name: "fetchInto", kind: "tool" },
  );
  const agent = () => at.trace("agent", () => fetchInto({ city: "Oslo" }));
  const recorded = await at.record(agent);
  assert.deepEqual(spanNamed(recorded.cassette.spans, "fetchInto").input, [{ city: "Oslo" }]);
  const result = await at.replay({ cassette: recorded.cassette }, agent);
  assert.deepEqual(result.divergences, []);
  assert.equal(result.outcome.ok && result.outcome.value, "rain");
});

test("a function that throws after mutating its argument records the call-time value", async () => {
  const at = keyless();
  const failing = at.wrap(
    (memo: { tries: number }) => {
      memo.tries += 1;
      throw new Error("timeout");
    },
    { name: "failing", kind: "tool" },
  );
  const recorded = await at.record(() => at.trace("agent", () => failing({ tries: 0 })));
  assert.equal(recorded.outcome.ok, false);
  assert.deepEqual(spanNamed(recorded.cassette.spans, "failing").input, [{ tries: 0 }]);
});

const CHUNKS = [
  { id: "c1", object: "chat.completion.chunk", model: "gpt-test", choices: [{ index: 0, delta: { role: "assistant", content: "Hi" }, finish_reason: null }] },
  { id: "c1", object: "chat.completion.chunk", model: "gpt-test", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
];

test("a streamed LLM call records the messages as they were at the call, before the caller appends to them", async () => {
  const at = keyless();
  const { client } = createFakeOpenAI(() => new FakeStream(CHUNKS));
  const openai = wrapOpenAI(client, { reincarn8: at });
  const agent = () =>
    at.trace("agent", async () => {
      const messages: Array<{ role: string; content: string }> = [{ role: "user", content: "hello" }];
      const stream = (await openai.chat.completions.create({ model: "gpt-test", messages, stream: true })) as AsyncIterable<unknown>;
      // The caller appends to the same list before reading the stream.
      messages.push({ role: "assistant", content: "(streaming)" });
      let count = 0;
      for await (const _chunk of stream) {
        count += 1;
      }
      return count;
    });
  const recorded = await at.record(agent);
  const llm = recorded.cassette.spans.find((span) => span.kind === "llm");
  assert.ok(llm !== undefined);
  assert.deepEqual((llm.input as { messages: unknown }).messages, [{ role: "user", content: "hello" }]);

  const result = await at.replay({ cassette: recorded.cassette }, agent);
  assert.deepEqual(result.divergences, []);
  assert.equal(result.calls.cached, 1);
});

function bigAgent(at: Reincarn8, big: string) {
  const tool = at.wrap(
    (text: string, memo: string[]) => {
      memo.push(text);
      return text.length;
    },
    { name: "big", kind: "tool" },
  );
  return () => at.trace("agent", () => tool(big, []));
}

test("an input over the size limit is cut at the call, keeps today's marker and sha256, and is compared in a replay", async () => {
  const limit = 1024;
  const at = keyless({ maxPayloadBytes: limit });
  // Over the limit, under 8 times it: the marker carries the whole value's sha256.
  const big = "x".repeat(3000);
  const recorded = await at.record(bigAgent(at, big));
  const input = spanNamed(recorded.cassette.spans, "big").input as Record<string, unknown>;
  const expected = serializePayload([big, []], limit);
  assert.equal(expected?.truncated, true);
  // Exactly what serializing the call-time arguments gives: the same marker and sha256 as before this change.
  assert.deepEqual(input, expected?.value);
  assert.equal(typeof input.sha256, "string");

  const same = await at.replay({ cassette: recorded.cassette }, bigAgent(at, big));
  assert.deepEqual(same.divergences, []);
  assert.equal(same.inputsVerified, true);
  assert.equal(same.calls.cached, 1);

  // Another string of the same length: the hashes differ.
  const other = await at.replay({ cassette: recorded.cassette }, bigAgent(at, "y".repeat(3000)));
  assert.deepEqual(
    other.divergences.map((divergence) => [divergence.kind, divergence.name]),
    [["input_mismatch", "big"]],
  );
});

test("an input over 8 times the size limit has no sha256 and is not compared, as before", async () => {
  const limit = 1024;
  const at = keyless({ maxPayloadBytes: limit });
  const big = "x".repeat(10_000);
  const recorded = await at.record(bigAgent(at, big));
  const input = spanNamed(recorded.cassette.spans, "big").input as Record<string, unknown>;
  assert.deepEqual(input, serializePayload([big, []], limit)?.value);
  assert.equal(input.sha256, undefined);
  const result = await at.replay({ cassette: recorded.cassette }, bigAgent(at, "y".repeat(10_000)));
  assert.deepEqual(result.divergences, []);
  assert.equal(result.inputsVerified, false);
});

test("a span that is never exported does not serialize its input", async () => {
  for (const options of [{ enabled: false }, {}] as const) {
    const { at } = createTestTrace(options.enabled === false ? { enabled: false } : { apiKey: "" });
    let reads = 0;
    const input = {
      get city() {
        reads += 1;
        return "Oslo";
      },
    };
    const tool = at.wrap((value: typeof input) => value === input, { name: "tool", kind: "tool" });
    assert.equal(await at.trace("agent", () => tool(input)), true);
    assert.equal(reads, 0);
  }
  // Recording: read once, when the call starts.
  const { at, sent } = createTestTrace();
  let reads = 0;
  let readsAtCall = -1;
  const input = {
    get city() {
      reads += 1;
      return "Oslo";
    },
  };
  const tool = at.wrap((_value: unknown) => {
    readsAtCall = reads;
  }, { name: "tool", kind: "tool" });
  await at.trace("agent", () => tool(input));
  assert.equal(readsAtCall, 1);
  await sent();
  assert.equal(reads, 1);
});

test("a value mutated after setOutput records its state when it was set", async () => {
  const at = keyless();
  const recorded = await at.record(() =>
    at.trace("agent", async () => {
      await at.span("step", { kind: "tool" }, (span) => {
        const result = { status: "draft" };
        span.setOutput(result);
        result.status = "sent";
        return "ignored";
      });
    }),
  );
  assert.deepEqual(spanNamed(recorded.cassette.spans, "step").output, { status: "draft" });
});

test("a root input mutated inside the trace records the call-time value", async () => {
  const at = keyless();
  const state: { turns: string[] } = { turns: ["hi"] };
  const recorded = await at.record(() =>
    at.trace("agent", { input: state }, () => {
      state.turns.push("bye");
    }),
  );
  assert.deepEqual(spanNamed(recorded.cassette.spans, "agent").input, { turns: ["hi"] });
});
