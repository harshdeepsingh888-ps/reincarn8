import assert from "node:assert/strict";
import test, { describe } from "node:test";

import OpenAI from "openai";

import { wrapOpenAI } from "../src/index";
import type { Reincarn8 } from "../src/types";
import type { ExportedSpan } from "../src/types";
import { createTestTrace } from "./helpers/test-trace";

/**
 * The OpenAI Agents SDK's model calls through a wrapOpenAI-wrapped client,
 * recorded and then served in a replay. The Agents SDK is not installed:
 * this copies the exact call pattern of OpenAIResponsesModel in
 * @openai/agents-openai 0.25.0 (openai/openai-agents-js tag v0.25.0,
 * 95101bece1ba5cfc92686ed93d2fda3f964cd0ba,
 * packages/agents-openai/src/openaiResponsesModel.ts, lines 1669-1703 for
 * the call, 1479-1494 for withAttachedResponseRequestId and 1453-1477 for
 * attachOpenAIResponseRequestId), onto the real
 * openai client over a fake fetch.
 */

const MODEL = "gpt-4.1-mini";
const RESPONSE = {
  id: "resp_agents",
  object: "response",
  created_at: 1_767_225_600,
  status: "completed",
  model: "gpt-4.1-mini-2025-04-14",
  output: [
    {
      type: "message",
      id: "msg_agents",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "Take an umbrella", annotations: [] }],
    },
  ],
  usage: {
    input_tokens: 30,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 4,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 34,
  },
  error: null,
  incomplete_details: null,
};

const MESSAGE = RESPONSE.output[0] as (typeof RESPONSE.output)[number];
const PART = { item_id: "msg_agents", output_index: 0, content_index: 0 };
const EVENTS = [
  ["response.created", { response: { ...RESPONSE, status: "in_progress", output: [], usage: null } }],
  ["response.output_item.added", { output_index: 0, item: { ...MESSAGE, status: "in_progress", content: [] } }],
  ["response.content_part.added", { ...PART, part: { type: "output_text", text: "", annotations: [] } }],
  ["response.output_text.delta", { ...PART, delta: "Take an " }],
  ["response.output_text.delta", { ...PART, delta: "umbrella" }],
  ["response.output_text.done", { ...PART, text: "Take an umbrella" }],
  ["response.content_part.done", { ...PART, part: MESSAGE.content[0] }],
  ["response.output_item.done", { output_index: 0, item: MESSAGE }],
  ["response.completed", { response: RESPONSE }],
].map(([type, fields], sequence) => ({ type: type as string, sequence_number: sequence, ...(fields as object) }));

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** The one llm span sent. */
function llmSpan(spans: readonly ExportedSpan[]): ExportedSpan {
  const llm = spans.filter((span) => span.kind === "llm");
  assert.equal(llm.length, 1, `expected one llm span, got ${llm.length}`);
  return llm[0] as ExportedSpan;
}

/** A Response with its url set, as fetch sets it (a constructed one has ""). */
function fetched(response: Response, url: string): Response {
  Object.defineProperty(response, "url", { value: url });
  return response;
}

/** Answers every request the same way, and counts them. */
function fakeApi(stream: boolean): { fetch: Fetch; requests: number } {
  const api = { requests: 0, fetch: (async () => new Response()) as Fetch };
  api.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    api.requests += 1;
    if (stream) {
      const body = EVENTS.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
      return fetched(
        new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream", "x-request-id": "req_agents" },
        }),
        url,
      );
    }
    return fetched(
      new Response(JSON.stringify(RESPONSE), {
        status: 200,
        headers: { "content-type": "application/json", "x-request-id": "req_agents" },
      }),
      url,
    );
  };
  return api;
}

function client(fetch: Fetch, at: Reincarn8): OpenAI {
  return wrapOpenAI(new OpenAI({ apiKey: "sk-agents-test", baseURL: "http://openai.test/v1", fetch, maxRetries: 0 }), {
    reincarn8: at,
  });
}

