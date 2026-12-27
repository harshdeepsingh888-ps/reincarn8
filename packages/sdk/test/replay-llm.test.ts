import assert from "node:assert/strict";
import test, { describe } from "node:test";

import Anthropic from "@anthropic-ai/sdk";
import { betaTool } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import OpenAI from "openai";

import { REPLAY_MODE_ATTRIBUTE, REPLAY_SOURCE_SPAN_ATTRIBUTE } from "../src/attributes";
import { ReplayDivergenceError, wrapAnthropic, wrapOpenAI } from "../src/index";
import { anthropicAdapter, TOOL_INPUT_JSON_KEY } from "../src/llm/anthropic";
import type { LlmAdapter } from "../src/llm/common";
import { openAIAdapter } from "../src/llm/openai";
import { openAIResponsesAdapter } from "../src/llm/openai-responses";
import type { RecordedLlmCall } from "../src/llm/replay";
import type { Cassette, CassetteSpan, ReplayResult } from "../src/replay/types";
import { tracerOf } from "../src/tracer";
import type { Reincarn8, ExportedSpan, JsonObject } from "../src/types";
import { toCassette } from "./helpers/cassette";
import { createTestTrace, only } from "./helpers/test-trace";

/**
 * LLM calls in a replay, against the real openai and @anthropic-ai/sdk
 * clients. A call is recorded through a fake HTTP API, then replayed with
 * a client whose fetch fails the test if it is called: everything the
 * client returns comes from the recording.
 */

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function fakeApi(...replies: Array<() => Response>): Fetch {
  return async () => {
    const reply = replies.shift();
    if (reply === undefined) {
      throw new Error("No reply left");
    }
    return reply();
  };
}

/** A fetch that must not be called: a served call makes no request. */
function noNetwork(): { fetch: Fetch; calls: () => number } {
  let calls = 0;
  return {
    fetch: async () => {
      calls += 1;
      throw new Error("a replayed call must not reach the network");
    },
    calls: () => calls,
  };
}

function json(body: unknown, status = 200): () => Response {
  return () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function sse(events: Array<{ event?: string; data: unknown }>, { done = false } = {}): () => Response {
  const text =
    events
      .map(({ event, data }) => `${event === undefined ? "" : `event: ${event}\n`}data: ${JSON.stringify(data)}\n\n`)
      .join("") + (done ? "data: [DONE]\n\n" : "");
  return () => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function openAI(fetch: Fetch): OpenAI {
  return new OpenAI({ apiKey: "sk-replay-test", baseURL: "http://openai.test/v1", fetch, maxRetries: 0 });
}

function anthropic(fetch: Fetch): Anthropic {
  return new Anthropic({ apiKey: "sk-ant-replay-test", baseURL: "http://anthropic.test", fetch, maxRetries: 0 });
}

async function readAll<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) {
    items.push(item);
  }
  return items;
}

/**
 * Records `agent` once with a client on `recordFetch`, then replays it
 * from its "finish" span with a client that has no network. Returns the
 * replay's result and spans, and the recorded cassette.
 */
async function recordAndReplay<C, T>(
  makeClient: (fetch: Fetch, at: Reincarn8) => C,
  recordFetch: Fetch,
  agent: (client: C) => Promise<T>,
): Promise<{ result: ReplayResult<Awaited<T>>; spans: ExportedSpan[]; cassette: Cassette; network: number }> {
  const recorder = createTestTrace();
  const recordingClient = makeClient(recordFetch, recorder.at);
  await recorder.at.trace("agent", async () => {
    const value = await agent(recordingClient);
    return recorder.at.span("finish", () => value);
  });
  const cassette = toCassette(await recorder.sent());
  const finish = cassette.spans.find((span) => span.name === "finish") as CassetteSpan;

  const replayer = createTestTrace();
  const offline = noNetwork();
  const client = makeClient(offline.fetch, replayer.at);
  const result = await replayer.at.replay({ cassette, fromSpanId: finish.spanId }, () =>
    replayer.at.trace("agent", async () => {
      const value = await agent(client);
      return replayer.at.span("finish", () => value);
    }),
  );
  const spans = (await replayer.sent()).filter((span) => span.traceId === result.traceId);
  return { result, spans, cassette, network: offline.calls() };
}

function value<T>(result: ReplayResult<T>): T {
  if (!result.outcome.ok) {
    throw result.outcome.error instanceof Error ? result.outcome.error : new Error(String(result.outcome.error));
  }
  return result.outcome.value;
}

function llmSpan(spans: readonly ExportedSpan[]): ExportedSpan {
  const llm = spans.filter((span) => span.kind === "llm");
  assert.equal(llm.length, 1);
  return llm[0] as ExportedSpan;
}

