# OpenTelemetry (OTLP) ingestion

Reincarn8 accepts traces from any OpenTelemetry SDK or collector, over OTLP/HTTP, in protobuf or JSON:
- the OpenTelemetry Python and JavaScript SDKs;
- the Vercel AI SDK's telemetry;
- OpenInference instrumentations (LangChain, LlamaIndex, CrewAI, DSPy and others; see below);
- the OpenTelemetry Collector;
- any other OTLP exporter.

OTLP spans go through the same validation, limits, idempotent storage and locks as [`POST /v1/spans`](INGESTION_API.md). They show in the viewer like SDK traces.

```text
POST /otlp/v1/traces
Authorization: Bearer <Reincarn8 API key>
Content-Type: application/x-protobuf   (or application/json)
```

Both encodings are converted the same way, so a span is stored the same whichever one it arrives in. A body may be compressed with gzip, deflate or br.

## Configure an exporter

Most exporters read the standard environment variables:

```bash
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4000/otlp/v1/traces
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<your Reincarn8 API key>
```

- **The endpoint.** `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4000/otlp` works too: exporters add `/v1/traces` to it.
- **The header value.** It is percent-encoded, as the specification says, so the space after `Bearer` is `%20`.
- **The protocol.** `http/protobuf` and `http/json` both work. gRPC is not served, so set this when your exporter's default is `grpc`.

Each example below is complete: it sends one GenAI `chat` span, waits for the export, and prints the trace's link.
Set `REINCARN8_API_KEY` in your shell first.

In Python, install `opentelemetry-sdk` and `opentelemetry-exporter-otlp-proto-http`, which sends protobuf:

```python
import os

from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

provider = TracerProvider(resource=Resource.create({"service.name": "my-agent"}))
provider.add_span_processor(
    BatchSpanProcessor(
        OTLPSpanExporter(
            endpoint="http://127.0.0.1:4000/otlp/v1/traces",
            headers={"Authorization": f"Bearer {os.environ['REINCARN8_API_KEY']}"},
        )
    )
)
trace.set_tracer_provider(provider)  # instrumentations use the global provider

with trace.get_tracer("my-agent").start_as_current_span("chat gpt-4o-mini") as span:
    span.set_attribute("gen_ai.operation.name", "chat")
    span.set_attribute("gen_ai.provider.name", "openai")
    span.set_attribute("gen_ai.request.model", "gpt-4o-mini")
    span.set_attribute("gen_ai.usage.input_tokens", 12)
    span.set_attribute("gen_ai.usage.output_tokens", 8)
    trace_id = format(span.get_span_context().trace_id, "032x")

provider.shutdown()  # sends what is still queued; without it a short script exits first and sends nothing
print(f"Trace {trace_id}: http://localhost:4000/traces/{trace_id}")
```

In JavaScript, `@opentelemetry/exporter-trace-otlp-proto` sends protobuf and `@opentelemetry/exporter-trace-otlp-http` sends JSON. Both work; the `-grpc` exporter does not. Install `@opentelemetry/api`, `@opentelemetry/sdk-node` and one of them:

