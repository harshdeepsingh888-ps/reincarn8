import assert from "node:assert/strict";
import test from "node:test";

import { isReplayedError, wrapGenAI, type GenAIWrapperOptions } from "../src/index";
import { ReplaySetupError } from "../src/replay/errors";
import type { Reincarn8 } from "../src/types";
import { toCassette } from "./helpers/cassette";
import { collect, genAISkipReason, loadGenAI, recordRun, replayRun } from "./helpers/genai";
import { createTestTrace } from "./helpers/test-trace";

/**
 * wrapGenAI without @google/genai, so these run on every Node the SDK
 * supports: a client that returns plain objects. No live response here is
 * of the client's own class, so every replay in this file is one that has
 * not seen it, as a replay from a cassette file is.
 */

const MODEL = "gemini-2.5-flash";
type Params = { model: string; contents: unknown; config?: Record<string, unknown> };
type Response_ = Record<string, unknown> & {
  text?: string;
  functionCalls?: unknown[];
  candidates?: Array<{ content?: { parts: unknown[] } }>;
};

/** A client that answers every call with `answer`: a response, chunks, or an error to throw. */
function fakeClient(answer: unknown, options: GenAIWrapperOptions = {}) {
  let calls = 0;
  const client = {
    models: {
      generateContent: async (_params: Params): Promise<Response_> => {
        calls += 1;
        if (answer instanceof Error) {
          throw answer;
        }
        return structuredClone(answer) as Response_;
      },
      generateContentStream: async (_params: Params): Promise<AsyncGenerator<Response_>> => {
        calls += 1;
        return (async function* () {
          yield* structuredClone(answer) as Response_[];
        })();
      },
    },
  };
  return Object.assign(wrapGenAI(client, options), { calls: () => calls });
}

const content = (...parts: unknown[]) => ({ role: "model", parts });
const whole = (...parts: unknown[]) => ({ candidates: [{ content: content(...parts), finishReason: "STOP" }] });
const never = new Error("a replayed call must not reach the client");

test("the tests of the real client are skipped below Node 22, and only there", async () => {
  assert.equal(genAISkipReason("20.19.0"), "@google/genai 3.12.0 needs Node >= 22 (this is 20.19.0)");
  assert.equal(genAISkipReason("22.0.0"), false);
  assert.equal(genAISkipReason("24.1.0"), false);
  // Where they are not skipped, the package they need is there.
  if (genAISkipReason() === false) {
    assert.equal(typeof (await loadGenAI()).GoogleGenAI, "function");
  }
});

test("the request is recorded without its transport options, and a callable tool is marked, not read", async () => {
  const tool = { tool: async () => ({}), callTool: async () => [], client: { apiKey: "SECRET" } };
  const { spans, live } = await recordRun(async (at) => {
    const config = {
      temperature: 0,
      abortSignal: new AbortController().signal,
      httpOptions: { headers: { authorization: "SECRET" } },
      tools: [tool, { functionDeclarations: [{ name: "f" }] }],
    };
    await fakeClient(whole({ text: "Hi" }), { reincarn8: at }).models.generateContent({ model: `models/${MODEL}`, contents: "Hi", config });
    return config;
  });
  assert.equal(spans[0]!.name, `generate_content ${MODEL}`);
  assert.equal(spans[0]!.model, MODEL);
  assert.deepEqual(spans[0]!.input, {
    model: `models/${MODEL}`,
    contents: "Hi",
    config: { temperature: 0, tools: [{ callableTool: true }, { functionDeclarations: [{ name: "f" }] }] },
  });
  assert.ok(!JSON.stringify(spans).includes("SECRET"));
  assert.equal(live.tools[0], tool, "the caller's config is left as it was");
});

