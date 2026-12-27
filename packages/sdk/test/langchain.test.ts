import assert from "node:assert/strict";
import test, { describe } from "node:test";

import OpenAI from "openai";

import { ReplayDivergenceError, wrapChatOpenAI } from "../src/index";
import type { Reincarn8, ExportedSpan } from "../src/types";
import { createTestTrace } from "./helpers/test-trace";

/**
 * wrapChatOpenAI on LangChain.js's ChatOpenAI. @langchain/openai is not
 * installed: the classes below have the parts of its 1.9.1 that make the
 * client and call it (dist/chat_models/base.js, completions.js, responses.js
 * and index.js), over the real openai client and a fake fetch. The helper was
 * also run against the packages themselves; see README.md, "LangChain.js".
 */

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type Fields = { model: string; configuration: { fetch: Fetch; baseURL: string }; useResponsesApi?: boolean; completions?: Caller; responses?: Caller };
type CallOptions = Record<string, unknown>;

/** BaseChatOpenAI: the client is made at the first call, and kept. */
class Caller {
  client?: OpenAI;
  clientsMade = 0;
  constructor(readonly fields: Fields) {}

  _getClientOptions(options: CallOptions | undefined): CallOptions {
    if (!this.client) {
      this.clientsMade += 1;
      this.client = new OpenAI({ apiKey: "sk-langchain-test", ...this.fields.configuration, maxRetries: 0 });
    }
    return { ...options };
  }
}

class Completions extends Caller {
  async invoke(content: string, call: CallOptions = {}): Promise<unknown> {
    const options = this._getClientOptions({ headers: { "x-call": "1" } });
    const request = { model: this.fields.model, messages: [{ role: "user" as const, content }], ...call };
    const chat = (this.client as OpenAI).chat.completions;
    // completionWithRetry: a JSON schema goes through parse().
    const made = "response_format" in call ? await chat.parse(request as never, options) : await chat.create(request, options);
    return (made as OpenAI.ChatCompletion).choices[0]?.message;
  }
}

class Responses extends Caller {
  async invoke(input: string): Promise<unknown> {
    const options = this._getClientOptions({});
    return (await (this.client as OpenAI).responses.create({ model: this.fields.model, input }, options)).output_text;
  }
}

/** ChatOpenAI: withConfig makes a new model from the fields of the first. */
class ChatOpenAI extends Caller {
  readonly completions: Completions;
  readonly responses: Responses;
  defaultOptions: CallOptions = {};
  constructor(fields: Fields) {
    super(fields);
    this.completions = (fields.completions as Completions | undefined) ?? new Completions(fields);
    this.responses = (fields.responses as Responses | undefined) ?? new Responses(fields);
  }

  withConfig(config: CallOptions): ChatOpenAI {
    const model = new ChatOpenAI(this.fields);
    model.defaultOptions = { ...this.defaultOptions, ...config };
    return model;
  }

  bindTools(tools: unknown[]): ChatOpenAI {
    return this.withConfig({ tools });
  }

  invoke(content: string): Promise<unknown> {
    return this.fields.useResponsesApi ? this.responses.invoke(content) : this.completions.invoke(content, this.defaultOptions);
  }
}

/** ChatXAI and ChatDeepSeek: the caller is the model, and withConfig (core's Runnable) keeps it. */
class ChatDeepSeek extends Completions {
  withConfig(config: CallOptions): { bound: ChatDeepSeek; config: CallOptions } {
    return { bound: this, config };
  }
}

const TOOL = { type: "function", function: { name: "get_weather", parameters: { type: "object", properties: {} } } };
const PLACE = { type: "json_schema", json_schema: { name: "place", schema: { type: "object", properties: { city: { type: "string" } } } } };

interface FakeApi {
  fields: Fields;
  requests: Array<{ url: string; body: Record<string, unknown> }>;
}

/** The API behind the model: a completion that says what it was asked, or a response. */
function fakeApi(extra: Partial<Fields> = {}): FakeApi {
  const requests: FakeApi["requests"] = [];
  const fetch: Fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ url, body });
    const reply = url.endsWith("/responses")
      ? {
          id: "resp_1",
          object: "response",
          status: "completed",
          model: "gpt-5-mini",
          output: [{ type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "Hi", annotations: [] }] }],
          usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
        }
      : {
          id: "chatcmpl_1",
          object: "chat.completion",
          created: 1_767_225_600,
          model: "gpt-4.1-mini",
          choices: [{ index: 0, message: { role: "assistant", content: '{"city":"Oslo"}' }, finish_reason: "stop" }],
          usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
        };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { requests, fields: { model: "gpt-4.1-mini", configuration: { fetch, baseURL: "http://openai.test/v1" }, ...extra } };
}

function llmSpans(spans: readonly ExportedSpan[]): ExportedSpan[] {
  return spans.filter((span) => span.kind === "llm");
}