```ts
import { trace } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";

const sdk = new NodeSDK({
  serviceName: "my-agent",
  traceExporter: new OTLPTraceExporter({
    url: "http://127.0.0.1:4000/otlp/v1/traces",
    headers: { Authorization: `Bearer ${process.env.REINCARN8_API_KEY}` },
  }),
});
sdk.start();

const span = trace.getTracer("my-agent").startSpan("chat gpt-4o-mini", {
  attributes: {
    "gen_ai.operation.name": "chat",
    "gen_ai.provider.name": "openai",
    "gen_ai.request.model": "gpt-4o-mini",
    "gen_ai.usage.input_tokens": 12,
    "gen_ai.usage.output_tokens": 8,
  },
});
const traceId = span.spanContext().traceId;
span.end();

// shutdown() sends what is still queued; without it a short script exits first and sends nothing.
sdk.shutdown().then(() => console.log(`Trace ${traceId}: http://localhost:4000/traces/${traceId}`));
```

Open the printed link with the server's viewer: the trace has one `llm` span, `chat gpt-4o-mini`, with its model,
provider and token counts.

### With curl

The same span as OTLP/JSON, with no SDK. The ids are hex, and the times are nanoseconds since 1970 as strings, as
the OTLP/JSON encoding has them:

```bash
NOW=$(date +%s)
curl -s -X POST http://127.0.0.1:4000/otlp/v1/traces \
  -H "Authorization: Bearer $REINCARN8_API_KEY" \
  -H "Content-Type: application/json" \
  --data-binary @- <<EOF
{"resourceSpans": [{
  "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "curl"}}]},
  "scopeSpans": [{"spans": [{
    "traceId": "5b8efff798038103d269b633813fc60c",
    "spanId": "eee19b7ec3c1b174",
    "name": "chat gpt-4o-mini",
    "startTimeUnixNano": "${NOW}000000000",
    "endTimeUnixNano": "$((NOW + 1))000000000",
    "attributes": [
      {"key": "gen_ai.operation.name", "value": {"stringValue": "chat"}},
      {"key": "gen_ai.provider.name", "value": {"stringValue": "openai"}},
      {"key": "gen_ai.request.model", "value": {"stringValue": "gpt-4o-mini"}},
      {"key": "gen_ai.usage.input_tokens", "value": {"intValue": "12"}},
      {"key": "gen_ai.usage.output_tokens", "value": {"intValue": "8"}}
    ]
  }]}]
}]}
EOF
# {}
```

`{}` means every span was stored. Open http://localhost:4000/traces/5b8efff798038103d269b633813fc60c. Sending
the same span again stores nothing twice; change `traceId` (32 hex characters) and `spanId` (16) for a new trace.
What else the server can answer is in [What the server answers](#what-the-server-answers).

### Vercel AI SDK telemetry

**AI SDK 7** (`ai` 7.x) moved its OpenTelemetry support into a separate package. The per-call option alone exports
nothing: register the integration once, with an OpenTelemetry SDK started as above:

```bash
npm install @ai-sdk/otel
```

```ts
import { OpenTelemetry } from "@ai-sdk/otel";
import { registerTelemetry } from "ai";

registerTelemetry(new OpenTelemetry());
```

Every call then exports spans, with or without a per-call option. The per-call `telemetry` option (AI SDK 7's name
for `experimental_telemetry`, which still works but is deprecated) now only narrows that:
`telemetry: { isEnabled: false }` leaves a call out, and `telemetry: { recordInputs: false, recordOutputs: false }`
leaves its prompts and responses out of the spans.

The spans follow the OpenTelemetry GenAI conventions (instrumentation scope `gen_ai`, no `ai.*` attributes). Each call
becomes a trace of:
- `invoke_agent <model>`: an `agent` span;
- `step 1`, `step 2`, ... (`agent_step`): `function` spans, one per step;
- `chat <model>`: an `llm` span for each model call, with its tokens;
- `execute_tool <name>`: a `tool` span for each tool call.

**AI SDK 5 and 6** export with the per-call option alone (`experimental_telemetry: { isEnabled: true }`), and their
spans carry `ai.*` attributes instead: `ai.generateText` (or `ai.streamText`, ...) is an `agent` span, each model call
(`ai.generateText.doGenerate` / `doStream`) an `llm` span, and each `ai.toolCall` a `tool` span (see the `kind` row in
[How spans are mapped](#how-spans-are-mapped)).

To also replay these runs, use [`reincarn8Middleware` and `traceTools`](AI_SDK.md) instead. OTLP traces cannot be replayed (see below).

### OpenInference instrumentations

[OpenInference](https://github.com/Arize-ai/openinference) instrumentations trace many Python and JavaScript frameworks and SDKs, for example:
- LangChain and LangGraph;
- LlamaIndex;
- CrewAI;
- DSPy;
- the OpenAI and Anthropic SDKs (`openinference-instrumentation-openai`, `openinference-instrumentation-anthropic`).

They record OpenInference attributes (`openinference.span.kind`, `llm.model_name`, `llm.token_count.*`, `input.value`, `llm.input_messages.*` and others) instead of the GenAI semantic conventions. Reincarn8 maps these too, so their spans get a kind, a model, token counts, an input and an output with no Reincarn8 code. Point the OpenTelemetry exporter at Reincarn8 as above, then turn on the instrumentation:

```python
from openinference.instrumentation.langchain import LangChainInstrumentor