// --- OpenAIResponsesModel's code, as it is in 0.25.0 ----------------------

type StreamWithRequestId = Promise<AsyncIterable<unknown>> & {
  withResponse?: () => Promise<{ data: AsyncIterable<unknown>; response?: { url?: string } | null; request_id?: string | null }>;
};
type PromiseWithMetadata = Promise<unknown> & {
  withResponse?: () => Promise<{ data: unknown; response?: { url?: string } | null }>;
};

/** TERMINAL_RESPONSES_STREAM_EVENT_TYPES (lines 1358-1364). */
const TERMINAL = new Set(["response.completed", "response.failed", "response.incomplete", "response.error", "error"]);

/** withAttachedResponseRequestId (lines 1479-1494): sets _request_id on the terminal event's response. */
async function* withAttachedResponseRequestId(
  stream: AsyncIterable<unknown>,
  requestId: string | undefined,
): AsyncIterable<unknown> {
  for await (const event of stream) {
    const type = (event as { type?: string }).type;
    if (typeof type === "string" && TERMINAL.has(type)) {
      const response = (event as { response?: object }).response;
      if (response && typeof response === "object" && requestId) {
        if (!(response as { _request_id?: string })._request_id) {
          try {
            Object.defineProperty(response, "_request_id", { value: requestId, enumerable: false });
          } catch {
            // As in the SDK: a frozen response is left as it is.
          }
        }
      }
    }
    yield event;
  }
}

/** The body of OpenAIResponsesModel's #fetchResponse after the request is built (lines 1669-1703). */
async function fetchResponse(
  openai: OpenAI,
  stream: boolean,
  endpointMetadata: { requestURL?: string } | undefined,
): Promise<{ response: unknown }> {
  const requestOptions = { signal: new AbortController().signal, maxRetries: 0 };
  const requestData = { model: MODEL, input: [{ role: "user", content: "Umbrella in Oslo?" }], stream };
  const responsePromise = (openai.responses.create as (body: unknown, options: unknown) => unknown)(
    requestData,
    requestOptions,
  ) as StreamWithRequestId | PromiseWithMetadata;

  let response: unknown;
  if (stream) {
    const withResponse = (responsePromise as StreamWithRequestId).withResponse;
    if (typeof withResponse === "function") {
      const streamedResponse = await withResponse.call(responsePromise);
      if (endpointMetadata) {
        endpointMetadata.requestURL = streamedResponse.response?.url;
      }
      response = withAttachedResponseRequestId(streamedResponse.data, streamedResponse.request_id ?? undefined);
    } else {
      response = await responsePromise;
    }
  } else {
    const withResponse = (responsePromise as PromiseWithMetadata).withResponse;
    if (endpointMetadata && typeof withResponse === "function") {
      const receivedResponse = await withResponse.call(responsePromise);
      endpointMetadata.requestURL = receivedResponse.response?.url;
      response = receivedResponse.data;
    } else {
      response = await responsePromise;
    }
  }
  return { response };
}

/** How the model then reads a streamed response: every event, the text, and the final response. */
async function readStream(response: unknown): Promise<{ types: string[]; text: string; final: unknown }> {
  const types: string[] = [];
  let text = "";
  let final: unknown;
  for await (const event of response as AsyncIterable<{ type: string; delta?: string; response?: unknown }>) {
    types.push(event.type);
    if (event.type === "response.output_text.delta") {
      text += event.delta ?? "";
    }
    if (event.type === "response.completed") {
      final = event.response;
    }
  }
  return { types, text, final };
}

function outputText(response: unknown): string {
  const output = (response as typeof RESPONSE).output;
  return output.flatMap((item) => item.content.map((part) => part.text)).join("");
}

// --- The tests --------------------------------------------------------------

