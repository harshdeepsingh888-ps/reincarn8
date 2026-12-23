# Mastra

[Mastra](https://mastra.ai) agents work with Reincarn8 in two ways:

1. **No code:** Mastra's OpenTelemetry exporter sends its traces to the
   server's OTLP endpoint. You can inspect them, but not replay them.
2. **Record and replay:** give the agent a model wrapped with
   `reincarn8Middleware()` and wrap each tool's `execute` with
   `traceToolExecute`. Runs are then recorded like any other, and replay
   from any step.

Checked end to end against `@mastra/core` 1.91.0, `ai` 7.1.18 and
`@mastra/otel-exporter` 1.7.1: generate and stream; record, full replay,
and replay from a step with a refused and an allowed tool; `maxRetries`;
OTLP over http/json and http/protobuf. CI does not install Mastra.

## 1. No code: Mastra's traces over OTLP

`@mastra/otel-exporter` exports Mastra's own spans, with the OpenTelemetry
GenAI attributes the server reads (see [OTLP.md](OTLP.md)). Install it and
the OTLP exporter for the protocol you pick
(`@opentelemetry/exporter-trace-otlp-http` for `http/json`,
`@opentelemetry/exporter-trace-otlp-proto` for `http/protobuf`), then:

```ts
import { Mastra } from "@mastra/core";
import { Observability } from "@mastra/observability";
import { OtelExporter } from "@mastra/otel-exporter";

const exporter = new OtelExporter({
  provider: {
    custom: {
      endpoint: "http://127.0.0.1:4000/otlp/v1/traces",
      protocol: "http/json", // Mastra's default; "http/protobuf" works too
      headers: { Authorization: `Bearer ${process.env.REINCARN8_API_KEY}` },
    },
  },
});

export const mastra = new Mastra({
  agents: { weatherAgent },
  observability: new Observability({
    configs: { otel: { serviceName: "weather-agent", exporters: [exporter] } },
  }),
});
```

Each run is a trace: the agent at the root, an `llm` span per model call
("chat gpt-4.1", with the model, tokens, input and output), and a `tool`
span per tool call ("execute_tool get_weather", with its arguments and
result). Mastra's internal spans show up too, as `function` spans
(`model_generation`, `agent_step`, `model_chunk`, `processor_run`, ...).

These traces can be inspected, compared and priced, but **not replayed**:
like every OTLP trace, their spans do not record their place in the run,
so replay refuses them with `not_replayable`. To replay, record with the
SDK as below.

## 2. Record and replay

Pass a model **instance** wrapped with the AI SDK middleware, and wrap
each tool's `execute`:

```ts
import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { createOpenAI } from "@ai-sdk/openai";
import { wrapLanguageModel } from "ai";
import { createReincarn8, reincarn8Middleware, traceToolExecute } from "@reincarn8/sdk";
import { z } from "zod";

const r8 = createReincarn8();
const openai = createOpenAI();

const getWeather = createTool({
  id: "get_weather",
  description: "The current weather in a city",
  inputSchema: z.object({ city: z.string() }),
  execute: traceToolExecute("get_weather", async ({ city }) => lookUpWeather(city), { reincarn8: r8 }),
});

const weatherAgent = new Agent({
  name: "weather",
  instructions: "You answer weather questions.",
  model: wrapLanguageModel({ model: openai("gpt-4.1"), middleware: reincarn8Middleware({ reincarn8: r8 }) }),
  tools: { getWeather },
});

const answer = () => r8.trace("ask", async () => (await weatherAgent.generate("Umbrella in Oslo?")).text);
```

Mastra calls the model directly (`doGenerate` and `doStream`, not
`generateText`), and the middleware records both. Each model call is an
`llm` span and each tool execution a `tool` span, with only the tool's
arguments as its input: `execute`'s second argument (Mastra's context)
is passed through but never recorded. Replay works as for any agent
(see [REPLAY.md](REPLAY.md)):

```ts
const result = await r8.replay({ sourceTraceId, fromSpanId, liveTools: ["get_weather"] }, answer);
```

Mastra adds its own metadata to every prompt message, under
`providerOptions.mastra`, including a timestamp that changes on every
run. The middleware leaves that namespace out of the input it records
and compares, so the same prompt replays; the model still receives it.

## Caveats

- **Use `agent.generate` in replays and cassette tests.** `agent.stream`
  swallows errors: a replay that diverges ends "successfully" with an
  empty text, and only `result.divergences` and `result.calls` show what
  happened. `cassetteTest` still fails on such a divergence; with
  `r8.replay`, check `divergences`.
- **A blocked tool goes back to the model.** Mastra turns a tool's error
  into a tool result for the model rather than ending the run. So a tool
  refused in a replay (not in `liveTools`) is shown to the model as an
  error, and the run goes on; the replay still reports it in
  `calls.blocked` and `steps`.
- **Memory.** Mastra's memory (message history, semantic recall, working
  memory, generated titles) reads the thread from your storage, so a
  replay's prompt includes what the thread holds now, not what it held
  when the run was recorded, and diverges. Replay with a fresh thread, or
  with memory off. Semantic recall's embedding calls and title
  generation do not go through your wrapped model.
- **Model fallbacks.** With a list of models, Mastra moves to the next one
  after an error, including a replay error. Use a single model in
  replays.
- **`maxRetries` is safe.** Mastra retries a failed model call when
  `maxRetries` is above 0, unless the error says `isRetryable: false`.
  Reincarn8's replay errors do, so a diverging replay fails at once
  instead of retrying the call live.
- **Tool inputs are recorded after validation.** Mastra parses a tool's
  input with its `inputSchema` before calling `execute`, so Zod defaults
  and transforms are already applied to what is recorded.
- **Model router strings** (`model: "openai/gpt-4.1"`) are not supported:
  there is no model instance to wrap. Pass an AI SDK model instead.