function assertServed(spans: readonly ExportedSpan[], cassette: Cassette): void {
  const span = llmSpan(spans);
  const recorded = cassette.spans.find((candidate) => candidate.kind === "llm") as CassetteSpan;
  assert.equal(span.attributes?.[REPLAY_MODE_ATTRIBUTE], "cached");
  assert.equal(span.attributes?.[REPLAY_SOURCE_SPAN_ATTRIBUTE], recorded.spanId);
  assert.deepEqual(span.output, recorded.output);
  assert.equal(span.model, recorded.model);
  assert.equal(span.inputTokens, undefined);
  assert.equal(span.outputTokens, undefined);
}

// --- Fixtures ----------------------------------------------------------------

const GPT = "gpt-4o-mini";
const GPT_VERSION = "gpt-4o-mini-2024-07-18";
const CHAT_REQUEST = { model: GPT, messages: [{ role: "user" as const, content: "Hi" }] };

const PLACE = { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false };
const PLACE_FORMAT = { type: "json_schema" as const, json_schema: { name: "place", strict: true, schema: PLACE } };

const COMPLETION = {
  id: "chatcmpl-recorded",
  object: "chat.completion",
  created: 1_767_225_600,
  model: GPT_VERSION,
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "Hello from the API!", refusal: null },
      logprobs: null,
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
};

function chunk(delta: Record<string, unknown>, finishReason: string | null = null) {
  return {
    id: "chatcmpl-stream",
    object: "chat.completion.chunk",
    created: 1_767_225_600,
    model: GPT_VERSION,
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason }],
  };
}

const TOOL_CALL_CHUNKS = [
  chunk({ role: "assistant", content: null }),
  chunk({
    tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "get_weather", arguments: "" } }],
  }),
  chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }),
  chunk({ tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] }),
  chunk({}, "tool_calls"),
  {
    id: "chatcmpl-stream",
    object: "chat.completion.chunk",
    created: 1_767_225_600,
    model: GPT_VERSION,
    choices: [],
    usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
  },
];

const RESPONSE = {
  id: "resp_recorded",
  object: "response",
  created_at: 1_767_225_600,
  status: "completed",
  model: "gpt-4.1-mini-2025-04-14",
  output: [
    {
      type: "message",
      id: "msg_recorded",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "Hi from Responses", annotations: [] }],
    },
  ],
  usage: { input_tokens: 20, output_tokens: 6, total_tokens: 26 },
  error: null,
  incomplete_details: null,
};