LangChainInstrumentor().instrument(tracer_provider=provider)
```

What is mapped:
- **Kind.** `LLM` → `llm`, `TOOL` → `tool`, `AGENT` → `agent`, and `RETRIEVER`, `EMBEDDING` and `RERANKER` → `retrieval`. `CHAIN`, the steps between, and every other kind → `function`.
- **LLM messages.** An `llm` span's input and output are its flattened `llm.input_messages` and `llm.output_messages`, rebuilt into an array of messages (`role`, `content`, `name`, `tool_call_id`, `tool_calls`) that the viewer shows as a transcript. Content items become blocks: `text`, `image` (with its `url`), reasoning as `thinking`, and an ordered `tool_use` item as a `tool_use` block. The attributes used are removed, so a long conversation stays under the 256-attribute limit.
- **Other input and output.** `input.value` and `output.value`. With an `input.mime_type` / `output.mime_type` of `application/json` the value is parsed whatever JSON it holds; otherwise text that starts with `{` or `[` is parsed when it is JSON, as for the other attributes. The mime types stay in the attributes. An `llm` span with messages keeps `input.value` and `output.value` in the attributes too.
- **Token counts and cache.** `llm.token_count.prompt` and `llm.token_count.completion`. The OpenInference specification makes the cache counts part of the prompt count, so the prompt count is `inputTokens` as it is, and `llm.token_count.prompt_details.cache_read` and `cache_write` are copied to the names cost estimation reads. See [INGESTION_API.md](INGESTION_API.md#other-names-over-otlp).

The attribute names were checked against the OpenInference specification and its `openinference-semantic-conventions` package 0.1.48 (commit [`bbb1f6d`](https://github.com/Arize-ai/openinference/tree/bbb1f6d117977913c112287f0c0bf91dccd871ae/spec)). The mapping is tested with spans written to that specification, not with each framework's instrumentation.

When a span carries both GenAI (`gen_ai.*`) and OpenInference attributes, as with OpenInference's `OPENINFERENCE_ENABLE_GENAI_SEMCONV`, each field comes from `gen_ai.*` first. The OpenInference attributes that were not used stay in the attributes.

## Capturing prompts and responses

Most instrumentations record the calls, models and token counts by default, but some leave out the prompts and responses, because they can hold personal or sensitive data. Then an `llm` span has no input or output, and the viewer says so. Turn content capture on in the instrumentation; Reincarn8 has nothing to set. These settings were checked in each project's documentation on 2026-12-23, for the versions named.

- **OpenTelemetry GenAI instrumentations for Python** (`opentelemetry-instrumentation-openai-v2` 2.4b0). Off by default. To record content on spans, opt in to the latest GenAI conventions and choose spans:

  ```sh
  export OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental
  export OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=span_only
  ```

  `span_and_event` records it on events too. Without the opt-in, `true` records content on log events only, which Reincarn8 does not receive.
- **OpenTelemetry GenAI instrumentations for JavaScript** (`@opentelemetry/instrumentation-openai` 0.25.0). Off by default (`no_content`). Pass `captureContent: 'span_only'` to the instrumentation, or set `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=SPAN_ONLY`. The older boolean values no longer turn it on.
- **Vercel AI SDK** ([telemetry documentation](https://github.com/vercel/ai/blob/c8bde59/content/docs/03-ai-sdk-core/60-telemetry.mdx) at `c8bde59`, for `ai` 7.1.18). Inputs and outputs are recorded by default once telemetry is on for a call. `recordInputs: false` or `recordOutputs: false` in the call's telemetry settings turns them off, so check that neither is set.
- **OpenInference** (specification at [`bbb1f6d`](https://github.com/Arize-ai/openinference/blob/bbb1f6d117977913c112287f0c0bf91dccd871ae/spec/configuration/trace-config.md)). Recorded by default. `OPENINFERENCE_HIDE_INPUTS`, `OPENINFERENCE_HIDE_OUTPUTS`, `OPENINFERENCE_HIDE_INPUT_MESSAGES`, `OPENINFERENCE_HIDE_OUTPUT_MESSAGES`, `OPENINFERENCE_HIDE_INPUT_TEXT` and `OPENINFERENCE_HIDE_OUTPUT_TEXT` hide them: unset them, or set them to `false`. A `TraceConfig` passed in code takes precedence over these variables.
- **OpenLLMetry** (Traceloop's documentation, [`openllmetry/privacy/traces.mdx`](https://github.com/traceloop/docs/blob/abd8e4a/openllmetry/privacy/traces.mdx) at `abd8e4a`). Prompts, completions and embeddings are recorded by default. `TRACELOOP_TRACE_CONTENT=false` turns them off, as does `traceContent: false` in `Traceloop.initialize` or a workflow's options in JavaScript: unset the variable, or remove the option.

## What the server answers

| Case | Status | Body |
| --- | --- | --- |
| Every span stored, or the export had no spans | 200 | `{}` |
| Some spans invalid | 200 | `{"partialSuccess": {"rejectedSpans": "2", "errorMessage": "2 of 5 spans were rejected: span 1 (chat): traceId must be …"}}` |
| The body is not an `ExportTraceServiceRequest`, is not valid protobuf or JSON, cannot be decompressed, or holds more than 1000 spans | 400 | `{"code": 3, "message": "…"}` |
| Missing or wrong API key | 401 | `{"code": 16, "message": "…"}` |
| Over a [rate limit](SELF_HOSTING.md#rate-limits): span exports with this key, shared with `POST /v1/spans`, or wrong keys from this address | 429, with `Retry-After` | `{"code": 8, "message": "…"}` |
| The workspace, or the whole server, is at a [limit the server sets](SELF_HOSTING.md#limits-for-a-workspace). Nothing is stored, and exporters don't send it again | 403 | `{"code": 8, "message": "…"}` |
| The body is over `INGEST_MAX_BODY_BYTES` (default 5 MiB, measured after decompression) | 413 | `{"code": 3, "message": "…"}` |
| Content-Type is neither `application/x-protobuf` nor `application/json` (gRPC, for example) | 415 | `{"code": 3, "message": "… OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf or http/json …"}` |
| Content-Encoding is not gzip, deflate, br or none (zstd, for example) | 415 | `{"code": 3, "message": "Unsupported Content-Encoding; use gzip, deflate, br or none"}` |

The table shows the JSON bodies. A protobuf request gets the same answer in protobuf, with `Content-Type: application/x-protobuf`: an `ExportTraceServiceResponse` (empty when every span was stored), or a `google.rpc.Status` for an error. The 415 for another Content-Type is in JSON.

A span with more than 256 attributes after conversion is rejected on its own, in `partialSuccess`. OpenTelemetry SDKs keep 128 by default.

A span whose attributes nest arrays and objects more than 128 levels deep is rejected on its own too, by the rule of `POST /v1/spans`. The attributes object counts as a level, so an attribute value (an `arrayValue` or `kvlistValue`) may nest 127 levels. A value nested deeper, even far deeper, rejects only its span; the rest of the export is stored.

Each span is validated on its own:
- An invalid span is rejected alone. The rest of the export is stored.
- A span that repeats an earlier span's ids in the same export is rejected.
- Sending the same spans again (an exporter's retry) is a success that stores nothing twice.

Lower the exporter's batch size if it sends more than 1000 spans at once (`OTEL_BSP_MAX_EXPORT_BATCH_SIZE`; the default is 512).

## How spans are mapped

This follows the mapping in `packages/server/migrations/002_create_tracing_tables.sql`.

| Reincarn8 span | From the OTLP span |
| --- | --- |
| `name` | The span's name, as sent. A `tool` span whose name does not contain its tool's name (`gen_ai.tool.name`, else the AI SDK's `ai.toolCall.name`, else OpenInference's `tool.name`) gets it appended: CrewAI's `call tool` becomes `call tool get_weather`, the AI SDK's `ai.toolCall` becomes `ai.toolCall weather`, smolagents' `SimpleTool` becomes `SimpleTool get_weather`, and a name that has it already, such as Mastra's `execute_tool get_weather`, is kept. The name it was sent with is then kept in the `reincarn8.otlp.span_name` attribute |
| `traceId`, `spanId`, `parentSpanId` | The hex ids, as sent. An empty `parentSpanId` is a root |
| `startTime`, `endTime` | `startTimeUnixNano`, `endTimeUnixNano`, stored to the millisecond |
| `status` | `status.code` 2 (ERROR) → `error`; OK and UNSET → `ok` |
| `error` | The `exception` event: `exception.type`, `exception.message` and `exception.stacktrace`. With no such event, a failed span's `status.message` |
| `kind` | `gen_ai.operation.name` ([semantic-conventions-genai](https://github.com/open-telemetry/semantic-conventions-genai) v0.1.0): `chat`, `text_completion`, `generate_content` and `realtime_inference` → `llm`; `execute_tool` → `tool`; `invoke_agent`, `create_agent` and `invoke_workflow` → `agent`; `embeddings`, `retrieval` and `search_memory` → `retrieval`. The other values (`plan`, `invoke_runner`, `fetch_response`, `user_speech`, the memory operations such as `create_memory` and `delete_memory_store`, an `invoke_{framework_entrypoint}` name) → `function`, as does any value not listed. (AI SDK 7's spans have operation names: `invoke_agent`, `chat`, `execute_tool`, and `agent_step`, which is a `function`.) With no operation name, the `ai.operationId` of AI SDK 5 and 6: `*.doGenerate` and `*.doStream` → `llm`, `ai.toolCall` → `tool`, `*.doEmbed` → `retrieval`, `ai.generateText`, `ai.streamText`, `ai.generateObject` and `ai.streamObject` → `agent`. With neither (or an `ai.operationId` not listed), OpenInference's `openinference.span.kind`: `LLM` → `llm`, `TOOL` → `tool`, `AGENT` → `agent`, `RETRIEVER`, `EMBEDDING` and `RERANKER` → `retrieval`. Anything else, `CHAIN` included → `function` |
| `model` | `gen_ai.request.model`, else `gen_ai.response.model`, else `ai.model.id`, else OpenInference's `llm.model_name`, `llm.response.model_name` or `llm.request.model_name` |
| `provider` | `gen_ai.provider.name`, else `gen_ai.system`, else `ai.model.provider`, else OpenInference's `llm.provider` (the host, such as `azure`), else `llm.system` |
| `inputTokens`, `outputTokens` | `gen_ai.usage.input_tokens` / `output_tokens`, else the older `prompt_tokens` / `completion_tokens`, else `ai.usage.promptTokens` / `completionTokens`, else OpenInference's `llm.token_count.prompt` / `completion`. For OpenLLMetry's Anthropic instrumentation, whose input count leaves the cache parts out, `inputTokens` adds them: see [INGESTION_API.md](INGESTION_API.md#other-names-over-otlp) |
| `input` | Tools: `gen_ai.tool.call.arguments`, else `ai.toolCall.args`, else `input.value`. Other spans: `gen_ai.input.messages`, else `ai.prompt.messages`, else `ai.prompt`. With `gen_ai.input.messages`, a span's `gen_ai.system_instructions` comes first, as a message `{ "role": "system", "parts": [...] }`, and leaves the attributes; without it, the instructions stay an attribute. Then OpenInference: an `llm` span's `llm.input_messages`, rebuilt into an array, else `input.value`. JSON text is parsed (see [OpenInference](#openinference-instrumentations)) |
| `output` | Tools: `gen_ai.tool.call.result`, else `ai.toolCall.result`, else `output.value`. Other spans: `gen_ai.output.messages`, else `ai.response.object`, `ai.response.text` or `ai.response.toolCalls`. Then OpenInference: an `llm` span's `llm.output_messages`, rebuilt into an array, else `output.value`. JSON text is parsed |
| `attributes` | Every other span attribute, plus the resource's `service.name`. Other names for the cache counts and the served service tier, such as `gen_ai.usage.cache_write.input_tokens`, OpenInference's `llm.token_count.prompt_details.cache_read` and `openai.response.service_tier`, are also copied to the names Reincarn8 reads: see [INGESTION_API.md](INGESTION_API.md#other-names-over-otlp) |
| `costUsd` | None: there is no standard attribute. For an `llm` span the server estimates it from the model's list price, counting the cache reads and writes, and the service tier, when present. See [COSTS.md](COSTS.md) |

Attribute values are converted to JSON:
- An `intValue` too large for a JSON number stays a string.
- `bytesValue` stays base64.
- Arrays and key-value lists become arrays and objects. Since v0.1.0 the GenAI conventions send messages, system instructions and tool definitions this way; the JSON text that instrumentations sent before is parsed, so both store the same span.

## Limits and differences from the SDK

- **Not replayable.** OTLP spans have no `sequence`, the start order that replay uses to match calls. `GET /v1/traces/:traceId/cassette` answers `409 not_replayable` for them. To replay runs, record them with `@reincarn8/sdk`.
- **No gRPC.** Only OTLP/HTTP is served. Logs and metrics are not accepted.
- **Some data is dropped:**
  - span events other than `exception`;
  - span links;
  - the OTLP span kind;
  - resource attributes other than `service.name`.
