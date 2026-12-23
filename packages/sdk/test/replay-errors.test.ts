import assert from "node:assert/strict";
import test from "node:test";

import { ReplayBlockedError, ReplayDivergenceError, ReplaySetupError } from "../src/index";

const RETRYABLE = Symbol.for("langchain.errors.retryable");

const errors = (): Error[] => [
  new ReplaySetupError("not_replayable", "cannot replay", ["span-1"]),
  new ReplayDivergenceError({ message: "llm differs" } as ConstructorParameters<typeof ReplayDivergenceError>[0]),
  new ReplayBlockedError("get_weather"),
];

test("replay errors are marked so LangChain.js does not retry them", () => {
  for (const error of errors()) {
    assert.equal((error as unknown as Record<symbol, unknown>)[RETRYABLE], false, error.name);
  }
});

test("the mark is not enumerable: JSON and the error's own keys are unchanged", () => {
  for (const error of errors()) {
    const descriptor = Object.getOwnPropertyDescriptor(error, RETRYABLE);
    assert.ok(descriptor, error.name);
    assert.equal(descriptor.enumerable, false);
    assert.ok(!Object.keys(error).some((key) => key.includes("retryable")));
    assert.ok(!JSON.stringify(error).includes("retryable"));
    assert.deepEqual({ ...error }[RETRYABLE as never], undefined);
  }
});

test("as LangChain.js's default failed-attempt handler reads it, a replay error is not retried", () => {
  // @langchain/core 1.5.7, utils/async_caller.js: getRetryable(error) === false rethrows at once.
  const getRetryable = (error: unknown): unknown =>
    error && typeof error === "object" ? (error as Record<symbol, unknown>)[RETRYABLE] : undefined;
  for (const error of errors()) assert.equal(getRetryable(error), false);
  assert.equal(getRetryable(new Error("other")), undefined);
});

test("replay errors say isRetryable false, not enumerable, as Mastra and the AI SDK read it", () => {
  for (const error of errors()) {
    assert.equal((error as { isRetryable?: unknown }).isRetryable, false, error.name);
    assert.equal(Object.getOwnPropertyDescriptor(error, "isRetryable")?.enumerable, false);
    assert.ok(!Object.keys(error).includes("isRetryable"));
    assert.ok(!JSON.stringify(error).includes("isRetryable"));
  }
});

test("a p-retry-style loop with Mastra's retry check does not retry a replay error", async () => {
  // @mastra/core 1.91.0, stream/aisdk/v5/execute.ts: isRetryableModelError
  // respects a boolean isRetryable, and treats any other error as retryable.
  const isRetryableModelError = (error: unknown): boolean => {
    const flag = error !== null && typeof error === "object" ? (error as { isRetryable?: unknown }).isRetryable : undefined;
    return typeof flag === "boolean" ? flag : true;
  };
  const withRetries = async (attempt: () => Promise<unknown>, retries: number): Promise<{ attempts: number; error: unknown }> => {
    let attempts = 0;
    for (;;) {
      attempts += 1;
      try {
        await attempt();
        return { attempts, error: undefined };
      } catch (error) {
        if (attempts > retries || !isRetryableModelError(error)) {
          return { attempts, error };
        }
      }
    }
  };

  for (const error of errors()) {
    const outcome = await withRetries(() => Promise.reject(error), 2);
    assert.equal(outcome.attempts, 1, error.name);
    assert.equal(outcome.error, error);
  }
  // Another error is retried, as Mastra would.
  assert.equal((await withRetries(() => Promise.reject(new Error("socket hang up")), 2)).attempts, 3);
});