function responseEvents(): Array<{ event: string; data: unknown }> {
  const item = RESPONSE.output[0] as (typeof RESPONSE.output)[number];
  const where = { item_id: item.id, output_index: 0, content_index: 0 };
  const events: Array<[string, Record<string, unknown>]> = [
    ["response.created", { response: { ...RESPONSE, status: "in_progress", output: [], usage: null } }],
    ["response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } }],
    ["response.content_part.added", { ...where, part: { type: "output_text", text: "", annotations: [] } }],
    ["response.output_text.delta", { ...where, delta: "Hi from " }],
    ["response.output_text.delta", { ...where, delta: "Responses" }],
    ["response.output_text.done", { ...where, text: "Hi from Responses" }],
    ["response.content_part.done", { ...where, part: item.content[0] }],
    ["response.output_item.done", { output_index: 0, item }],
    ["response.completed", { response: RESPONSE }],
  ];
  return events.map(([type, fields], sequence) => ({ event: type, data: { type, sequence_number: sequence, ...fields } }));
}

const CLAUDE = "claude-sonnet-4-5";
const CLAUDE_VERSION = "claude-sonnet-4-5-20250929";
const CLAUDE_REQUEST = { model: CLAUDE, max_tokens: 256, messages: [{ role: "user" as const, content: "Hi" }] };

const MESSAGE = {
  id: "msg_recorded",
  type: "message",
  role: "assistant",
  model: CLAUDE_VERSION,
  content: [{ type: "text", text: "Hello from Claude!" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 14, output_tokens: 6, cache_creation_input_tokens: 2, cache_read_input_tokens: 3 },
};

/** A streamed message with text and a tool call. */
function messageEvents(): Array<{ event: string; data: Record<string, unknown> }> {
  const data: Array<Record<string, unknown>> = [
    {
      type: "message_start",
      message: { ...MESSAGE, id: "msg_stream", content: [], stop_reason: null, usage: { input_tokens: 25, output_tokens: 1 } },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Checking " } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "the weather." } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "get_weather", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"city": "Par' } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: 'is", "units": ["C"]}' } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 12 } },
    { type: "message_stop" },
  ];
  return data.map((event) => ({ event: event.type as string, data: event }));
}

// --- OpenAI Chat Completions -------------------------------------------------

describe("openai chat.completions in a replay", () => {
  test("a served completion is rebuilt from the recording, with no request", async () => {
    const { result, spans, cassette, network } = await recordAndReplay(
      (fetch, at) => wrapOpenAI(openAI(fetch), { reincarn8: at }),
      fakeApi(json(COMPLETION)),
      async (client) => client.chat.completions.create(CHAT_REQUEST),
    );
    assert.equal(network, 0);
    const completion = value(result);
    assert.equal(completion.id, "chatcmpl-recorded");
    assert.equal(completion.object, "chat.completion");
    assert.equal(completion.model, GPT_VERSION);
    assert.equal(typeof completion.created, "number");
    assert.deepEqual(completion.choices, [
      {
        index: 0,
        message: { role: "assistant", content: "Hello from the API!", refusal: null },
        finish_reason: "stop",
        logprobs: null,
      },
    ]);
    assert.deepEqual(completion.usage, { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 });
    assert.deepEqual(result.calls, { cached: 1, live: 2, blocked: 0 });
    assertServed(spans, cassette);
  });

  test("withResponse() and asResponse(): a stand-in HTTP response whose body is the recorded reply", async () => {
    // Recorded with withResponse() twice (asResponse() records no output:
    // the body is the caller's); replayed with withResponse(), then
    // asResponse() for the second call. A live body was read by the client.
    let runs = 0;
    const { result, network } = await recordAndReplay(
      (fetch, at) => wrapOpenAI(openAI(fetch), { reincarn8: at }),
      fakeApi(json(COMPLETION), json(COMPLETION)),
      async (client) => {
        runs += 1;
        const { data, response, request_id } = await client.chat.completions.create(CHAT_REQUEST).withResponse();
        if (runs === 1) {
          await client.chat.completions.create(CHAT_REQUEST).withResponse();
          return { content: "", status: 0, contentType: null, body: null, requestId: null, raw: undefined, data };
        }
        const raw = await client.chat.completions.create(CHAT_REQUEST).asResponse();
        return {
          content: data.choices[0]?.message.content,
          status: response.status,
          contentType: response.headers.get("content-type"),
          body: (await response.json()) as { choices: Array<{ message: { content: string } }> },
          requestId: request_id,
          raw: { status: raw.status, body: (await raw.json()) as unknown },
          data,
        };
      },
    );
    const replayed = value(result);
    assert.equal(network, 0);
    assert.equal(replayed.content, "Hello from the API!");
    assert.equal(replayed.status, 200);
    assert.equal(replayed.contentType, "application/json");
    assert.deepEqual(replayed.body, JSON.parse(JSON.stringify(replayed.data)));
    assert.equal(replayed.body?.choices[0]?.message.content, "Hello from the API!");
    assert.equal(replayed.requestId, null);
    assert.deepEqual(replayed.raw, { status: 200, body: replayed.body });
  });

  test("withResponse() of a served stream: the events in data, and a response whose body cannot be read", async () => {
    const request = { ...CHAT_REQUEST, stream: true as const, stream_options: { include_usage: true } };
    let runs = 0;
    const { result } = await recordAndReplay(
      (fetch, at) => wrapOpenAI(openAI(fetch), { reincarn8: at }),
      fakeApi(sse(TOOL_CALL_CHUNKS.map((data) => ({ data })), { done: true }), sse(TOOL_CALL_CHUNKS.map((data) => ({ data })), { done: true })),
      async (client) => {
        runs += 1;
        const { data, response } = await client.chat.completions.create(request).withResponse();
        const chunks = await readAll(data);
        if (runs === 1) {
          await readAll((await client.chat.completions.create(request).withResponse()).data);
          return { chunks: chunks.length, status: 0, contentType: null, text: "", asResponse: "" };
        }
        let text = "resolved";
        await response.text().catch((error: unknown) => {
          text = error instanceof Error ? error.message : String(error);
        });
        let asResponse = "resolved";
        await client.chat.completions
          .create(request)
          .asResponse()
          .catch((error: unknown) => {
            asResponse = error instanceof Error ? error.message : String(error);
          });
        return { chunks: chunks.length, status: response.status, contentType: response.headers.get("content-type"), text, asResponse };
      },
    );
    const replayed = value(result);
    assert.ok(replayed.chunks > 0);
    assert.equal(replayed.status, 200);
    assert.equal(replayed.contentType, "text/event-stream");
    assert.match(replayed.text, /has no HTTP body; read the stream with for await/);
    assert.match(replayed.asResponse, /has no HTTP body; read the stream with for await/);
  });

  test("withResponse() of a served Responses call: the body is the API's, without the client's output_text", async () => {
    const { result } = await recordAndReplay(
      (fetch, at) => wrapOpenAI(openAI(fetch), { reincarn8: at }),
      fakeApi(json(RESPONSE)),
      async (client) => {
        const { data, response } = await client.responses.create({ model: "gpt-4.1-mini", input: "Hi" }).withResponse();
        // Live, the client has read the body; served, it is the stand-in's.
        const body = response.bodyUsed ? {} : ((await response.json()) as Record<string, unknown>);
        return { outputText: data.output_text, body };
      },
    );
    const replayed = value(result);
    assert.equal(typeof replayed.outputText, "string");
    assert.equal("output_text" in replayed.body, false);
    assert.equal(replayed.body.id, "resp_recorded");
  });

  test("withResponse() of a served Anthropic call, and a served error rejects it", async () => {
    let runs = 0;
    const { result } = await recordAndReplay(
      (fetch, at) => wrapAnthropic(anthropic(fetch), { reincarn8: at }),
      fakeApi(json(MESSAGE), json({ type: "error", error: { type: "invalid_request_error", message: "bad" } }, 400)),
      async (client) => {
        runs += 1;
        const { data, response } = await client.messages.create(CLAUDE_REQUEST).withResponse();
        let failed = "resolved";
        await client.messages
          .create({ ...CLAUDE_REQUEST, max_tokens: 1 })
          .withResponse()
          .catch((error: unknown) => {
            failed = error instanceof Error ? error.constructor.name : String(error);
          });
        const body = response.bodyUsed ? {} : ((await response.json()) as Record<string, unknown>);
        return { id: data.id, body, failed, runs };
      },
    );
    const replayed = value(result);
    assert.equal(replayed.id, "msg_recorded");
    assert.equal(replayed.body.id, "msg_recorded");
    assert.equal(replayed.body.type, "message");
    assert.notEqual(replayed.failed, "resolved");
  });

  test("a stream with tool calls and usage replays chunk by chunk, and through the stream() helper", async () => {
    const request = { ...CHAT_REQUEST, stream: true as const, stream_options: { include_usage: true } };
    const { result, spans, cassette } = await recordAndReplay(
      (fetch, at) => wrapOpenAI(openAI(fetch), { reincarn8: at }),
      fakeApi(sse(TOOL_CALL_CHUNKS.map((data) => ({ data })), { done: true })),
      async (client) => readAll(await client.chat.completions.create(request)),
    );
    const chunks = value(result);
    assertServed(spans, cassette);
    // Recorded in three pieces (name, then '{"city":' and '"Paris"}'), the
    // tool call is served in one chunk, its arguments joined.
    assert.equal(chunks.filter((piece) => piece.choices.some((choice) => choice.delta.tool_calls !== undefined)).length, 1);
    const toolCall = chunks.flatMap((piece) => piece.choices.flatMap((choice) => choice.delta.tool_calls ?? []))[0];
    assert.deepEqual(toolCall, {
      index: 0,
      id: "call_1",
      type: "function",
      function: { name: "get_weather", arguments: '{"city":"Paris"}' },
    });
    assert.equal(chunks.at(-2)?.choices[0]?.finish_reason, "tool_calls");
    assert.deepEqual(chunks.at(-1)?.usage, { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 });

    const helper = await recordAndReplay(
      (fetch, at) => wrapOpenAI(openAI(fetch), { reincarn8: at }),
      fakeApi(sse(TOOL_CALL_CHUNKS.map((data) => ({ data })), { done: true })),
      async (client) => {
        const stream = client.chat.completions.stream({ ...CHAT_REQUEST, stream_options: { include_usage: true } });
        return stream.finalChatCompletion();
      },
    );
    assert.equal(helper.network, 0);
    const final = value(helper.result);
    assert.deepEqual(final.choices[0]?.message.tool_calls, [
      { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } },
    ]);
    assert.equal(final.choices[0]?.finish_reason, "tool_calls");
    assertServed(helper.spans, helper.cassette);
  });

  test("the parse() helper: the served completion is parsed as a live one is", async () => {
    const structured = {
      ...COMPLETION,
      choices: [{ ...COMPLETION.choices[0], message: { role: "assistant", content: '{"city":"Oslo"}', refusal: null } }],
    };
    const { result, spans, cassette, network } = await recordAndReplay(
      (fetch, at) => wrapOpenAI(openAI(fetch), { reincarn8: at }),
      fakeApi(json(structured), json(structured)),
      async (client) => {
        const parse = () => client.chat.completions.parse({ ...CHAT_REQUEST, response_format: PLACE_FORMAT });
        const { data, request_id } = await parse().withResponse();
        return { awaited: (await parse()).choices[0]?.message.parsed, data: data.choices[0]?.message.parsed, request_id };
      },
    );
    assert.equal(network, 0);
    assert.deepEqual(value(result), { awaited: { city: "Oslo" }, data: { city: "Oslo" }, request_id: null });
    assert.deepEqual(
      spans.filter((span) => span.kind === "llm").map((span) => span.output),
      cassette.spans.filter((span) => span.kind === "llm").map((span) => span.output),
    );
  });

  test("the parse() helper rejects with a served error, and leaves no unhandled rejection", async () => {
    const { result, network } = await recordAndReplay(
      (fetch, at) => wrapOpenAI(openAI(fetch), { reincarn8: at }),
      fakeApi(json({ error: { message: "Too many", type: "rate_limit" } }, 429)),
      async (client) => {
        try {
          await client.chat.completions.parse({ ...CHAT_REQUEST, response_format: PLACE_FORMAT });
          return "parsed";
        } catch (error) {
          return error instanceof OpenAI.RateLimitError ? error.status : error;
        }
      },
    );
    assert.equal(network, 0);
    assert.equal(value(result), 429);
  });

  test("a recorded API error is thrown again, as the client's own error class", async () => {
    const { result, spans } = await recordAndReplay(
      (fetch, at) => wrapOpenAI(openAI(fetch), { reincarn8: at }),
      fakeApi(json({ error: { message: "Invalid model", type: "invalid_request_error" } }, 400)),
      async (client) => {
        try {
          await client.chat.completions.create(CHAT_REQUEST);
          return "no error";
        } catch (error) {
          return error;
        }
      },
    );
    const error = value(result);
    assert.ok(error instanceof OpenAI.BadRequestError);
    assert.match(error.message, /Invalid model/);
    assert.equal(error.status, 400);
    assert.equal(Reflect.get(error, "reincarn8Replayed"), true);
    assert.equal(llmSpan(spans).status, "error");
    assert.equal(llmSpan(spans).error?.type, "BadRequestError");
  });
});

// --- OpenAI Responses --------------------------------------------------------

describe("openai responses in a replay", () => {
  test("a served response has the recorded output and output_text", async () => {
    const { result, spans, cassette, network } = await recordAndReplay(
      (fetch, at) => wrapOpenAI(openAI(fetch), { reincarn8: at }),
      fakeApi(json(RESPONSE)),
      async (client) => client.responses.create({ model: "gpt-4.1-mini", input: "Hi" }),
    );
    assert.equal(network, 0);
    const response = value(result);
    assert.equal(response.id, "resp_recorded");
    assert.equal(response.object, "response");
    assert.equal(response.status, "completed");
    assert.equal(response.model, RESPONSE.model);
    assert.deepEqual(response.output, RESPONSE.output);
    assert.equal(response.output_text, "Hi from Responses");
    assert.deepEqual(response.usage, { input_tokens: 20, output_tokens: 6, total_tokens: 26 });
    assertServed(spans, cassette);
  });

  test("the parse() helper: the served response is parsed by the request's format", async () => {
    const [item] = RESPONSE.output;
    const structured = {
      ...RESPONSE,
      output: [{ ...item, content: [{ type: "output_text", text: '{"city":"Oslo"}', annotations: [] }] }],
    };
    const { result, network } = await recordAndReplay(
      (fetch, at) => wrapOpenAI(openAI(fetch), { reincarn8: at }),
      fakeApi(json(structured)),
      async (client) => {
        const parsed = await client.responses.parse({
          model: "gpt-4.1-mini",
          input: "Where?",
          text: { format: { type: "json_schema", name: "place", strict: true, schema: PLACE } },
        });
        return { parsed: parsed.output_parsed, text: parsed.output_text };
      },
    );
    assert.equal(network, 0);
    assert.deepEqual(value(result), { parsed: { city: "Oslo" }, text: '{"city":"Oslo"}' });
  });

  test("a stream replays its events, and the responses.stream() helper accepts them", async () => {
    const raw = await recordAndReplay(
      (fetch, at) => wrapOpenAI(openAI(fetch), { reincarn8: at }),
      fakeApi(sse(responseEvents())),
      async (client) => readAll(await client.responses.create({ model: "gpt-4.1-mini", input: "Hi", stream: true })),
    );
    const events = value(raw.result);
    assert.equal(events[0]?.type, "response.created");
    assert.equal(events.at(-1)?.type, "response.completed");
    const text = events.flatMap((event) => (event.type === "response.output_text.delta" ? [event.delta] : [])).join("");
    assert.equal(text, "Hi from Responses");
    assertServed(raw.spans, raw.cassette);

    const helper = await recordAndReplay(
      (fetch, at) => wrapOpenAI(openAI(fetch), { reincarn8: at }),
      fakeApi(sse(responseEvents())),
      async (client) => client.responses.stream({ model: "gpt-4.1-mini", input: "Hi" }).finalResponse(),
    );
    assert.equal(helper.network, 0);
    const final = value(helper.result);
    // The helper parses output_text parts as it does live (adding parsed: null).
    assert.equal(final.id, "resp_recorded");
    assert.equal(final.output_text, "Hi from Responses");
    assert.deepEqual(
      final.output.map((item) => [item.type, item.id]),
      [["message", "msg_recorded"]],
    );
  });
});

// --- Anthropic Messages ------------------------------------------------------

describe("anthropic messages in a replay", () => {
  test("a served message is rebuilt with its usage split back into cache parts", async () => {
    const { result, spans, cassette, network } = await recordAndReplay(
      (fetch, at) => wrapAnthropic(anthropic(fetch), { reincarn8: at }),
      fakeApi(json(MESSAGE)),
      async (client) => client.messages.create(CLAUDE_REQUEST),
    );
    assert.equal(network, 0);
    assert.deepEqual(value(result), {
      id: "msg_recorded",
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "Hello from Claude!" }],
      model: CLAUDE_VERSION,
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 14, output_tokens: 6, cache_creation_input_tokens: 2, cache_read_input_tokens: 3 },
    });
    assertServed(spans, cassette);
  });

  test("a stream with text and a tool call replays, and the messages.stream() helper accepts it", async () => {
    const raw = await recordAndReplay(
      (fetch, at) => wrapAnthropic(anthropic(fetch), { reincarn8: at }),
      fakeApi(sse(messageEvents())),
      async (client) => readAll(await client.messages.create({ ...CLAUDE_REQUEST, stream: true })),
    );
    const events = value(raw.result);
    // The tool input as the model streamed it, spaces included, and no
    // reserved key in what the client hands over.
    const inputJson = events
      .map((event) =>
        event.type === "content_block_delta" && event.delta.type === "input_json_delta" ? event.delta.partial_json : "",
      )
      .join("");
    assert.equal(inputJson, '{"city": "Paris", "units": ["C"]}');
    const toolStart = events.find((event) => event.type === "content_block_start" && event.index === 1);
    assert.deepEqual(toolStart, {
      type: "content_block_start",
      index: 1,
      content_block: { type: "tool_use", id: "toolu_1", name: "get_weather", input: {} },
    });
    assert.deepEqual(
      events.map((event) => event.type),
      [
        "message_start",
        "content_block_start",
        "content_block_delta",
        "content_block_stop",
        "content_block_start",
        "content_block_delta",
        "content_block_stop",
        "message_delta",
        "message_stop",
      ],
    );
    assertServed(raw.spans, raw.cassette);

    const helper = await recordAndReplay(
      (fetch, at) => wrapAnthropic(anthropic(fetch), { reincarn8: at }),
      fakeApi(sse(messageEvents())),
      async (client) => client.messages.stream(CLAUDE_REQUEST).finalMessage(),
    );
    assert.equal(helper.network, 0);
    const final = value(helper.result);
    assert.deepEqual(final.content, [
      { type: "text", text: "Checking the weather." },
      { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Paris", units: ["C"] } },
    ]);
    assert.equal(final.stop_reason, "tool_use");
    assert.equal(final.usage.output_tokens, 12);
  });

  test("the beta tool runner: every turn is served, and its tool runs again", async () => {
    const turn = { ...MESSAGE, id: "msg_turn_1", stop_reason: "tool_use" };
    const toolUse = { ...turn, content: [{ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Oslo" } }] };
    const asked: string[] = [];
    const getWeather = betaTool({
      name: "get_weather",
      description: "Current weather for a city",
      inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      run: ({ city }) => {
        asked.push(city);
        return `14°C in ${city}`;
      },
    });
    const { result, spans, network } = await recordAndReplay(
      (fetch, at) => wrapAnthropic(anthropic(fetch), { reincarn8: at }),
      fakeApi(json(toolUse), json(MESSAGE)),
      async (client) =>
        (await readAll(client.beta.messages.toolRunner({ ...CLAUDE_REQUEST, tools: [getWeather] }))).map((reply) => reply.content),
    );
    assert.equal(network, 0);
    assert.deepEqual(value(result), [toolUse.content, MESSAGE.content]);
    assert.equal(spans.filter((span) => span.kind === "llm").length, 2);
    assert.deepEqual(asked, ["Oslo", "Oslo"]);
  });

  test("a beta message thread's turns are served", async () => {
    const { result, network } = await recordAndReplay(
      (fetch, at) => wrapAnthropic(anthropic(fetch), { reincarn8: at }),
      fakeApi(json(MESSAGE)),
      async (client) => {
        const { messages, ...params } = CLAUDE_REQUEST;
        return (await client.beta.messages.thread(params).send(messages)).content;
      },
    );
    assert.equal(network, 0);
    assert.deepEqual(value(result), MESSAGE.content);
  });

  test("beta.messages is served too", async () => {
    const { result, network } = await recordAndReplay(
      (fetch, at) => wrapAnthropic(anthropic(fetch), { reincarn8: at }),
      fakeApi(json(MESSAGE)),
      async (client) => client.beta.messages.create(CLAUDE_REQUEST),
    );
    assert.equal(network, 0);
    assert.deepEqual(value(result).content, MESSAGE.content);
  });
});

// --- Divergence, live calls --------------------------------------------------

describe("LLM calls that are not served", () => {
  test("a call before the replay point with another prompt rejects with ReplayDivergenceError", async () => {
    const recorder = createTestTrace();
    const recordingClient = wrapOpenAI(openAI(fakeApi(json(COMPLETION))), { reincarn8: recorder.at });
    await recorder.at.trace("agent", async () => {
      await recordingClient.chat.completions.create(CHAT_REQUEST);
      return recorder.at.span("finish", () => "done");
    });
    const cassette = toCassette(await recorder.sent());
    const finish = cassette.spans.find((span) => span.name === "finish") as CassetteSpan;

    const { at } = createTestTrace();
    const offline = noNetwork();
    const client = wrapOpenAI(openAI(offline.fetch), { reincarn8: at });
    const result = await at.replay({ cassette, fromSpanId: finish.spanId }, () =>
      at.trace("agent", async () => {
        await client.chat.completions.create({ ...CHAT_REQUEST, messages: [{ role: "user", content: "Bye" }] });
        return "unreachable";
      }),
    );
    assert.ok(!result.outcome.ok && result.outcome.error instanceof ReplayDivergenceError);
    assert.equal(result.outcome.error.divergence.kind, "input_mismatch");
    assert.equal(offline.calls(), 0);
  });

  test("after the replay point the call runs live, recorded even with no server", async () => {
    const recorder = createTestTrace();
    const recordingClient = wrapOpenAI(openAI(fakeApi(json(COMPLETION))), { reincarn8: recorder.at });
    await recorder.at.trace("agent", async () => {
      await recorder.at.span("plan", () => "plan");
      return recordingClient.chat.completions.create(CHAT_REQUEST);
    });
    const cassette = toCassette(await recorder.sent());
    const plan = cassette.spans.find((span) => span.name === "plan") as CassetteSpan;

    const { createReincarn8With } = await import("../src/tracer");
    const at = createReincarn8With({ logger: () => {} }, { env: {}, onBeforeExit: () => () => {} });
    let requests = 0;
    const live = wrapOpenAI(
      openAI(async () => {
        requests += 1;
        return json({ ...COMPLETION, id: "chatcmpl-live" })();
      }),
      { reincarn8: at },
    );
    const result = await at.replay({ cassette, fromSpanId: plan.spanId }, () =>
      at.trace("agent", async () => {
        await at.span("plan", () => "plan");
        return live.chat.completions.create(CHAT_REQUEST);
      }),
    );
    assert.equal(requests, 1);
    assert.equal(value(result).id, "chatcmpl-live");
    assert.deepEqual(
      result.steps.map((step) => [step.kind, step.mode, step.status]),
      [
        ["agent", "live", "ok"],
        ["function", "live", "ok"],
        ["llm", "live", "ok"],
      ],
    );
    assert.equal(result.inputsVerified, true);
    assert.deepEqual(result.divergences, []);
  });
});

// --- Round trips: rebuilt events read back to the recorded output ------------

async function roundTrip(adapter: LlmAdapter, output: unknown, attributes: JsonObject = {}, params?: Record<string, unknown>) {
  const { at, sent } = createTestTrace();
  const tracer = tracerOf(at);
  assert.ok(tracer !== undefined);
  const span = tracer.startSpan({ name: "round-trip", kind: "llm", newTrace: true });
  assert.ok(span !== undefined);
  const call: RecordedLlmCall = {
    spanId: "a".repeat(16),
    output,
    model: "model-1",
    startTime: "2026-01-01T00:00:00.000Z",
    attributes,
    usage: { inputTokens: 10, outputTokens: 4 },
  };
  const accumulator = adapter.createStreamAccumulator();
  for (const event of adapter.replayEvents(call, params)) {
    accumulator.add(event);
  }
  accumulator.finish(span, true);
  span.end({ ok: true, value: undefined });
  const exported = only(await sent(), "round-trip");
  assert.deepEqual(exported.output, output);
  return exported;
}

describe("stream accumulators read rebuilt events back to the recorded output", () => {
  test("openai chat: content, refusal, tool calls, two choices", async () => {
    await roundTrip(openAIAdapter, { role: "assistant", content: "Hello" });
    await roundTrip(openAIAdapter, { role: "assistant", content: "", refusal: "I can't" });
    await roundTrip(openAIAdapter, {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "a", arguments: '{"x":1}' } },
        { id: "call_2", type: "function", function: { name: "b", arguments: "{}" } },
      ],
    });
    const two = await roundTrip(
      openAIAdapter,
      [
        { role: "assistant", content: "one" },
        { role: "assistant", content: "two" },
      ],
      { "gen_ai.response.finish_reasons": ["stop", "length"] },
      { stream_options: { include_usage: true } },
    );
    assert.equal(two.inputTokens, 10);
    assert.deepEqual(two.attributes?.["gen_ai.response.finish_reasons"], ["stop", "length"]);
  });

  test("openai responses: messages, function calls, other items", async () => {
    const exported = await roundTrip(openAIResponsesAdapter, [
      { type: "reasoning", id: "rs_1", summary: [] },
      {
        type: "message",
        id: "msg_1",
        status: "completed",
        role: "assistant",
        content: [
          { type: "output_text", text: "Hi", annotations: [{ type: "url_citation", url: "https://example.com" }] },
          { type: "refusal", refusal: "no" },
        ],
      },
      { type: "function_call", id: "fc_1", call_id: "call_1", name: "f", arguments: '{"a":1}', status: "completed" },
    ]);
    assert.equal(exported.status, "ok");
  });

  test("anthropic: text with citations, tool use, thinking, redacted thinking", async () => {
    await roundTrip(
      anthropicAdapter,
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Let me think", signature: "sig" },
          { type: "redacted_thinking", data: "xyz" },
          { type: "text", text: "See", citations: [{ type: "char_location", cited_text: "a" }] },
          {
            type: "tool_use",
            id: "toolu_1",
            name: "f",
            input: { nested: { list: [1, "two"] } },
            [TOOL_INPUT_JSON_KEY]: '{ "nested": {"list": [1.0, "two"]} }',
          },
          { type: "tool_use", id: "toolu_2", name: "g", input: {}, [TOOL_INPUT_JSON_KEY]: "{}" },
        ],
      },
      { "gen_ai.usage.cache_read.input_tokens": 3 },
    );
  });
});

