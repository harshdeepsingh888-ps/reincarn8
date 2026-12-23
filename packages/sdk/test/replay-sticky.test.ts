import assert from "node:assert/strict";
import test from "node:test";

import {
  REPLAY_BLOCKED_REASON_ATTRIBUTE,
  REPLAY_DIVERGENCE_ATTRIBUTE,
  REPLAY_MODE_ATTRIBUTE,
} from "../src/attributes";
import { ReplayBlockedError, ReplayDivergenceError } from "../src/index";
import type { CassetteSpan, ReplayOptions, ReplayResult } from "../src/replay/types";
import type { ExportedSpan, Reincarn8 } from "../src/types";
import { toCassette } from "./helpers/cassette";
import { createTestTrace } from "./helpers/test-trace";

/**
 * Once a replay has thrown a divergence, every later model, tool or
 * retrieval call of it throws the same divergence and does not run: a
 * retry (a framework's, such as CrewAI's task retry, or the user's) would
 * otherwise be matched to the next recorded call, could start the replay
 * point and run live from there, and the replay would end as a success.
 */

/** plan (llm), get_weather (tool), answer (llm), retried up to `attempts` times on any error. */
function retryingAgent(at: Reincarn8, plan: string, attempts = 3) {
  const calls = { chat: 0, weather: 0 };
  const errors: unknown[] = [];
  const chat = at.wrap(
    async (prompt: string) => {
      calls.chat += 1;
      return prompt.startsWith("answer: ") ? `It is ${prompt.slice("answer: ".length)}` : "call get_weather";
    },
    { name: "chat", kind: "llm" },
  );
  const getWeather = at.wrap(
    async (city: string) => {
      calls.weather += 1;
      return `${city}: sunny`;
    },
    { name: "get_weather", kind: "tool" },
  );
  const once = async () => {
    await chat(plan);
    const weather = await getWeather("Paris");
    return chat(`answer: ${weather}`);
  };
  const run = () =>
    at.trace("agent", async () => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await once();
        } catch (error) {
          errors.push(error);
          if (attempt >= attempts) {
            throw error;
          }
        }
      }
    });
  return { run, calls, errors, chat, getWeather };
}

async function recorded() {
  const recorder = createTestTrace();
  await retryingAgent(recorder.at, "plan: Paris").run();
  const cassette = toCassette(await recorder.sent());
  const [plan, answer] = cassette.spans.filter((span) => span.name === "chat") as [CassetteSpan, CassetteSpan];
  return { cassette, plan, answer };
}

function replaySpans(spans: readonly ExportedSpan[], result: ReplayResult<unknown>): ExportedSpan[] {
  return spans.filter((span) => span.traceId === result.traceId).sort((a, b) => a.sequence - b.sequence);
}

function divergenceErrors(errors: readonly unknown[]): ReplayDivergenceError[] {
  return errors.map((error) => {
    assert.ok(error instanceof ReplayDivergenceError, `expected a ReplayDivergenceError, got ${String(error)}`);
    return error;
  });
}

test("a retry after a divergence before the replay point does not start the point and run live", async () => {
  const source = await recorded();
  const { at, sent } = createTestTrace();
  const agent = retryingAgent(at, "plan: Oslo");

  const result = await at.replay(
    { cassette: source.cassette, fromSpanId: source.answer.spanId, liveTools: ["get_weather"] },
    () => agent.run(),
  );

  // Before: the retry's plan call was matched to the answer (the replay
  // point), ran live, and so did everything after it.
  assert.equal(result.outcome.ok, false);
  assert.deepEqual(agent.calls, { chat: 0, weather: 0 });
  assert.equal(result.reachedReplayPoint, false);

  const [first, ...later] = divergenceErrors(agent.errors);
  assert.ok(first && later.length === 2);
  assert.equal(first.divergence.kind, "input_mismatch");
  assert.equal(first.divergence.sourceSpanId, source.plan.spanId);
  for (const error of later) {
    assert.equal(error.divergence, first.divergence, "the first divergence, as it is");
    assert.equal(
      error.message,
      `llm "chat" was not run: the replay already diverged at llm "chat" (${source.plan.spanId})`,
    );
  }
  assert.ok(!result.outcome.ok && result.outcome.error === later[1]);

  // One divergence that happened; the rest is what was never reached.
  assert.deepEqual(
    result.divergences.map((divergence) => [divergence.kind, divergence.name]),
    [
      ["input_mismatch", "chat"],
      ["missing_call", "get_weather"],
      ["replay_point_not_reached", "chat"],
    ],
  );
  // Every model and tool call after the divergence counts as blocked; the
  // root agent span ran.
  assert.deepEqual(
    result.steps.map((step) => [step.kind, step.mode, step.sourceSpanId === null]),
    [
      ["agent", "live", false],
      ["llm", "blocked", false],
      ["llm", "blocked", true],
      ["llm", "blocked", true],
    ],
  );
  assert.equal(result.calls.blocked, 3);

  const chats = replaySpans(await sent(), result).filter((span) => span.name === "chat");
  assert.equal(chats.length, 3);
  assert.equal(chats[0]?.attributes?.[REPLAY_DIVERGENCE_ATTRIBUTE], "input_mismatch");
  assert.equal(chats[0]?.attributes?.[REPLAY_BLOCKED_REASON_ATTRIBUTE], undefined);
  for (const span of chats.slice(1)) {
    assert.equal(span.attributes?.[REPLAY_MODE_ATTRIBUTE], "blocked");
    assert.equal(span.attributes?.[REPLAY_BLOCKED_REASON_ATTRIBUTE], "after_divergence");
    assert.equal(span.attributes?.[REPLAY_DIVERGENCE_ATTRIBUTE], undefined, "not a divergence of its own");
    assert.equal(span.error?.type, "ReplayDivergenceError");
    assert.match(span.error?.message ?? "", /was not run: the replay already diverged/);
  }
});