/** Records `run`, then replays all of it. Both must give the same value, and the replay must make no request. */
async function recordAndReplay(api: FakeApi, run: (at: Reincarn8) => Promise<unknown>) {
  const { at } = createTestTrace();
  const agent = () => at.trace("agent", () => run(at));
  const recorded = await at.record(agent);
  assert.ok(recorded.outcome.ok, String(recorded.outcome.ok ? "" : recorded.outcome.error));
  const requests = api.requests.length;
  const replayed = await at.replay({ cassette: recorded.cassette }, agent);
  assert.ok(replayed.outcome.ok, String(replayed.outcome.ok ? "" : replayed.outcome.error));
  assert.deepEqual(JSON.parse(JSON.stringify(replayed.outcome.value)), JSON.parse(JSON.stringify(recorded.outcome.value)));
  assert.equal(api.requests.length, requests, "the replay made no request");
  return { spans: recorded.cassette.spans.filter((span) => span.kind === "llm"), agent, at, cassette: recorded.cassette };
}

describe("wrapChatOpenAI", () => {
  test("records each call as an llm span, with the client the model makes", async () => {
    const api = fakeApi();
    const { at, sent } = createTestTrace();
    const model = new ChatOpenAI(api.fields);
    assert.equal(wrapChatOpenAI(model, { reincarn8: at }), model);
    assert.equal(model.completions.client, undefined, "wrapping makes no client: a model may be made before its key is set");

    await model.invoke("one");
    await model.invoke("two");

    const spans = llmSpans(await sent());
    assert.deepEqual(
      spans.map((span) => [span.name, span.provider, span.inputTokens, span.outputTokens]),
      [
        ["chat gpt-4.1-mini", "openai", 7, 2],
        ["chat gpt-4.1-mini", "openai", 7, 2],
      ],
    );
    assert.equal(model.completions.clientsMade, 1);
    assert.equal(api.requests.length, 2);
  });

  test("a model bindTools or withConfig makes is recorded too, however many times", async () => {
    const api = fakeApi();
    const { spans } = await recordAndReplay(api, (at) =>
      wrapChatOpenAI(new ChatOpenAI(api.fields), { reincarn8: at }).bindTools([TOOL]).withConfig({ temperature: 0 }).invoke("hi"),
    );
    assert.equal(spans.length, 1);
    assert.deepEqual(api.requests[0]?.body.tools, [TOOL]);
    assert.equal(api.requests[0]?.body.temperature, 0);
  });

  test("structured output, which goes through the client's parse(), is recorded and replayed", async () => {
    const api = fakeApi();
    const { spans } = await recordAndReplay(api, (at) =>
      wrapChatOpenAI(new ChatOpenAI(api.fields), { reincarn8: at }).withConfig({ response_format: PLACE }).invoke("Where?"),
    );
    assert.equal(spans.length, 1);
  });

  test("the Responses API is recorded and replayed", async () => {
    const api = fakeApi({ useResponsesApi: true });
    const { spans } = await recordAndReplay(api, (at) => wrapChatOpenAI(new ChatOpenAI(api.fields), { reincarn8: at }).invoke("hi"));
    assert.equal(spans.length, 1);
    assert.match(api.requests[0]?.url ?? "", /\/responses$/);
  });

  test("a model that makes its calls itself is recorded and replayed", async () => {
    const api = fakeApi();
    const { spans } = await recordAndReplay(api, (at) => {
      const model = wrapChatOpenAI(new ChatDeepSeek(api.fields), { reincarn8: at });
      const bound = model.withConfig({ tags: ["a"] });
      assert.equal(bound.bound, model);
      return bound.bound.invoke("hi");
    });
    assert.equal(spans.length, 1);
  });

  test("wrapping twice records each call once", async () => {
    const api = fakeApi();
    const { at, sent } = createTestTrace();
    const model = wrapChatOpenAI(wrapChatOpenAI(new ChatOpenAI(api.fields), { reincarn8: at }), { reincarn8: at });
    await model.invoke("hi");
    await model.bindTools([]).invoke("hi");
    assert.equal(llmSpans(await sent()).length, 2);
  });

  test("a call the recording does not have diverges", async () => {
    const api = fakeApi();
    let question = "hi";
    const { at, agent, cassette } = await recordAndReplay(api, (tracer) =>
      wrapChatOpenAI(new ChatOpenAI(api.fields), { reincarn8: tracer }).invoke(question),
    );
    question = "something else";
    const { outcome } = await at.replay({ cassette }, agent);
    assert.ok(!outcome.ok && outcome.error instanceof ReplayDivergenceError);
  });

  test("anything but a ChatOpenAI is refused, by name", () => {
    const chain = { withConfig: () => chain };
    for (const wrong of [chain, undefined, null, "gpt-4.1-mini"]) {
      assert.throws(() => wrapChatOpenAI(wrong as never), { name: "TypeError", message: /^wrapChatOpenAI: model must be a ChatOpenAI/ });
    }
  });
});
