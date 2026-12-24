import assert from "node:assert/strict";

import type { CallableTool, GenerateContentParameters, GoogleGenAI, GoogleGenAIOptions } from "@google/genai";

import { wrapGenAI, type GenAIWrapperOptions } from "../../src/index";
import type { Cassette, ReplayResult } from "../../src/replay/types";
import type { ExportedSpan, Reincarn8 } from "../../src/types";
import { toCassette } from "./cassette";
import { createTestTrace, type TestTrace } from "./test-trace";

/**
 * Why the tests of the real @google/genai client do not run on this Node,
 * or false: 3.12.0 is for Node 22 and later, and the SDK's own floor is
 * lower. The package is imported only by loadGenAI, inside those tests, so
 * that the files which name it still load on Node 20.
 */
export function genAISkipReason(nodeVersion: string = process.versions.node): string | false {
  const major = Number(nodeVersion.split(".")[0]);
  return major >= 22 ? false : `@google/genai 3.12.0 needs Node >= 22 (this is ${nodeVersion})`;
}

export type GenAIModule = typeof import("@google/genai");

export function loadGenAI(): Promise<GenAIModule> {
  return import("@google/genai");
}

/** One HTTP reply of the fake API: a JSON body, a list of streamed events, or anything else as a Response. */
export type GenAIReply = Record<string, unknown> | unknown[] | Response | Error;

function toResponse(reply: GenAIReply): Response {
  if (reply instanceof Response) {
    return reply;
  }
  // A header the caller sees live and a recording must not hold.
  if (Array.isArray(reply)) {
    const events = reply.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
    return new Response(events, { status: 200, headers: { "content-type": "text/event-stream", "x-live": "1" } });
  }
  return new Response(JSON.stringify(reply), {
    status: 200,
    headers: { "content-type": "application/json", "x-live": "1" },
  });
}

/** Answers the API's requests with `replies`, in order; a request past the last one fails the test. */
export class FakeGenAI {
  /** The JSON body of each request. */
  readonly requests: Array<Record<string, unknown>> = [];
  private readonly replies: GenAIReply[];

  constructor(...replies: GenAIReply[]) {
    this.replies = replies;
  }

  readonly fetch = async (_url: unknown, init?: { body?: unknown }): Promise<Response> => {
    this.requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const reply = this.replies.shift();
    if (reply === undefined) {
      throw new Error("the API was asked for more than this test has replies for");
    }
    if (reply instanceof Error) {
      throw reply;
    }
    return toResponse(reply);
  };
}

export interface ClientOptions extends GenAIWrapperOptions {
  vertexai?: boolean;
}

/** A real, wrapped GoogleGenAI client on the fake API. */
export function wrappedClient(genai: GenAIModule, api: FakeGenAI, options: ClientOptions): GoogleGenAI {
  const { vertexai, ...wrapper } = options;
  const init: GoogleGenAIOptions = {
    apiKey: "test-key",
    httpOptions: { baseUrl: "http://genai.test", fetch: api.fetch as typeof globalThis.fetch },
    ...(vertexai === true ? { vertexai: true } : {}),
  };
  return wrapGenAI(new genai.GoogleGenAI(init), wrapper);
}

export interface RecordedRun<T> {
  live: T;
  /** The llm spans of the live run. */
  spans: ExportedSpan[];
  cassette: Cassette;
  recorder: TestTrace;
}

/** Runs `agent` in a trace, with a client per run. */
export async function recordRun<T>(agent: (at: Reincarn8) => Promise<T>): Promise<RecordedRun<T>> {
  const recorder = createTestTrace();
  const live = await recorder.at.trace("agent", () => agent(recorder.at));
  const sent = await recorder.sent();
  assert.deepEqual(recorder.problems, []);
  return { live, spans: sent.filter((span) => span.kind === "llm"), cassette: toCassette(sent), recorder };
}

export interface ReplayedRun<T> {
  value: T;
  result: ReplayResult<T>;
  spans: ExportedSpan[];
  /** The replay's own trace, as a recording. */
  cassette: Cassette;
}

/** Replays `agent` against the cassette, everything served; fails on a divergence. */
export async function replayRun<T>(
  cassette: Cassette,
  agent: (at: Reincarn8) => Promise<T>,
): Promise<ReplayedRun<T>> {
  const replayer = createTestTrace();
  const result = await replayer.at.replay({ cassette }, () => replayer.at.trace("agent", () => agent(replayer.at)));
  assert.deepEqual(replayer.problems, []);
  assert.deepEqual(result.divergences, []);
  if (!result.outcome.ok) {
    throw result.outcome.error;
  }
  const sent = (await replayer.sent()).filter((span) => span.traceId === result.traceId);
  return {
    value: result.outcome.value as T,
    result: result as ReplayResult<T>,
    spans: sent.filter((span) => span.kind === "llm"),
    cassette: toCassette(sent),
  };
}

/** What a caller can read of a response as JSON, but for the HTTP headers, which a recording leaves out. */
export function readable(response: unknown): unknown {
  const json = JSON.parse(JSON.stringify(response)) as Record<string, unknown>;
  if (json.sdkHttpResponse !== undefined) {
    json.sdkHttpResponse = { headers: {} };
  }
  return json;
}

export async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of stream) {
    items.push(item);
  }
  return items;
}

/** A tool the client runs itself, and how often it did. */
export function automaticTool(
  declaration: Record<string, unknown>,
  response: Record<string, unknown>,
): CallableTool & { runs: number } {
  return {
    runs: 0,
    tool: async () => ({ functionDeclarations: [declaration] }),
    async callTool(calls) {
      this.runs += calls.length;
      return calls.map((call) => ({ functionResponse: { name: call.name ?? "", response } }));
    },
  };
}

export type { GenerateContentParameters };