describe("OpenAIResponsesModel's call pattern over wrapOpenAI", () => {
  for (const withMetadata of [false, true]) {
    test(`non-streaming${withMetadata ? ", with endpoint metadata (withResponse)" : ""}: recorded, then served`, async () => {
      const { at, sent } = createTestTrace();
      const live = fakeApi(false);
      const agent = (openai: OpenAI) => () =>
        at.trace("agent", async () => {
          const metadata = withMetadata ? ({} as { requestURL?: string }) : undefined;
          const { response } = await fetchResponse(openai, false, metadata);
          return { text: outputText(response), id: (response as { id: string }).id, url: metadata?.requestURL };
        });

      const recorded = await at.record(agent(client(live.fetch, at)));
      assert.ok(recorded.outcome.ok);
      assert.equal(recorded.outcome.value.text, "Take an umbrella");
      assert.equal(recorded.outcome.value.url, withMetadata ? "http://openai.test/v1/responses" : undefined);
      assert.equal(live.requests, 1);
      const span = llmSpan(await sent());
      assert.equal(span.kind, "llm");
      assert.equal(span.status, "ok");

      const served = fakeApi(false);
      const replayed = await at.replay({ cassette: recorded.cassette }, agent(client(served.fetch, at)));
      assert.ok(replayed.outcome.ok, String(!replayed.outcome.ok && replayed.outcome.error));
      assert.equal(served.requests, 0);
      assert.equal(replayed.outcome.value.text, "Take an umbrella");
      assert.equal(replayed.outcome.value.id, "resp_agents");
      // A served call has no HTTP response; the SDK reads response?.url.
      assert.equal(replayed.outcome.value.url, undefined);
      assert.deepEqual(replayed.steps.filter((step) => step.kind === "llm").map((step) => step.mode), ["cached"]);
    });
  }

  test("streaming: withResponse(), then for await over data, recorded, then served", async () => {
    const { at, sent } = createTestTrace();
    const live = fakeApi(true);
    const agent = (openai: OpenAI) => () =>
      at.trace("agent", async () => {
        const metadata: { requestURL?: string } = {};
        const { response } = await fetchResponse(openai, true, metadata);
        const read = await readStream(response);
        return {
          ...read,
          url: metadata.requestURL,
          requestId: (read.final as { _request_id?: string } | undefined)?._request_id,
        };
      });

    const recorded = await at.record(agent(client(live.fetch, at)));
    assert.ok(recorded.outcome.ok, String(!recorded.outcome.ok && recorded.outcome.error));
    const expectedTypes = EVENTS.map((event) => event.type);
    assert.deepEqual(recorded.outcome.value.types, expectedTypes);
    assert.equal(recorded.outcome.value.text, "Take an umbrella");
    assert.equal(recorded.outcome.value.url, "http://openai.test/v1/responses");
    assert.equal(recorded.outcome.value.requestId, "req_agents");
    assert.equal(live.requests, 1);
    const span = llmSpan(await sent());
    assert.equal(span.status, "ok");

    const served = fakeApi(true);
    const replayed = await at.replay({ cassette: recorded.cassette }, agent(client(served.fetch, at)));
    assert.ok(replayed.outcome.ok, String(!replayed.outcome.ok && replayed.outcome.error));
    assert.equal(served.requests, 0);
    // The recording keeps the output, not each chunk: a served stream has one
    // delta per text part. The SDK only adds the deltas up.
    const servedTypes = expectedTypes.filter((type, i) => type !== "response.output_text.delta" || expectedTypes[i - 1] !== type);
    assert.deepEqual(replayed.outcome.value.types, servedTypes);
    assert.equal(replayed.outcome.value.text, "Take an umbrella");
    assert.equal(outputText(replayed.outcome.value.final), "Take an umbrella");
    // No HTTP response and no request id when served; the SDK handles both.
    assert.equal(replayed.outcome.value.url, undefined);
    assert.equal(replayed.outcome.value.requestId, undefined);
    assert.deepEqual(replayed.steps.filter((step) => step.kind === "llm").map((step) => step.mode), ["cached"]);
  });
});