test("the caller gets the client's own stream, and next() called on it is recorded once", async () => {
  const chunks = [whole({ text: "One" }), whole({ text: " two" })];
  const generator = (async function* () {
    yield* chunks;
  })();
  const { spans } = await recordRun(async (at) => {
    const client = wrapGenAI(
      { models: { generateContent: async () => ({}), generateContentStream: async (_params: Params) => generator } },
      { reincarn8: at },
    );
    const stream = await client.models.generateContentStream({ model: MODEL, contents: "Count" });
    assert.equal(stream, generator);
    assert.equal((await stream.next()).value, chunks[0]);
    const rest = await collect(stream);
    assert.deepEqual(rest, [chunks[1]]);
  });
  assert.equal(spans.length, 1);
  assert.deepEqual(spans[0]!.output, content({ text: "One two" }));
  assert.equal((spans[0]!.attributes?.["reincarn8.genai.chunks"] as unknown[]).length, 2);
});

test("a replay that never saw the client's classes serves a stand-in with the same getters", async () => {
  const answer = whole({ text: "hm", thought: true }, { text: "Hi" }, { functionCall: { name: "f", args: { x: 1 } } });
  const agent = (from: unknown) => async (at: Reincarn8) => {
    const client = fakeClient(from, { reincarn8: at });
    const response = await client.models.generateContent({ model: MODEL, contents: "Hi" });
    assert.equal(client.calls(), from === never ? 0 : 1);
    return response;
  };
  const { cassette } = await recordRun(agent(answer));
  const { value } = await replayRun(cassette, agent(never));
  assert.equal(value.text, "Hi");
  assert.deepEqual(value.functionCalls, [{ name: "f", args: { x: 1 } }]);
  assert.deepEqual({ ...value }, answer);
});

test("a replay that never saw the client's ApiError rejects with one of its name, status and message", async () => {
  const failure = Object.assign(new Error('{"error":{"code":503}}'), { name: "ApiError", status: 503 });
  const agent = (from: unknown, options: GenAIWrapperOptions = {}) => async (at: Reincarn8) =>
    fakeClient(from, { ...options, reincarn8: at })
      .models.generateContent({ model: MODEL, contents: "Hi" })
      .then(() => undefined, (error: unknown) => error as Error & { status: number });
  const { cassette } = await recordRun(agent(failure));
  const served = (await replayRun(cassette, agent(never))).value;
  assert.ok(served instanceof Error && isReplayedError(served));
  assert.deepEqual([served.name, served.status, served.message], ["ApiError", 503, failure.message]);

  class ApiError extends Error {
    readonly status: number;
    constructor(options: { message: string; status: number }) {
      super(options.message);
      this.name = "ApiError";
      this.status = options.status;
    }
  }
  const given = (await replayRun(cassette, agent(never, { errorClass: ApiError }))).value;
  assert.ok(given instanceof ApiError);
  assert.deepEqual([given.status, given.message], [503, failure.message]);
});

test("responseClass is the class of what a replay returns", async () => {
  class GenerateContentResponse {
    get text(): string {
      return "from the given class";
    }
  }
  const agent = (from: unknown) => async (at: Reincarn8) => {
    const client = fakeClient(from, { reincarn8: at, responseClass: GenerateContentResponse });
    const response = await client.models.generateContent({ model: MODEL, contents: "Hi" });
    return response as unknown;
  };
  const { cassette } = await recordRun(agent(whole({ text: "Hi" })));
  const { value } = await replayRun(cassette, agent(never));
  assert.ok(value instanceof GenerateContentResponse);
  assert.equal(value.text, "from the given class");
});

