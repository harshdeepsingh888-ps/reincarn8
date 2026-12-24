import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { describe } from "node:test";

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
  type GenerateContentParameters,
} from "./helpers/genai";

/**
 * fixtures/contract/genai-calls.json and genai-cost.json: Gemini replies,
 * the span both SDKs record for them and the response a replay serves,
 * through the real @google/genai client on a fake transport.
 */

const CONTRACT = join(__dirname, "..", "..", "..", "fixtures", "contract");

interface CallCase {
  name: string;
  method: "generateContent" | "generateContentStream";
  vertexai?: boolean;
  automaticTool?: { declaration: Record<string, unknown>; response: Record<string, unknown> };
  request: GenerateContentParameters;
  replies: GenAIReply[];
  expected: {
    name: string;
    status: string;
    error?: { type: string; message: string };
    provider: string;
    model: string;
    inputTokens: number;
    outputTokens?: number;
    input: unknown;
    output?: unknown;
    attributes: Record<string, unknown>;
  };
  served: unknown;
}

interface CostCase {
  name: string;
  vertexai?: boolean;
  model: string;
  usageMetadata: Record<string, unknown>;
  span: { provider: string; inputTokens: number; outputTokens: number; attributes: Record<string, unknown> };
}

function cases<T>(file: string): T[] {
  return (JSON.parse(readFileSync(join(CONTRACT, file), "utf8")) as { cases: T[] }).cases;
}

const skip = genAISkipReason();

describe("fixtures/contract/genai-calls.json", { skip }, () => {
  for (const call of cases<CallCase>("genai-calls.json")) {
    test(call.name, async () => {
      const genai = await loadGenAI();
      const tool =
        call.automaticTool === undefined
          ? undefined
          : automaticTool(call.automaticTool.declaration, call.automaticTool.response);
      const agent = (api: FakeGenAI) => async (at: Reincarn8) => {
        const client = wrappedClient(genai, api, { reincarn8: at, vertexai: call.vertexai });
        // A copy: the client may change what it is given.
        const request = structuredClone(call.request);
        if (tool !== undefined) {
          request.config = { ...request.config, tools: [tool] };
        }
        return call.method === "generateContent"
          ? readable(await client.models.generateContent(request))
          : (await collect(await client.models.generateContentStream(request))).map(readable);
      };

      const api = new FakeGenAI(...call.replies);
      const recorded = await recordRun(agent(api));
      assert.equal(api.requests.length, call.replies.length);
      assert.deepEqual(recorded.live, call.served, "what the caller got live");

      assert.equal(recorded.spans.length, 1);
      const span = recorded.spans[0]!;
      const { expected } = call;
      const attributes = { ...expected.attributes };
      if (call.method === "generateContentStream") {
        attributes["reincarn8.genai.chunks"] = call.served;
      }
      assert.deepEqual(
        {
          name: span.name,
          status: span.status,
          ...(span.error === undefined ? {} : { error: { type: span.error.type, message: span.error.message } }),
          provider: span.provider,
          model: span.model,
          inputTokens: span.inputTokens,
          ...(span.outputTokens === undefined ? {} : { outputTokens: span.outputTokens }),
          input: span.input,
          ...(span.output === undefined ? {} : { output: span.output }),
          attributes: span.attributes,
        },
        { ...expected, attributes },
      );

      const offline = new FakeGenAI();
      const runs = tool?.runs;
      const replayed = await replayRun(recorded.cassette, agent(offline));
      assert.equal(offline.requests.length, 0);
      assert.equal(tool?.runs, runs, "a replayed call does not run the client's tools");
      assert.deepEqual(replayed.value, call.served, "what the caller gets in a replay");
      const served = replayed.spans[0]!;
      assert.equal(served.name, expected.name);
      assert.equal(served.status, expected.status);
      assert.equal(served.error?.message, expected.error?.message);
      assert.deepEqual(served.output, span.output);
      assert.equal(served.inputTokens, undefined, "a served call spent nothing");
      assert.equal(served.attributes?.["reincarn8.genai.usage_scope"], undefined);
      // So that the replay's own trace can be replayed.
      for (const key of ["reincarn8.genai.response", "reincarn8.genai.chunks"]) {
        assert.deepEqual(served.attributes?.[key], span.attributes?.[key], key);
      }
    });
  }
});

describe("fixtures/contract/genai-cost.json", { skip }, () => {
  for (const usage of cases<CostCase>("genai-cost.json")) {
    test(usage.name, async () => {
      const genai = await loadGenAI();
      const api = new FakeGenAI({
        candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        usageMetadata: usage.usageMetadata,
        modelVersion: usage.model,
      });
      const { spans } = await recordRun((at) =>
        wrappedClient(genai, api, { reincarn8: at, vertexai: usage.vertexai }).models.generateContent({
          model: usage.model,
          contents: "Hi",
        }),
      );
      const span = spans[0]!;
      const pricing = Object.fromEntries(
        Object.entries(span.attributes ?? {}).filter(
          ([key]) => key.startsWith("gen_ai.usage.") || key === "reincarn8.llm.service_tier",
        ),
      );
      assert.equal(span.model, usage.model);
      assert.deepEqual(
        { provider: span.provider, inputTokens: span.inputTokens, outputTokens: span.outputTokens, attributes: pricing },
        usage.span,
      );
    });
  }
});
