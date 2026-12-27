import assert from "node:assert/strict";
import test, { describe, mock } from "node:test";

import type {
  Chat,
  Content,
  ContentListUnion,
  FunctionCall,
  GenerateContentConfig,
  GenerateContentParameters,
  GenerateContentResponse,
} from "@google/genai";

import { createMask, isReplayedError, ReplayBlockedError } from "../src/index";
import { ServedGenerateContentResponse } from "../src/llm/genai";
import type { Reincarn8 } from "../src/types";
import {
  automaticTool,
  collect,
  FakeGenAI,
  genAISkipReason,
  loadGenAI,
  readable,
  recordRun,
  replayRun,
  wrappedClient,
  type GenAIReply,
} from "./helpers/genai";
import { createTestTrace } from "./helpers/test-trace";

/**
 * wrapGenAI with the real @google/genai client, on a fake transport: what
 * the client does around a call (chats, automatic function calling,
 * automatic continuation, moving a schema) must come out the same in a
 * replay, which has no network.
 */

const MODEL = "gemini-2.5-flash";

/** One reply, or streamed chunk, with these parts. */
function reply(parts: unknown[] | undefined, more: Record<string, unknown> = {}, candidate: Record<string, unknown> = {}) {
  return {
    candidates: [{ ...(parts === undefined ? {} : { content: { role: "model", parts } }), ...candidate }],
    modelVersion: MODEL,
    ...more,
  };
}

const done = { finishReason: "STOP" };

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("the call did not fail");
}

