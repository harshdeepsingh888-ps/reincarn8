import assert from "node:assert/strict";
import test from "node:test";

import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";

import { wrapAnthropic, wrapOpenAI } from "../src/index";
import type { Reincarn8 } from "../src/types";
import { toCassette } from "./helpers/cassette";
import { createTestTrace } from "./helpers/test-trace";

/**
 * A wrapped client's copies, from withOptions(), are wrapped too: a copy
 * builds its resources afresh, without the original's traced methods, so a
 * request sent through one (Pydantic AI's per-request max_retries does this
 * in Python) was neither recorded nor served.
 */

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function counting(reply: () => Response): { fetch: Fetch; calls: () => number } {
  let calls = 0;
  return {
    fetch: async () => {
      calls += 1;
      return reply();
    },
    calls: () => calls,
  };
}

const json = (body: unknown) => () =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

const CHAT = json({
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1767225600,
  model: "gpt-4o",
  choices: [{ index: 0, message: { role: "assistant", content: "Sunny" }, finish_reason: "stop", logprobs: null }],
  usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
});

const MESSAGE = json({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-4-5",
  content: [{ type: "text", text: "Sunny" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 5, output_tokens: 1 },
});

interface Case {
  name: string;
  reply: () => Response;
  client: (fetch: Fetch, at: Reincarn8) => { withOptions: (options: { maxRetries: number }) => unknown };
  call: (copy: unknown) => Promise<unknown>;
}

const CASES: Case[] = [
  {
    name: "OpenAI chat.completions",
    reply: CHAT,
    client: (fetch, at) =>
      wrapOpenAI(new OpenAI({ apiKey: "sk-test", baseURL: "http://openai.test/v1", fetch, maxRetries: 0 }), { reincarn8: at }),
    call: (copy) => (copy as OpenAI).chat.completions.create({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
  },
  {
    name: "Anthropic beta.messages",
    reply: MESSAGE,
    client: (fetch, at) =>
      wrapAnthropic(new Anthropic({ apiKey: "sk-ant-test", baseURL: "http://anthropic.test", fetch, maxRetries: 0 }), {
        reincarn8: at,
      }),
    call: (copy) =>
      (copy as Anthropic).beta.messages.create({
        model: "claude-sonnet-4-5",
        max_tokens: 64,
        messages: [{ role: "user", content: "hi" }],
      }),
  },
];

for (const { name, reply, client, call } of CASES) {
  test(`${name}: a withOptions copy records, and a full replay through one makes no request`, async () => {
    const recorder = createTestTrace();
    const live = counting(reply);
    const recording = client(live.fetch, recorder.at);
    await recorder.at.trace("agent", () => call(recording.withOptions({ maxRetries: 1 })));
    assert.equal(live.calls(), 1);
    const cassette = toCassette(await recorder.sent());
    assert.deepEqual(
      cassette.spans.map((span) => span.kind),
      ["agent", "llm"],
    );

    const replayer = createTestTrace();
    const offline = counting(() => {
      throw new Error("a replayed call must not reach the network");
    });
    const replaying = client(offline.fetch, replayer.at);
    const result = await replayer.at.replay({ cassette }, () =>
      replayer.at.trace("agent", () => call(replaying.withOptions({ maxRetries: 1 }))),
    );
    assert.ok(result.outcome.ok, String(result.outcome.ok ? "" : result.outcome.error));
    assert.equal(offline.calls(), 0);
    assert.deepEqual(
      result.steps.filter((step) => step.kind === "llm").map((step) => step.mode),
      ["cached"],
    );
  });
}

test("a copy keeps its options, copies of copies are wrapped, and wrapping twice wraps once", async () => {
  const recorder = createTestTrace();
  const live = counting(CHAT);
  const client = wrapOpenAI(new OpenAI({ apiKey: "sk-test", baseURL: "http://openai.test/v1", fetch: live.fetch }), {
    reincarn8: recorder.at,
  });
  const patched = client.withOptions;
  wrapOpenAI(client, { reincarn8: recorder.at });
  assert.equal(client.withOptions, patched);

  const copy = client.withOptions({ maxRetries: 3, timeout: 7000 });
  const again = copy.withOptions({ maxRetries: 0 });
  assert.notEqual(copy, client);
  assert.equal(copy.maxRetries, 3);
  assert.equal(copy.timeout, 7000);
  assert.equal(again.maxRetries, 0);
  await recorder.at.trace("agent", async () => {
    for (const each of [copy, again]) {
      await each.chat.completions.create({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });
    }
  });
  const cassette = toCassette(await recorder.sent());
  assert.deepEqual(
    cassette.spans.map((span) => span.kind),
    ["agent", "llm", "llm"],
  );
});
