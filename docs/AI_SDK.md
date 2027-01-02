# Tracing the Vercel AI SDK

`@reincarn8/sdk` records an [AI SDK](https://ai-sdk.dev) agent with two
calls:

- `reincarn8Middleware()` records every model call as an `llm` span;
- `traceTools()` records every tool execution as a `tool` span.

Recorded runs can then be [replayed](REPLAY.md) from any step. It works
with `ai` 6 and 7.

## Quickstart

```ts
import { openai } from "@ai-sdk/openai";
import { reincarn8Middleware, createReincarn8, traceTools } from "@reincarn8/sdk";
import { generateText, jsonSchema, stepCountIs, tool, wrapLanguageModel } from "ai";

const r8 = createReincarn8(); // reads REINCARN8_API_KEY

const model = wrapLanguageModel({ model: openai("gpt-4.1-mini"), middleware: reincarn8Middleware() });
const tools = traceTools({
  weather: tool({
    description: "The current weather in a city",
    inputSchema: jsonSchema<{ city: string }>({ type: "object", properties: { city: { type: "string" } }, required: ["city"] }),
    execute: async ({ city }) => `${city}: 12C, light rain`,
  }),
});

const answer = await r8.trace("weather-agent", async () => {
  const result = await generateText({ model, tools, prompt: "Do I need an umbrella in Oslo?", stopWhen: stepCountIs(3) });
  return result.text;
});
await r8.shutdown();
```

`streamText` works the same way. Both functions take
`{ reincarn8 }` to record into a given Reincarn8. Without it, they use
the most recently created one.

## What is recorded

**Each model call (`doGenerate` or `doStream`) is one `llm` span.**
- **Name:** `chat <modelId>`.
- **Provider:** `model.provider` up to its first dot, so `openai.chat` is recorded as `openai`.
- **Input:**
  - the prompt;
  - the tools, as their name, description and input schema;
  - `toolChoice`, the sampling settings, `responseFormat`, `seed`, `reasoning` and `providerOptions`.
- **Never recorded:** headers and the abort signal.
- **Bytes in a prompt**, such as an image's data, are recorded as `{ "reincarn8.bytes": <length>, "sha256": "<hex>" }`. The same file always gives the same input.
- **Output:** the call's content parts (text, reasoning, tool calls, tool results, sources).
  - Each tool call's `input` is kept as the exact text the model sent.
- **Model:** the response's model id.
- **Token usage:** the input and output totals. The input total (`inputTokens.total`) counts every prompt token, cached ones included.
- **SDK attributes:**

  | Attribute | Value |
  | --- | --- |
  | `gen_ai.usage.cache_read.input_tokens` | `inputTokens.cacheRead`, the prompt tokens read from the provider's cache, when the provider reports it |
  | `gen_ai.usage.cache_creation.input_tokens` | `inputTokens.cacheWrite`, the prompt tokens written to the provider's cache, when the provider reports it |
  | `reincarn8.ai_sdk.finish_reason` | `{ unified, raw }` |
  | `reincarn8.ai_sdk.usage` | the full usage, nested as the AI SDK reports it |
  | `reincarn8.ai_sdk.response` | `{ id, modelId, timestamp }`, with `timestamp` as an ISO string |
  | `reincarn8.ai_sdk.provider_metadata` | the provider metadata |
  | `reincarn8.ai_sdk.structured_output_parts` | which content parts are the structured output, as their indices, when the provider says so (`structuredOutputText`, `ai` 7): OpenAI's models can write drafts before the final answer |

  The OpenAI and Anthropic wrappers also record the cache write split by TTL, the service tier and Anthropic's speed mode (`anthropic.usage.cache_creation.*`, `openai.usage.cache_creation.*`, `reincarn8.llm.service_tier`, `reincarn8.llm.speed`). This integration records none of them: the provider package it was checked against (`@ai-sdk/openai-compatible` 3.0.105 with `@ai-sdk/provider` 4.0.40) does not report them in the usage or provider metadata. It does map OpenAI's `cache_write_tokens` to `inputTokens.cacheWrite`, so the cache write total is recorded. `@ai-sdk/openai` and `@ai-sdk/anthropic` were not checked: they are not installed here. Whatever a provider puts in `usage.raw` is kept, untouched, in `reincarn8.ai_sdk.usage`.

**A stream passes through unchanged.** It is read only as fast as the caller reads it. Its span ends with the stream:
- if the stream fails, or the caller cancels it, the span is marked `reincarn8.stream.incomplete`;
- if the stream carries an `error` part, the span's status is `error`.

**Each tool execution is one `tool` span.**
- It is named after the tool's key in the tool set.
- Its input is the tool's input, the first argument of `execute`.
- A tool without `execute` is left as it is.
- A tool runs where the model call that asked for it was made, even when the stream is read outside the trace that started it.
- **A tool that streams its result** (its `execute` is an async generator, or returns another async iterable) is recorded as the AI SDK reads it:
  - the output is the last value it yielded, which is what the AI SDK takes as the result. The preliminary values before it are not recorded;
  - the span ends when the generator does, and spans opened in the generator are inside it;
  - if the generator throws, the span has that error and no output;
  - if the AI SDK stops reading it early, as it can when the run is aborted, the output is the last value read, and the span is marked `reincarn8.stream.incomplete`;
  - if the iterable cannot be followed, because it is frozen, the span has no output, and `reincarn8.output.source` is `async_iterable`.
- **A failed call:** the error's type, message, stack and HTTP status (an `APICallError`'s `statusCode`). For an `APICallError`, also its `isRetryable`, as `reincarn8.ai_sdk.error.retryable`: it is not always derived from the status (a failed fetch has no status and is retryable). The URL, request and response bodies, headers and `data` are not recorded.