test("captureContent: false keeps a response's ids, counts and enums, and nothing it says", async () => {
  const answer = {
    candidates: [
      {
        index: 0,
        content: content({ text: "SECRET" }),
        finishReason: "STOP",
        finishMessage: "SECRET",
        safetyRatings: [{ category: "HARM_CATEGORY_HARASSMENT", probability: "LOW" }],
        groundingMetadata: { webSearchQueries: ["SECRET"] },
        citationMetadata: { citations: [{ uri: "SECRET" }] },
        urlContextMetadata: { urlMetadata: [{ retrievedUrl: "SECRET" }] },
      },
    ],
    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 },
    modelVersion: MODEL,
    responseId: "r1",
    createTime: "2026-12-24T09:00:00Z",
    automaticFunctionCallingHistory: [content({ text: "SECRET" })],
  };
  const kept = {
    responseId: "r1",
    modelVersion: MODEL,
    createTime: "2026-12-24T09:00:00Z",
    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 },
    candidates: [
      { index: 0, finishReason: "STOP", safetyRatings: [{ category: "HARM_CATEGORY_HARASSMENT", probability: "LOW" }] },
    ],
  };
  const { at, sent } = createTestTrace({ captureContent: false });
  await at.trace("agent", async () => {
    await fakeClient(answer, { reincarn8: at }).models.generateContent({ model: MODEL, contents: "SECRET" });
    await collect(await fakeClient([answer], { reincarn8: at }).models.generateContentStream({ model: MODEL, contents: "SECRET" }));
  });
  const spans = (await sent()).filter((span) => span.kind === "llm");
  assert.equal(spans.length, 2);
  for (const span of spans) {
    assert.deepEqual(span.attributes?.["reincarn8.genai.response"], kept);
    assert.equal(span.attributes?.["reincarn8.genai.chunks"], undefined);
    assert.equal(span.output, undefined);
    assert.equal(span.inputTokens, 3);
  }
  assert.ok(!JSON.stringify(spans).includes("SECRET"));
});

test("a response or its chunks cut by maxPayloadBytes are marked, and a replay refuses to serve them", async () => {
  const long = "x".repeat(1500);
  const cut = async (streamed: boolean, answer: unknown, field: string, status = "ok") => {
    const recorder = createTestTrace({ maxPayloadBytes: 2048 });
    const run = async (client: ReturnType<typeof fakeClient>) =>
      streamed
        ? void (await collect(await client.models.generateContentStream({ model: MODEL, contents: "Hi" })))
        : void (await client.models.generateContent({ model: MODEL, contents: "Hi" }));
    await recorder.at.trace("agent", () => run(fakeClient(answer, { reincarn8: recorder.at })));
    const spans = await recorder.sent();
    const span = spans.find(({ kind }) => kind === "llm")!;
    assert.equal(span.status, status);
    assert.deepEqual(span.attributes?.["reincarn8.truncated_fields"], [field]);
    assert.equal((span.attributes?.[field] as Record<string, unknown>)["reincarn8.truncated"], true);
    assert.ok(JSON.stringify(span.attributes).length < 2 * 2048);
    const replayer = createTestTrace();
    await assert.rejects(
      replayer.at.replay({ cassette: toCassette(spans) }, () =>
        replayer.at.trace("agent", () => run(fakeClient(never, { reincarn8: replayer.at }))),
      ),
      (error: unknown) =>
        error instanceof ReplaySetupError &&
        error.code === "not_replayable" &&
        error.message.includes("its output was cut by maxPayloadBytes"),
    );
  };
  // The output fits; what surrounds it does not.
  await cut(true, [whole({ text: long }), { ...whole({ text: "." }), note: "y".repeat(600) }], "reincarn8.genai.chunks");
  await cut(false, { ...whole({ text: "Hi" }), automaticFunctionCallingHistory: [content({ text: long + long })] }, "reincarn8.genai.response");
  // The span failed, but its caller did get a response.
  const blocked = { promptFeedback: { blockReason: "OTHER", blockReasonMessage: long + long } };
  await cut(false, blocked, "reincarn8.genai.response", "error");
});

test("a prompt with a file too large to record still matches, and one with another file does not", async () => {
  const image = (byte: number) => {
    const bytes = Buffer.alloc(3000, 1);
    bytes[2999] = byte;
    return [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: bytes.toString("base64") } }] }];
  };
  const options = { maxPayloadBytes: 2048 };
  const agent = (from: unknown, byte: number) => async (at: Reincarn8) =>
    (await fakeClient(from, { reincarn8: at }).models.generateContent({ model: MODEL, contents: image(byte) })).text;
  const recorder = createTestTrace(options);
  await recorder.at.trace("agent", () => agent(whole({ text: "A cat" }), 1)(recorder.at));
  const spans = await recorder.sent();
  const cassette = toCassette(spans);
  assert.deepEqual(spans.find(({ kind }) => kind === "llm")!.attributes?.["reincarn8.truncated_fields"], ["input"]);

  const replay = async (byte: number) => {
    const replayer = createTestTrace(options);
    return replayer.at.replay({ cassette }, () => replayer.at.trace("agent", () => agent(never, byte)(replayer.at)));
  };
  const same = await replay(1);
  assert.deepEqual([same.divergences.length, same.outcome.ok && same.outcome.value], [0, "A cat"]);
  assert.equal((await replay(2)).divergences.length, 1);
});

