import assert from "node:assert/strict";
import test, { describe } from "node:test";

import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";

import { isReplayedError, wrapAnthropic, wrapOpenAI } from "../src/index";
import { servedProviderError } from "../src/llm/served-errors";
import { replayedError } from "../src/replay/session";
import type { CassetteSpan } from "../src/replay/types";
import type { ExportedSpan, Reincarn8 } from "../src/types";
import { toCassette } from "./helpers/cassette";
import { createTestTrace } from "./helpers/test-trace";

/**
 * A served llm call that failed in the recording rejects with the wrapped
 * client's own error class (RateLimitError, OverloadedError,
 * APIConnectionError), with the recorded message and status, and the
 * replay's span records the error as the recording had it. Real openai and
 * @anthropic-ai/sdk clients, on a fake fetch; the replay has no network.
 */

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** A failed reply: an HTTP error status, or (undefined) a fetch that fails. */
function failing(status: number | undefined): Fetch {
  return async () => {
    if (status === undefined) {
      throw new TypeError("fetch failed");
    }
    return new Response(JSON.stringify({ error: { message: "the call failed", type: "error" } }), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
}

type Provider = "openai" | "anthropic";

function call(provider: Provider, fetch: Fetch, at: Reincarn8): () => Promise<unknown> {
  if (provider === "openai") {
    const client = wrapOpenAI(new OpenAI({ apiKey: "sk-test", baseURL: "http://openai.test/v1", fetch, maxRetries: 0 }), {
      reincarn8: at,
    });
    return () => client.chat.completions.create({ model: "gpt-4o-mini", messages: [{ role: "user", content: "Hi" }] });
  }
  const client = wrapAnthropic(
    new Anthropic({ apiKey: "sk-ant-test", baseURL: "http://anthropic.test", fetch, maxRetries: 0 }),
    { reincarn8: at },
  );
  return () =>
    client.messages.create({ model: "claude-sonnet-4-5", max_tokens: 64, messages: [{ role: "user", content: "Hi" }] });
}

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("the call did not fail");
}

/**
 * Records a call that fails, then replays the trace fully with a client
 * that has no network: the live and served errors, the recorded llm span
 * and the replay's llm span, and how many requests the replay made.
 */
async function recordAndReplayFailure(
  provider: Provider,
  status: number | undefined,
): Promise<{ live: unknown; served: unknown; recorded: CassetteSpan; replayed: ExportedSpan; requests: number }> {
  const recorder = createTestTrace();
  const recording = call(provider, failing(status), recorder.at);
  const live = await recorder.at.trace("agent", async () => caught(recording));
  const cassette = toCassette(await recorder.sent());

  let requests = 0;
  const offline: Fetch = async () => {
    requests += 1;
    throw new Error("a replayed call must not reach the network");
  };
  const replayer = createTestTrace();
  const replaying = call(provider, offline, replayer.at);
  const result = await replayer.at.replay({ cassette }, () => replayer.at.trace("agent", async () => caught(replaying)));
  assert.ok(result.outcome.ok);
  const spans = (await replayer.sent()).filter((span) => span.traceId === result.traceId);
  return {
    live,
    served: result.outcome.value,
    recorded: cassette.spans.find((span) => span.kind === "llm") as CassetteSpan,
    replayed: spans.find((span) => span.kind === "llm") as ExportedSpan,
    requests,
  };
}

type Constructor = abstract new (...args: never[]) => unknown;

/** The classes of value's prototype chain. */
function classesOf(value: unknown): Constructor[] {
  const classes: Constructor[] = [];
  let prototype: unknown = Object.getPrototypeOf(value);
  while (typeof prototype === "object" && prototype !== null && prototype !== Object.prototype) {
    classes.push((prototype as { constructor: Constructor }).constructor);
    prototype = Object.getPrototypeOf(prototype);
  }
  return classes;
}

const CASES: Array<[Provider, number | undefined, string]> = [
  ["openai", 429, "RateLimitError"],
  ["openai", 500, "InternalServerError"],
  ["openai", 503, "InternalServerError"],
  ["openai", 400, "BadRequestError"],
  ["openai", undefined, "APIConnectionError"],
  ["anthropic", 429, "RateLimitError"],
  ["anthropic", 529, "OverloadedError"],
  ["anthropic", 400, "BadRequestError"],
  ["anthropic", undefined, "APIConnectionError"],
];

describe("a served provider error", () => {
  for (const [provider, status, name] of CASES) {
    test(`${provider} ${status ?? "connection"} is served as ${name}`, async () => {
      const { live, served, recorded, replayed, requests } = await recordAndReplayFailure(provider, status);
      const sdk = (provider === "openai" ? OpenAI : Anthropic) as unknown as Record<string, unknown>;
      assert.ok(live instanceof Error && served instanceof Error);
      assert.equal(live.constructor, sdk[name]);
      for (const cls of classesOf(live)) {
        assert.ok(served instanceof cls, cls.name);
      }
      assert.ok(served instanceof (sdk.APIError as Constructor));
      assert.equal(served.message, live.message);
      assert.equal(Reflect.get(served, "status"), Reflect.get(live, "status"));
      assert.equal(requests, 0);
      assert.ok(isReplayedError(served));
      assert.equal(served.recordedType, recorded.error?.type);
      assert.equal(Object.keys(served).includes("reincarn8Replayed"), false);
      // The replay's span records the error as the recording had it.
      assert.equal(replayed.error?.type, recorded.error?.type);
      assert.equal(replayed.error?.message, recorded.error?.message);
      assert.equal(replayed.error?.status, recorded.error?.status);
    });
  }

  test("catch (error instanceof RateLimitError) takes the served error", async () => {
    const { served } = await recordAndReplayFailure("openai", 429);
    assert.ok(served instanceof OpenAI.RateLimitError);
  });
});

describe("served errors without a class to build", () => {
  const client = new OpenAI({ apiKey: "sk-test", baseURL: "http://openai.test/v1", maxRetries: 0 });

  test("an unknown type with a status takes the client's class for the status, under the recorded type", () => {
    const recorded = { type: "WrappedError", message: "429 slow down", status: 429 };
    const served = servedProviderError(client, replayedError(recorded), recorded);
    assert.ok(served instanceof OpenAI.RateLimitError);
    assert.ok(served instanceof Error && served.message === "429 slow down");
    assert.equal(served.name, "WrappedError");
  });

  for (const recorded of [
    { type: "WrappedError", message: "no status" },
    { type: "toString", message: "not an error class" },
    { type: "OpenAIError", message: "the SDK's base: no API error" },
    { type: "RateLimitError", message: "a status class, no status recorded" },
    { message: "no type" },
  ]) {
    test(`${JSON.stringify(recorded)} keeps the recorded error`, () => {
      const error = replayedError(recorded);
      assert.equal(servedProviderError(client, error, recorded), error);
    });
  }

  test("no client, or an error that is no recorded one, is returned as is", () => {
    const recorded = { type: "RateLimitError", message: "slow down", status: 429 };
    const error = replayedError(recorded);
    assert.equal(servedProviderError(undefined, error, recorded), error);
    const refused = new Error("replay refused");
    assert.equal(servedProviderError(client, refused, recorded), refused);
  });

  test("isReplayedError holds for a plain replayed error, and not for another", () => {
    const error = replayedError({ type: "TypeError", message: "boom" });
    assert.ok(isReplayedError(error));
    assert.equal(error.recordedType, "TypeError");
    assert.equal(isReplayedError(new Error("boom")), false);
    assert.equal(isReplayedError({ reincarn8Replayed: true }), false);
  });
});