## Replay

In a replay, a model call before the replay point is served from the recording and never reaches the model.
- **A served `generateText` step** gets the recorded:
  - content;
  - finish reason;
  - usage;
  - provider metadata;
  - response id, model id and timestamp;
  - `structuredOutputText`, so that `Output.object` parses the same text as in the live run.
- **A served `streamText` step** gets these parts, rebuilt from the recording:
  1. `stream-start`;
  2. `response-metadata`;
  3. each text and reasoning part as start, delta and end;
  4. each tool call's input as `tool-input-*` parts, followed by the call itself;
  5. `finish`.
- **A served span records no usage:** nothing was spent.
- **A recorded error** is thrown again.
- **A recorded `APICallError`** is thrown as one the AI SDK takes for its own: `APICallError.isInstance` holds, but `instanceof APICallError` does not.
  - It has the recorded message, stack and `statusCode`, and `isRetryable` as recorded. In a recording without it, `isRetryable` is derived from the status as `APICallError` does (408, 409, 429, 5xx), and is false with no status either.
  - Its `url` is empty, and it has no request or response body: they were not recorded.
  - So the AI SDK's retry loop (`maxRetries`, 2 by default) retries it as it did live, and each retry is served from the next recorded attempt. A call that failed, then succeeded, is served as a success. Three failures end in the AI SDK's own `RetryError`, over the three served errors.
  - **Without the wait.** Its `responseHeaders` hold only `retry-after-ms: 0`, so the AI SDK retries at once instead of waiting 2 s, then 4 s. The retry count, their order and the final error are the live run's; only the wait is skipped.
  - A retry the recording does not have (say, recorded with `maxRetries: 0`) diverges with a `ReplayDivergenceError`. Like every replay error it has `isRetryable: false`, so it is never retried.

Tools follow the usual [replay rules](REPLAY.md):
- **Before the replay point:** a tool is served from the recording. Parallel calls of one tool are matched by their input, whatever order they start in.
  - A tool that streamed its result gives only its last value, or throws its recorded error. `streamText` then has no `preliminary` tool results for it. The model is sent the same result as in the live run.
  - A replay that needs the result of a tool cut short, or of one that could not be followed, is refused before it starts, with `not_replayable`. A replay from that tool runs it again. A replay from an earlier step runs it only if it is in `liveTools`.
- **After the replay point:** a tool runs live only if it is in `liveTools`, or if its input matches a recorded call, which is then served. Otherwise it is blocked with a `ReplayBlockedError`. The AI SDK returns that error to the model as the tool's result.

## Versions and limits

- **Supported versions:** `ai` 7 (language model specification v4) and `ai` 6 (specification v3), with the same code. In JavaScript, `ai` 6 works with `@reincarn8/sdk` 0.6.0 too; its TypeScript types need a newer one.
- **`ai` 5 (specification v2) is not supported.** It reports the usage and the finish reason in another shape.
- **What `ai` 6 does differently, with or without Reincarn8:**
  - when a run is aborted, it still reads a tool that streams its result to the end, so the tool's span is whole;
  - a tool that returns a generator object, instead of being a generator function, fails;
  - `@ai-sdk/openai-compatible` 2 does not report OpenAI's `cache_write_tokens`.
- **This package's types import nothing from the AI SDK.**
  - `reincarn8Middleware()` is typed by its own shape, which is assignable to `LanguageModelV4Middleware`.
  - `traceTools()` returns the tool set with the type it was given.
- **Provider metadata, usage and response details are SDK attributes.** Strings in them are cut to 256 characters, so a long one replays cut.
- **Bytes are recorded only as their hash.** A model call that returned a file as bytes cannot be served: the AI SDK fails with `Invalid data content`. A file returned as base64 text is recorded, and is served.
- **Gateway errors are thrown again as plain errors.** The AI Gateway's `GatewayError` subclasses are not rebuilt, so the AI SDK does not retry a served one.
- **An error inside a stream that has started** (an `error` part after output) is recorded on the span, but the AI SDK's stream retries (`StreamProviderError`) are not rebuilt in a replay.
- **A streamed result nobody reads is not recorded at all.** The tool's span is sent when the reading ends. The AI SDK always reads the result; code that calls a traced `execute` itself and drops what it returned has no span for that call.
- **A streamed tool's preliminary results are not recorded**, so a replay cannot show them again. Only its last value is.