describe("anthropic tool input text in a replay", () => {
  function recordedCall(content: unknown[]): RecordedLlmCall {
    return {
      spanId: "b".repeat(16),
      output: { role: "assistant", content },
      model: "claude-test",
      startTime: "2026-01-01T00:00:00.000Z",
      attributes: {},
      usage: { inputTokens: 5, outputTokens: 2 },
    };
  }

  function streamedInputJson(call: RecordedLlmCall): string[] {
    return anthropicAdapter
      .replayEvents(call, undefined)
      .filter((event): event is { delta: { type: string; partial_json: string } } => {
        const delta = (event as { delta?: { type?: unknown } }).delta;
        return delta?.type === "input_json_delta";
      })
      .map((event) => event.delta.partial_json);
  }

  test("a recording from before the text was kept is written out with JSON.stringify", () => {
    const call = recordedCall([{ type: "tool_use", id: "toolu_1", name: "f", input: { b: 1, a: [2.5] } }]);
    assert.deepEqual(streamedInputJson(call), ['{"b":1,"a":[2.5]}']);
  });

  test("the text is sent only when it says what the recorded input says", () => {
    // Paris against Oslo: not used. 1.0 against 1, and a cut-off input kept
    // as text: used as they are.
    const call = recordedCall([
      { type: "tool_use", id: "toolu_1", name: "f", input: { city: "Oslo" }, [TOOL_INPUT_JSON_KEY]: '{"city": "Paris"}' },
      { type: "tool_use", id: "toolu_2", name: "g", input: { n: 1 }, [TOOL_INPUT_JSON_KEY]: '{"n": 1.0}' },
      { type: "tool_use", id: "toolu_3", name: "h", input: "{\"cut", [TOOL_INPUT_JSON_KEY]: "{\"cut" },
    ]);
    assert.deepEqual(streamedInputJson(call), ['{"city":"Oslo"}', '{"n": 1.0}', '{"cut']);
  });

  test("a served message, streamed or not, never carries the reserved key", () => {
    const call = recordedCall([
      { type: "text", text: "Checking." },
      { type: "tool_use", id: "toolu_1", name: "f", input: { city: "Oslo" }, [TOOL_INPUT_JSON_KEY]: '{"city": "Oslo"}' },
    ]);
    const served = anthropicAdapter.replayResponse(call, undefined);
    assert.deepEqual((served as { content: unknown }).content, [
      { type: "text", text: "Checking." },
      { type: "tool_use", id: "toolu_1", name: "f", input: { city: "Oslo" } },
    ]);
    const texts = JSON.stringify(anthropicAdapter.replayEvents(call, undefined));
    assert.equal(texts.includes(TOOL_INPUT_JSON_KEY), false);
    // The recording is not changed by serving it.
    assert.equal((call.output as { content: Array<Record<string, unknown>> }).content[1]?.[TOOL_INPUT_JSON_KEY], '{"city": "Oslo"}');
  });
});
