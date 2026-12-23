import assert from "node:assert/strict";
import test from "node:test";

import { validateCassette } from "../src/replay/cassette";
import type { Cassette } from "../src/replay/types";
import { describeError } from "../src/serialize";
import type { Reincarn8 } from "../src/types";
import { toCassette } from "./helpers/cassette";
import { createTestTrace } from "./helpers/test-trace";

/** What openai's and anthropic's APIError carry: a numeric HTTP status. */
class APIError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// LangChain.js's AsyncCaller, as @langchain/core 1.5.7 decides (utils/async_caller.js):
// these statuses, or the retryable mark set to false, are thrown at once; any other error is retried.
const NON_RETRYABLE = [400, 401, 402, 403, 404, 405, 406, 407, 409, 413];
async function langchainCall<T>(fn: () => Promise<T>, retries = 6): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      const record = error as Record<PropertyKey, unknown>;
      const final =
        record[Symbol.for("langchain.errors.retryable")] === false ||
        NON_RETRYABLE.includes(record.status as number) ||
        attempt >= retries;
      if (final) throw error;
    }
  }
}

/** An agent whose model call fails with `status` on the first attempt, through LangChain's retries. */
function agent(at: Reincarn8, status: number) {
  let attempts = 0;
  const model = at.wrap(
    async (prompt: string) => {
      attempts += 1;
      if (attempts === 1) throw new APIError(status, `${status} from the API`);
      return `answer to ${prompt}`;
    },
    { name: "chat", kind: "llm" },
  );
  const run = () =>
    at.trace("agent", async () => {
      try {
        return await langchainCall(() => model("question"));
      } catch (error) {
        return { failed: (error as { status?: unknown }).status ?? "no status" };
      }
    });
  return { run, attempts: () => attempts };
}

async function record(status: number): Promise<{ cassette: Cassette; value: unknown }> {
  const recorder = createTestTrace();
  const value = await agent(recorder.at, status).run();
  return { cassette: toCassette(await recorder.sent()), value };
}

function chatSpans(cassette: Cassette) {
  return cassette.spans.filter((span) => span.name === "chat");
}

test("describeError keeps an HTTP status, and only an integer from 100 to 599", () => {
  assert.equal(describeError(new APIError(400, "bad")).status, 400);
  for (const status of [99, 600, 400.5, "400", true, null, Number.NaN]) {
    const error = Object.assign(new Error("x"), { status });
    assert.equal("status" in describeError(error), false, String(status));
  }
  assert.equal("status" in describeError(new Error("plain")), false);
});

test("a recorded 400 replays with its status, so LangChain does not retry it", async () => {
  const source = await record(400);
  assert.deepEqual(source.value, { failed: 400 });
  const [failed] = chatSpans(source.cassette);
  assert.equal(chatSpans(source.cassette).length, 1);
  assert.equal(failed?.error?.status, 400);

  const { at } = createTestTrace();
  const replayed = agent(at, 400);
  const result = await at.replay({ cassette: source.cassette }, () => replayed.run());
  assert.ok(result.outcome.ok);
  assert.deepEqual(result.outcome.value, { failed: 400 });
  assert.equal(replayed.attempts(), 0);
  assert.deepEqual(result.divergences, []);
});

test("a recorded 429 is still retried when served, as it was live", async () => {
  const source = await record(429);
  assert.equal(source.value, "answer to question");
  assert.deepEqual(chatSpans(source.cassette).map((span) => span.error?.status), [429, undefined]);

  const { at } = createTestTrace();
  const replayed = agent(at, 429);
  const result = await at.replay({ cassette: source.cassette }, () => replayed.run());
  assert.ok(result.outcome.ok);
  assert.equal(result.outcome.value, "answer to question");
  assert.equal(replayed.attempts(), 0);
  assert.deepEqual(result.divergences, []);
});

test("a cassette without a status replays as before: the served error has none", async () => {
  const source = await record(400);
  const old: Cassette = {
    ...source.cassette,
    spans: source.cassette.spans.map(({ error, ...span }) => {
      if (error === undefined) return span;
      const { status: _status, ...rest } = error;
      return { ...span, error: rest };
    }),
  };
  const { at } = createTestTrace();
  const replayed = agent(at, 400);
  const result = await at.replay({ cassette: old, onDivergence: "live" }, () => replayed.run());
  // Without its status LangChain retries the served error, and the retry has no recorded counterpart.
  assert.ok(result.divergences.length > 0);
  assert.ok(replayed.attempts() > 0);
});

test("the cassette parser keeps a valid status and drops anything else", async () => {
  const { cassette } = await record(400);
  const withStatus = (status: unknown) => {
    const raw = JSON.parse(JSON.stringify(cassette)) as { spans: { name: string; error?: Record<string, unknown> }[] };
    for (const span of raw.spans) if (span.error !== undefined) span.error.status = status;
    return chatSpans(validateCassette(raw))[0]?.error;
  };
  assert.equal(withStatus(400)?.status, 400);
  for (const status of [99, 600, 400.5, "400", null]) {
    const error = withStatus(status);
    assert.equal(error?.message, "400 from the API");
    assert.equal(error !== undefined && "status" in error, false, String(status));
  }
});