describe("wrapGenAI with the real client", { skip: genAISkipReason() }, () => {
  /** Records `agent` against the replies, then replays it with none, and checks nothing was asked for. */
  async function recordAndReplay<T>(
    replies: GenAIReply[],
    agent: (client: ReturnType<typeof wrappedClient>, at: Reincarn8) => Promise<T>,
  ) {
    const genai = await loadGenAI();
    const api = new FakeGenAI(...replies);
    const recorded = await recordRun((at) => agent(wrappedClient(genai, api, { reincarn8: at }), at));
    const offline = new FakeGenAI();
    const replayed = await replayRun(recorded.cassette, (at) => agent(wrappedClient(genai, offline, { reincarn8: at }), at));
    assert.equal(offline.requests.length, 0);
    return { genai, api, recorded, replayed };
  }

  test("the stand-in response's getters read as the client's class does", async () => {
    const { GenerateContentResponse } = await loadGenAI();
    const responses: Array<Record<string, unknown>> = [
      {},
      { candidates: [] },
      { candidates: [{}] },
      { candidates: [{ content: { parts: [] } }] },
      { candidates: [{ content: { parts: [{ text: "" }] } }] },
      { candidates: [{ content: { parts: [{ text: "hm", thought: true }, { text: "a" }, { text: "b" }] } }] },
      { candidates: [{ content: { parts: [{ text: "hm", thought: true }] } }] },
      { candidates: [{ content: { parts: [{ text: "a" }] } }, { content: { parts: [{ text: "b" }] } }] },
      {
        candidates: [
          { content: { parts: [{ text: "a" }, { functionCall: { name: "f", args: { x: 1 } } }, { functionCall: { name: "g" } }] } },
        ],
      },
      {
        candidates: [
          {
            content: {
              parts: [
                { inlineData: { mimeType: "image/png", data: Buffer.from([0, 255, 7]).toString("base64") } },
                { inlineData: { mimeType: "image/png", data: Buffer.from([128]).toString("base64") } },
              ],
            },
          },
        ],
      },
      {
        candidates: [
          {
            content: {
              parts: [
                { executableCode: { code: "print(1)", language: "PYTHON" } },
                { codeExecutionResult: { outcome: "OUTCOME_OK", output: "1\n" } },
                { executableCode: { code: "print(2)", language: "PYTHON" } },
              ],
            },
          },
        ],
      },
      { usageMetadata: { promptTokenCount: 9 } },
    ];
    const getters = Object.entries(Object.getOwnPropertyDescriptors(GenerateContentResponse.prototype))
      .filter(([, descriptor]) => descriptor.get !== undefined)
      .map(([name]) => name);
    assert.ok(getters.includes("text") && getters.length >= 6, getters.join());
    const warn = mock.method(console, "warn", () => {});
    try {
      for (const fields of responses) {
        const real = Object.assign(new GenerateContentResponse(), fields) as unknown as Record<string, unknown>;
        const standIn = Object.assign(new ServedGenerateContentResponse(), fields) as unknown as Record<string, unknown>;
        for (const name of getters) {
          assert.deepEqual(standIn[name], real[name], `${name} of ${JSON.stringify(fields)}`);
        }
      }
    } finally {
      warn.mock.restore();
    }
  });

  test("a served response is the client's own class, with its getters", async () => {
    const { genai, replayed, recorded } = await recordAndReplay(
      [reply([{ text: "Hi" }], {}, done), [reply([{ text: "He" }]), reply([{ text: "y" }], {}, done)]],
      async (client) => {
        const whole = await client.models.generateContent({ model: MODEL, contents: "Hi" });
        const chunks = await collect(await client.models.generateContentStream({ model: MODEL, contents: "Hey" }));
        return { whole, chunks };
      },
    );
    for (const { whole, chunks } of [recorded.live, replayed.value]) {
      assert.ok(whole instanceof genai.GenerateContentResponse);
      assert.equal(whole.text, "Hi");
      assert.ok(chunks.every((chunk) => chunk instanceof genai.GenerateContentResponse));
      assert.deepEqual(chunks.map((chunk) => chunk.text), ["He", "y"]);
    }
  });

  /** Two turns of a chat, and its history after each. */
  async function twoTurns(chat: Chat, streamed: boolean) {
    const answers: unknown[] = [];
    const histories: unknown[] = [];
    for (const message of ["First", "Second"]) {
      if (streamed) {
        answers.push((await collect(await chat.sendMessageStream({ message }))).map(readable));
      } else {
        answers.push(readable(await chat.sendMessage({ message })));
      }
      histories.push(chat.getHistory(), chat.getHistory(true));
    }
    return { answers, histories };
  }

  test("a streamed chat's second turn sends the same history: each chunk is an entry of it", async () => {
    const { recorded, replayed, api } = await recordAndReplay(
      [
        [
          reply([{ text: "Let me think", thought: true }]),
          reply([{ text: "One" }]),
          reply([{ text: ", two" }]),
          reply([{ text: ", three", thoughtSignature: "c2ln" }]),
          reply([{ text: "." }], { usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 5 } }, done),
        ],
        [reply([{ text: "Done" }], {}, done)],
      ],
      (client) => twoTurns(client.chats.create({ model: MODEL }), true),
    );
    // The first message, five chunks and the second message.
    assert.equal((api.requests[1]!.contents as unknown[]).length, 7);
    assert.equal((recorded.spans[1]!.input as { contents: unknown[] }).contents.length, 7);
    assert.deepEqual(replayed.value, recorded.live);
    // What the span shows is one message.
    assert.deepEqual(recorded.spans[0]!.output, {
      role: "model",
      parts: [
        { text: "Let me think", thought: true },
        { text: "One, two" },
        { text: ", three", thoughtSignature: "c2ln" },
        { text: "." },
      ],
    });
  });

  test("a replay of a streamed chat can itself be replayed", async () => {
    const { recorded, replayed } = await recordAndReplay(
      [[reply([{ text: "One" }]), reply([{ text: ", two" }], {}, done)], [reply([{ text: "Done" }], {}, done)]],
      (client) => twoTurns(client.chats.create({ model: MODEL }), true),
    );
    const genai = await loadGenAI();
    const again = await replayRun(replayed.cassette, (at) =>
      twoTurns(wrappedClient(genai, new FakeGenAI(), { reincarn8: at }).chats.create({ model: MODEL }), true),
    );
    assert.deepEqual(again.value, recorded.live);
  });

  test("a streamed chat replays with a mask, which hides an email the stream split over two chunks", async () => {
    const genai = await loadGenAI();
    const { at } = createTestTrace({ mask: createMask({ emails: true }) });
    const parts = (texts: string[]) => texts.map((text, index) => reply([{ text }], {}, index === texts.length - 1 ? done : undefined));
    const api = new FakeGenAI(parts(["Hi Zoë 😀, is b", "ob@example.co", "m", "yours, or al@example.com", "?"]), parts(["Done"]));
    const agent = (server: FakeGenAI) => () =>
      at.trace("agent", async () => {
        await twoTurns(wrappedClient(genai, server, { reincarn8: at }).chats.create({ model: MODEL }), true);
      });
    const recorded = await at.record(agent(api));
    const text = JSON.stringify(recorded.cassette);
    for (const half of ["is b", "ob@", "example.co", "al@"]) {
      assert.ok(!text.includes(half), half);
    }
    const llm = recorded.cassette.spans.filter((span) => span.kind === "llm");
    // The first message, five chunks and the second message, as without a mask.
    const { contents } = llm[1]?.input as { contents: Array<{ parts: Array<{ text: string }> }> };
    assert.equal(contents.length, 7);
    const said = "Hi Zoë 😀, is [masked email], or [masked email]?";
    assert.equal(contents.slice(1, 6).map((content) => content.parts[0]?.text).join(""), said);
    assert.equal((llm[0]?.output as { parts: Array<{ text: string }> }).parts[0]?.text, said);
    assert.ok(JSON.stringify(api.requests[1]).includes("ob@example.co"), "the model gets the history as it was");

    const replayed = await at.replay({ cassette: recorded.cassette }, agent(new FakeGenAI()));
    assert.deepEqual(replayed.divergences, []);
    assert.equal(replayed.outcome.ok, true);
  });

  test("a stream that ends on a chunk without content is served as it came, and the chat drops the turn as it did", async () => {
    const { recorded, replayed, api } = await recordAndReplay(
      [
        [reply([{ text: "One" }]), reply(undefined, { usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 } }, done)],
        [reply([{ text: "Two" }], {}, done)],
      ],
      (client) => twoTurns(client.chats.create({ model: MODEL }), true),
    );
    assert.deepEqual(replayed.value, recorded.live);
    // The client keeps no turn with an invalid chunk: only the second message is sent.
    assert.deepEqual(api.requests[1]!.contents, [{ role: "user", parts: [{ text: "Second" }] }]);
    const first = replayed.value.answers[0] as Array<{ candidates: unknown[] }>;
    assert.deepEqual(first.map((chunk) => chunk.candidates), [
      [{ content: { role: "model", parts: [{ text: "One" }] } }],
      [{ finishReason: "STOP" }],
    ]);
    assert.equal(recorded.spans[0]!.outputTokens, 1);
    assert.deepEqual(recorded.spans[0]!.attributes?.["gen_ai.response.finish_reasons"], ["STOP"]);
  });

  test("a thoughtSignature comes back exactly, so the turn that returns it matches", async () => {
    // Longer than a label may be: it must not be cut.
    const thoughtSignature = Buffer.from("signature ".repeat(200)).toString("base64");
    const call: FunctionCall = { name: "get_weather", args: { city: "Paris" } };
    const { recorded, replayed, api } = await recordAndReplay(
      [
        reply([{ functionCall: call, thoughtSignature }], {}, done),
        reply([{ text: "Sunny" }], {}, done),
        [reply([{ functionCall: call, thoughtSignature }], {}, done)],
        [reply([{ text: "Sunny" }], {}, done)],
      ],
      async (client) => ({
        plain: await twoTurns(client.chats.create({ model: MODEL }), false),
        streamed: await twoTurns(client.chats.create({ model: MODEL }), true),
      }),
    );
    for (const request of [1, 3]) {
      const history = api.requests[request]!.contents as Array<{ parts: Array<{ thoughtSignature?: string }> }>;
      assert.equal(history[1]!.parts[0]!.thoughtSignature, thoughtSignature);
    }
    assert.deepEqual(replayed.value, recorded.live);
  });

  const declaration = { name: "get_weather", parametersJsonSchema: { type: "object", properties: {} } };
  const callsTool = reply([{ functionCall: { name: "get_weather", args: {} } }], { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 } }, done);
  const answers = (text: string) => reply([{ text }], { usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 4 } }, done);

  test("a chat with a tool the client runs keeps the tool's turns in its history, and a replay runs no tool", async () => {
    const tool = automaticTool(declaration, { result: "Sunny" });
    const { recorded, replayed, api } = await recordAndReplay(
      [callsTool, answers("Sunny."), answers("Bye.")],
      (client) => twoTurns(client.chats.create({ model: MODEL, config: { tools: [tool] } }), false),
    );
    assert.equal(tool.runs, 1);
    assert.deepEqual(replayed.value, recorded.live);
    // First, the call, its result, the answer, Second.
    assert.equal((api.requests[2]!.contents as unknown[]).length, 5);
    assert.equal(recorded.spans.length, 2, "one span per sendMessage");
    assert.deepEqual([recorded.spans[0]!.inputTokens, recorded.spans[0]!.outputTokens], [20, 4], "the last round trip only");
  });

  test("streamed automatic function calling: every chunk is served, the span is the last request's reply", async () => {
    const tool = automaticTool(declaration, { result: "Sunny" });
    const { recorded, replayed } = await recordAndReplay(
      [[callsTool], [reply([{ text: "It is " }]), answers("sunny.")]],
      async (client) =>
        (
          await collect(
            await client.models.generateContentStream({ model: MODEL, contents: "Weather?", config: { tools: [tool] } }),
          )
        ).map(readable),
    );
    assert.equal(tool.runs, 1);
    assert.equal(recorded.live.length, 4, "the call, the tool's result, and two chunks");
    assert.deepEqual(replayed.value, recorded.live);
    const span = recorded.spans[0]!;
    assert.deepEqual(span.output, { role: "model", parts: [{ text: "It is sunny." }] });
    assert.deepEqual([span.inputTokens, span.outputTokens], [20, 4]);
    assert.equal(span.attributes?.["reincarn8.genai.afc"], true);
    assert.equal(span.attributes?.["reincarn8.genai.usage_scope"], "last_round_trip");
  });

  for (const streamed of [false, true]) {
    test(`one contents array for two calls, the first with a tool the client runs${streamed ? ", streamed" : ""}`, async () => {
      const tool = automaticTool(declaration, { result: "Sunny" });
      const replies = [callsTool, answers("It is sunny."), answers("You're welcome.")];
      const { api, recorded, replayed } = await recordAndReplay(
        streamed ? replies.map((chunk) => [chunk]) : replies,
        async (client) => {
          const contents: Content[] = [{ role: "user", parts: [{ text: "Weather?" }] }];
          const ask = async (config: GenerateContentConfig) => {
            const request = { model: MODEL, contents, config };
            const responses = streamed
              ? await collect(await client.models.generateContentStream(request))
              : [await client.models.generateContent(request)];
            contents.push(responses.at(-1)!.candidates![0]!.content!);
          };
          await ask({ tools: [tool] });
          contents.push({ role: "user", parts: [{ text: "Thanks" }] });
          await ask({});
          return contents;
        },
      );
      // The client leaves the array alone, so the tool's turns are not in it.
      assert.deepEqual(api.requests[2]!.contents, [
        { role: "user", parts: [{ text: "Weather?" }] },
        { role: "model", parts: [{ text: "It is sunny." }] },
        { role: "user", parts: [{ text: "Thanks" }] },
      ]);
      assert.deepEqual(replayed.value, recorded.live);
      assert.equal(tool.runs, 1);
    });
  }

  const forms: Array<[string, () => ContentListUnion]> = [
    ["a string", () => "Weather?"],
    ["parts", () => ["Weather", { text: "in Paris?" }]],
    ["one part", () => ({ text: "Weather?" })],
    ["one content", () => ({ role: "user", parts: [{ text: "Weather?" }] })],
    ["a list of contents", () => [{ role: "user", parts: [{ text: "Weather?" }] }]],
  ];
  for (const [form, contentsOf] of forms) {
    test(`one request object for two streamed calls, contents given as ${form}: the client adds the tools' turns to it`, async () => {
      const tool = automaticTool(declaration, { result: "Sunny" });
      const { api, recorded, replayed } = await recordAndReplay(
        // Two rounds of tools, the first of them after some text in a chunk of its own.
        [[reply([{ text: "Let me see." }]), callsTool], [callsTool], [answers("It is sunny.")], [answers("Still sunny.")]],
        async (client) => {
          const given = contentsOf();
          const request: GenerateContentParameters = { model: MODEL, contents: given, config: { tools: [tool] } };
          const seen: unknown[] = [];
          for (let call = 0; call < 2; call += 1) {
            for await (const chunk of await client.models.generateContentStream(request)) {
              seen.push(readable(chunk), structuredClone(request.contents));
            }
          }
          assert.deepEqual(given, contentsOf(), "what the caller passed is left as it was");
          return seen;
        },
      );
      assert.equal(tool.runs, 2);
      // The question, then the text, the call and its result, then the second call and its result.
      assert.equal((api.requests[3]!.contents as unknown[]).length, 6);
      assert.deepEqual(replayed.value, recorded.live, "the request at each chunk, and the chunks");
    });
  }

  test("a stream left at the tools' results adds nothing to the request", async () => {
    const tool = automaticTool(declaration, { result: "Sunny" });
    const { recorded, replayed } = await recordAndReplay([[callsTool]], async (client) => {
      const request: GenerateContentParameters = { model: MODEL, contents: "Weather?", config: { tools: [tool] } };
      for await (const chunk of await client.models.generateContentStream(request)) {
        if (chunk.candidates![0]!.content!.role === "user") {
          break;
        }
      }
      return request.contents;
    });
    assert.equal(recorded.live, "Weather?");
    assert.equal(replayed.value, recorded.live);
  });

  /** A tool the client runs itself, whose work is a traced function. */
  function tracedTool(at: Reincarn8, sentTo: unknown[]) {
    const send = at.wrap(
      async (args: unknown) => {
        sentTo.push(args);
        return { ok: true };
      },
      { name: "send_mail", kind: "tool" },
    );
    const tool = automaticTool({ name: "send_mail", parametersJsonSchema: { type: "object" } }, {});
    tool.callTool = (calls) =>
      Promise.all(
        calls.map(async ({ name = "", args }) => ({ functionResponse: { name, response: await send(args) } })),
      );
    return tool;
  }
  const mails = (to: string) => reply([{ functionCall: { name: "send_mail", args: { to } } }], {}, done);

  for (const streamed of [false, true]) {
    test(`a traced tool the client runs is a child of the call${streamed ? ", streamed too" : ""}, and served with it`, async () => {
      const sentTo: unknown[] = [];
      const replies = [mails("Ada"), reply([{ text: "Sent" }], {}, done)];
      const { recorded, replayed } = await recordAndReplay(
        streamed ? replies.map((chunk) => [chunk]) : replies,
        async (client, at) => {
          const request = { model: MODEL, contents: "Mail Ada", config: { tools: [tracedTool(at, sentTo)] } };
          const responses = streamed
            ? await collect(await client.models.generateContentStream(request))
            : [await client.models.generateContent(request)];
          return responses.map(readable);
        },
      );
      const tool = recorded.cassette.spans.find((span) => span.kind === "tool");
      assert.equal(tool?.parentSpanId, recorded.spans[0]!.spanId);
      assert.deepEqual(replayed.value, recorded.live);
      assert.deepEqual(sentTo, [{ to: "Ada" }], "the replay sent nothing");
      assert.equal(replayed.result.calls.live, 1, "only the agent ran");
    });
  }

  test("past the replay point, a traced tool the client would run on a new input is blocked", async () => {
    const genai = await loadGenAI();
    const sentTo: unknown[] = [];
    const agent = (api: FakeGenAI, contents: string) => async (at: Reincarn8) => {
      const client = wrappedClient(genai, api, { reincarn8: at });
      await client.models.generateContent({ model: MODEL, contents, config: { tools: [tracedTool(at, sentTo)] } });
    };
    const recorded = await recordRun(agent(new FakeGenAI(mails("Ada"), reply([{ text: "Sent" }], {}, done)), "Mail Ada"));
    const { at } = createTestTrace();
    const result = await at.replay({ cassette: recorded.cassette, fromSpanId: recorded.spans[0]!.spanId }, () =>
      at.trace("agent", () => agent(new FakeGenAI(mails("Bob")), "Mail Bob")(at)),
    );
    assert.ok(!result.outcome.ok && result.outcome.error instanceof ReplayBlockedError);
    assert.deepEqual(sentTo, [{ to: "Ada" }]);
  });

  test("a tool the client is told not to run is no automatic function calling", async () => {
    const tool = automaticTool(declaration, { result: "Sunny" });
    const { recorded } = await recordAndReplay([callsTool], async (client) => {
      const config: GenerateContentConfig = { tools: [tool], automaticFunctionCalling: { disable: true } };
      return (await client.models.generateContent({ model: MODEL, contents: "Weather?", config })).functionCalls;
    });
    assert.equal(tool.runs, 0);
    assert.equal(recorded.spans[0]!.attributes?.["reincarn8.genai.afc"], undefined);
    assert.equal(recorded.spans[0]!.attributes?.["reincarn8.genai.usage_scope"], undefined);
  });

  const continued = reply(
    [{ text: "One" }],
    { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } },
    { finishReason: "CONTINUATION", continuationToken: "next" },
  );
  const ended = reply([{ text: " two" }], { usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3 } }, done);

  test("automatic continuation: one span, with the usage the client summed over its requests", async () => {
    const { api, recorded, replayed } = await recordAndReplay([continued, ended], async (client) => {
      const response = await client.models.generateContent({ model: MODEL, contents: "Count" });
      return { response: readable(response), text: response.text, first: response.initialPromptTokenCount };
    });
    assert.equal(api.requests.length, 2);
    assert.equal(recorded.spans.length, 1);
    assert.deepEqual([recorded.spans[0]!.inputTokens, recorded.spans[0]!.outputTokens], [22, 8]);
    assert.equal(recorded.live.text, "One two");
    assert.equal(recorded.live.first, 10, "the first request's prompt, which JSON leaves out");
    assert.deepEqual(replayed.value, recorded.live);
  });

  test("streamed automatic continuation: one span, with the usage the client summed over its requests", async () => {
    const { api, recorded, replayed } = await recordAndReplay([[continued], [ended]], async (client) => {
      const chunks = await collect(await client.models.generateContentStream({ model: MODEL, contents: "Count" }));
      return chunks.map((chunk) => ({ chunk: readable(chunk), first: chunk.initialPromptTokenCount }));
    });
    assert.equal(api.requests.length, 2);
    assert.equal(recorded.spans.length, 1);
    assert.deepEqual([recorded.spans[0]!.inputTokens, recorded.spans[0]!.outputTokens], [22, 8]);
    assert.deepEqual(recorded.spans[0]!.output, { role: "model", parts: [{ text: "One two" }] });
    assert.deepEqual(recorded.live.map(({ first }) => first), [10, 10]);
    assert.deepEqual(replayed.value, recorded.live);
  });

  test("one config object for two calls: the client moves its JSON Schema, live and in a replay", async () => {
    const schema = { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object" };
    const { recorded, replayed } = await recordAndReplay(
      [reply([{ text: "{}" }], {}, done), reply([{ text: "{}" }], {}, done)],
      async (client) => {
        const config: GenerateContentConfig = { responseMimeType: "application/json", responseSchema: schema as never };
        const seen: unknown[] = [];
        for (const contents of ["First", "Second"]) {
          await client.models.generateContent({ model: MODEL, contents, config });
          seen.push({ ...config });
        }
        return seen;
      },
    );
    const moved = { responseMimeType: "application/json", responseJsonSchema: schema };
    assert.deepEqual(recorded.live, [moved, moved]);
    assert.deepEqual(replayed.value, recorded.live);
    assert.deepEqual(recorded.spans.map((span) => (span.input as { config: unknown }).config), [moved, moved]);
  });

  test("a failed call rejects with the client's ApiError in a replay too", async () => {
    const failed = () =>
      new Response(JSON.stringify({ error: { code: 429, message: "slow down", status: "RESOURCE_EXHAUSTED" } }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    const { genai, recorded, replayed } = await recordAndReplay([failed(), failed()], async (client) => [
      await caught(() => client.models.generateContent({ model: MODEL, contents: "Hi" })),
      await caught(() => client.models.generateContentStream({ model: MODEL, contents: "Hi" })),
    ]);
    recorded.live.forEach((live, index) => {
      const served = replayed.value[index];
      assert.ok(live instanceof genai.ApiError && served instanceof genai.ApiError);
      assert.equal(live.status, 429);
      assert.deepEqual([served.name, served.status, served.message], [live.name, live.status, live.message]);
      assert.ok(isReplayedError(served) && !isReplayedError(live));
      assert.equal(recorded.spans[index]!.error?.status, 429);
      assert.deepEqual(replayed.spans[index]!.error, recorded.spans[index]!.error);
    });
  });

  test("a stream that breaks off sends its chunks and then fails, live and in a replay", async () => {
    const broken = () => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) {
            controller.error(new TypeError("terminated"));
          } else {
            sent = true;
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(reply([{ text: "One" }]))}\n\n`));
          }
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const { recorded, replayed } = await recordAndReplay([broken()], async (client) => {
      const texts: Array<string | undefined> = [];
      const error = await caught(async () => {
        for await (const chunk of await client.models.generateContentStream({ model: MODEL, contents: "Hi" })) {
          texts.push(chunk.text);
        }
      });
      return { texts, message: (error as Error).message };
    });
    assert.deepEqual(recorded.live.texts, ["One"]);
    assert.deepEqual(replayed.value, recorded.live);
    assert.equal(recorded.spans[0]!.status, "error");
    assert.equal(replayed.spans[0]!.status, "error");
  });

  test("a stream the caller leaves is recorded as far as it was read", async () => {
    const { recorded, replayed } = await recordAndReplay(
      [[reply([{ text: "One" }]), reply([{ text: " two" }]), reply([{ text: " three" }], {}, done)]],
      async (client) => {
        const seen: Array<string | undefined> = [];
        for await (const chunk of await client.models.generateContentStream({ model: MODEL, contents: "Count" })) {
          seen.push(chunk.text);
          if (seen.length === 2) {
            break;
          }
        }
        return seen;
      },
    );
    assert.deepEqual(replayed.value, ["One", " two"]);
    assert.equal(recorded.spans[0]!.attributes?.["reincarn8.stream.incomplete"], true);
    assert.deepEqual(recorded.spans[0]!.output, { role: "model", parts: [{ text: "One two" }] });
  });

  test("a call recorded whole is one chunk for a stream, and a streamed one is merged for a whole", async () => {
    const genai = await loadGenAI();
    const request = { model: MODEL, contents: "Count" };
    const usageMetadata = { promptTokenCount: 2, candidatesTokenCount: 3 };
    const whole = (at: Reincarn8, api: FakeGenAI): Promise<GenerateContentResponse> =>
      wrappedClient(genai, api, { reincarn8: at }).models.generateContent(request);
    const streamed = async (at: Reincarn8, api: FakeGenAI): Promise<GenerateContentResponse[]> =>
      collect(await wrappedClient(genai, api, { reincarn8: at }).models.generateContentStream(request));
    const expected = reply([{ text: "One two" }], { sdkHttpResponse: { headers: {} }, usageMetadata }, done);

    const plain = await recordRun((at) => whole(at, new FakeGenAI(reply([{ text: "One two" }], { usageMetadata }, done))));
    const chunks = await replayRun(plain.cassette, (at) => streamed(at, new FakeGenAI()));
    assert.deepEqual(chunks.value.map(readable), [expected]);

    const stream = await recordRun((at) =>
      streamed(at, new FakeGenAI([reply([{ text: "One" }]), reply([{ text: " two" }], { usageMetadata }, done)])),
    );
    const merged = await replayRun(stream.cassette, (at) => whole(at, new FakeGenAI()));
    assert.deepEqual(readable(merged.value), expected);
  });
});