test("in a full replay, retries throw the first divergence and are not matched to later recordings", async () => {
  const source = await recorded();
  const { at } = createTestTrace();
  const agent = retryingAgent(at, "plan: Oslo");

  const result = await at.replay({ cassette: source.cassette }, () => agent.run());

  const [first, ...later] = divergenceErrors(agent.errors);
  assert.ok(first && later.length === 2);
  for (const error of later) assert.equal(error.divergence, first.divergence);
  assert.deepEqual(agent.calls, { chat: 0, weather: 0 });
  // Before, each retry was matched to the next recording and added an
  // input_mismatch, then an unexpected_call, of its own.
  assert.deepEqual(
    result.divergences.filter((divergence) => divergence.kind !== "missing_call").map((divergence) => divergence.kind),
    ["input_mismatch"],
  );
  assert.ok(!result.outcome.ok && result.outcome.error === later[1]);
});

test("after a divergence, a call equal to a later recording is not served; agent and function spans still run", async () => {
  const source = await recorded();
  const { at } = createTestTrace();
  const agent = retryingAgent(at, "plan: Oslo");
  let stepRan = false;
  const caught: unknown[] = [];

  const result = await at.replay({ cassette: source.cassette }, () =>
    at.trace("agent", async () => {
      await agent.chat("plan: Oslo").catch((error: unknown) => caught.push(error));
      // Equal to the recorded tool call and answer: served before, not now.
      await agent.getWeather("Paris").catch((error: unknown) => caught.push(error));
      await at.span("summarize", { kind: "function" }, async () => {
        stepRan = true;
        await agent.chat("answer: Paris: sunny").catch((error: unknown) => caught.push(error));
      });
      await at.span("notes", { kind: "retrieval" }, () => "notes").catch((error: unknown) => caught.push(error));
      return "done";
    }),
  );

  assert.deepEqual(result.outcome, { ok: true, value: "done" });
  assert.equal(stepRan, true);
  assert.deepEqual(agent.calls, { chat: 0, weather: 0 });
  const [first, ...later] = divergenceErrors(caught);
  assert.ok(first && later.length === 3);
  assert.deepEqual(
    later.map((error) => error.message.split(" was not run")[0]),
    ['tool "get_weather"', 'llm "chat"', 'retrieval "notes"'],
  );
  assert.equal(result.calls.cached, 0);
  assert.deepEqual(
    result.steps.map((step) => [step.kind, step.name, step.mode]),
    [
      ["agent", "agent", "live"],
      ["llm", "chat", "blocked"],
      ["tool", "get_weather", "blocked"],
      ["function", "summarize", "live"],
      ["llm", "chat", "blocked"],
      ["retrieval", "notes", "blocked"],
    ],
  );
});

test('onDivergence "live" is not sticky: a diverging call and the calls after it run live', async () => {
  const source = await recorded();
  const { at } = createTestTrace();
  const agent = retryingAgent(at, "plan: Oslo");
  const options: ReplayOptions = { cassette: source.cassette, onDivergence: "live", liveTools: ["get_weather"] };

  const result = await at.replay(options, () => agent.run());

  assert.deepEqual(result.outcome, { ok: true, value: "It is Paris: sunny" });
  assert.deepEqual(agent.errors, []);
  assert.ok(agent.calls.chat >= 1);
  assert.equal(result.calls.blocked, 0);
});

test("a blocked tool is not sticky: the model calls after it run as before", async () => {
  const source = await recorded();
  const { at, sent } = createTestTrace();
  const agent = retryingAgent(at, "plan: Paris");
  const caught: unknown[] = [];

  // From the plan call: the tool after it has a new input and is not in liveTools.
  const result = await at.replay({ cassette: source.cassette, fromSpanId: source.plan.spanId }, () =>
    at.trace("agent", async () => {
      await agent.chat("plan: Paris");
      const weather = await agent.getWeather("Oslo").catch((error: unknown) => {
        caught.push(error);
        return "unknown";
      });
      return agent.chat(`answer: ${weather}`);
    }),
  );

  assert.equal(caught.length, 1);
  assert.ok(caught[0] instanceof ReplayBlockedError);
  assert.deepEqual(result.outcome, { ok: true, value: "It is unknown" });
  assert.deepEqual(agent.calls, { chat: 2, weather: 0 });
  const spans = replaySpans(await sent(), result);
  assert.ok(spans.every((span) => span.attributes?.[REPLAY_BLOCKED_REASON_ATTRIBUTE] === undefined));
});

test("the error thrown after a divergence is not retryable, for every framework's check", async () => {
  const source = await recorded();
  const { at } = createTestTrace();
  const agent = retryingAgent(at, "plan: Oslo", 2);

  await at.replay({ cassette: source.cassette }, () => agent.run());

  const [, after] = divergenceErrors(agent.errors);
  assert.ok(after);
  assert.equal((after as unknown as { isRetryable: unknown }).isRetryable, false);
  assert.equal((after as unknown as Record<symbol, unknown>)[Symbol.for("langchain.errors.retryable")], false);
});