test("a prompt blocked in a stream fails the span, and its chunk is served", async () => {
  const blocked = [{ promptFeedback: { blockReason: "SAFETY" }, usageMetadata: { promptTokenCount: 4 } }];
  const agent = (from: unknown) => async (at: Reincarn8) =>
    (
      await collect(
        await fakeClient(from, { reincarn8: at }).models.generateContentStream({ model: MODEL, contents: "Hi" }),
      )
    ).map((chunk) => ({ ...chunk }));
  const { cassette, spans, live } = await recordRun(agent(blocked));
  assert.equal(spans[0]!.error?.message, "The prompt was blocked: SAFETY");
  const replayed = await replayRun(cassette, agent([]));
  assert.deepEqual(live, blocked);
  assert.deepEqual(replayed.value, blocked);
  assert.equal(replayed.spans[0]!.error?.message, "The prompt was blocked: SAFETY");
});

test("a served stream throws the abort signal's reason once it is aborted", async () => {
  const chunks = [whole({ text: "One" }), whole({ text: " two" })];
  const { cassette } = await recordRun(async (at) => {
    await collect(await fakeClient(chunks, { reincarn8: at }).models.generateContentStream({ model: MODEL, contents: "Hi", config: {} }));
  });
  const seen: Array<string | undefined> = [];
  const reason = new Error("the user left");
  await assert.rejects(
    replayRun(cassette, async (at) => {
      const controller = new AbortController();
      const stream = await fakeClient([], { reincarn8: at }).models.generateContentStream({
        model: MODEL,
        contents: "Hi",
        config: { abortSignal: controller.signal },
      });
      for await (const chunk of stream) {
        seen.push(chunk.text);
        controller.abort(reason);
      }
    }),
    reason,
  );
  assert.deepEqual(seen, ["One"]);
});

test("a recording without the response attribute is served from its output, reasons and usage", async () => {
  const agent = (from: unknown) => async (at: Reincarn8) => ({
    ...(await fakeClient(from, { reincarn8: at }).models.generateContent({ model: MODEL, contents: "Hi" })),
  });
  const { cassette } = await recordRun(
    agent({
      candidates: [{ content: content({ text: "Hi" }), finishReason: "MAX_TOKENS" }],
      responseId: "r1",
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, cachedContentTokenCount: 2 },
    }),
  );
  for (const span of cassette.spans) {
    delete span.attributes["reincarn8.genai.response"];
  }
  assert.deepEqual((await replayRun(cassette, agent(never))).value, {
    sdkHttpResponse: { headers: {} },
    candidates: [{ content: content({ text: "Hi" }), finishReason: "MAX_TOKENS", index: 0 }],
    modelVersion: MODEL,
    responseId: "r1",
    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4, cachedContentTokenCount: 2 },
  });
});

test("wrapping twice records once; an odd client is left as it is", async () => {
  const { spans } = await recordRun(async (at) => {
    const client = fakeClient(whole({ text: "Hi" }), { reincarn8: at });
    assert.equal(wrapGenAI(client, { reincarn8: at }), client);
    await client.models.generateContent({ model: MODEL, contents: "Hi" });
  });
  assert.equal(spans.length, 1);

  const frozen = { models: Object.freeze({ generateContent: async () => "live", generateContentStream: async () => "live" }) };
  assert.equal(await wrapGenAI(frozen).models.generateContent(), "live");
  assert.doesNotThrow(() => wrapGenAI({} as never));
});
