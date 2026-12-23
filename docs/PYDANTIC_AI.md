# Pydantic AI

Pydantic AI agents (Python) work with Reincarn8 in two ways:

1. **Record and replay:** pass the agent's model a client wrapped with
   `wrap_openai` or `wrap_anthropic`, and add `trace_pydantic_ai_tools` to
   its capabilities. Runs are recorded like any other, and replay from any
   step.
2. **Over OTLP:** Pydantic AI's own OpenTelemetry instrumentation can
   export to the server's OTLP endpoint. You can inspect these traces, but
   not replay them.

Read against pydantic-ai-slim 2.84.0, openai 3.76.0 and anthropic 2.25.0.
Checked end to end with `trace_pydantic_ai_tools`, on `AnthropicModel` and
`OpenAIChatModel`, with and without streaming:

- record, full replay, and replay from a step, with and without
  `live_tools`;
- a tool failure the model sees (`ToolFailed`) and a retry (`ModelRetry`).

A wrapped Anthropic client with `max_retries` set was checked too: record,
full replay, and replay from a step.

`tests/test_pydantic_ai_e2e.py` runs a real `Agent`, driven by a
`FunctionModel`, when pydantic-ai is installed. CI does not install it.

## 1. Record and replay

```python
from anthropic import AsyncAnthropic
from pydantic_ai import Agent
from pydantic_ai.models.anthropic import AnthropicModel
from pydantic_ai.providers.anthropic import AnthropicProvider

from reincarn8 import Reincarn8, trace_pydantic_ai_tools, wrap_anthropic

r8 = Reincarn8()

client = wrap_anthropic(AsyncAnthropic(), reincarn8=r8)
model = AnthropicModel("claude-sonnet-4-5", provider=AnthropicProvider(anthropic_client=client))


def get_weather(city: str) -> str:
    """The current weather in a city."""
    return look_up_weather(city)


agent = Agent(model, tools=[get_weather], capabilities=[trace_pydantic_ai_tools(reincarn8=r8)])


@r8.trace("ask")
async def ask() -> str:
    return (await agent.run("Umbrella in Oslo?")).output
```

For OpenAI, pass `OpenAIProvider(openai_client=wrap_openai(AsyncOpenAI(), reincarn8=r8))`
to `OpenAIChatModel` or `OpenAIResponsesModel`.

**Model calls.** Pydantic AI calls the client you pass in, so each model
call is an `llm` span, served in a replay with no HTTP request.

- Pydantic AI applies the model's `max_retries` setting through the
  client's `with_options()`. The copy it returns stays wrapped (#75).
- The Anthropic model always calls `beta.messages`. A served beta reply
  has the beta classes (`BetaMessage`, `BetaRawMessageStreamEvent`) that
  Pydantic AI checks for, and served streams work (#78).
- Without streaming, the Anthropic SDK can refuse a request on the client
  side, with a `ValueError` ("Streaming is required…"), before sending
  anything. Pydantic AI catches it and streams instead. The refused call is
  recorded as a failed `llm` span. In a replay it raises a `ValueError`
  again, which Pydantic AI catches as it did live (#78).
  - The trace view shows that span as **↻ recovered**, not as where the
    run failed. `findBreak` / `find_break` pass over it too (#82, #85).

**`trace_pydantic_ai_tools(reincarn8=None, on_blocked="raise")`** is a
Pydantic AI capability that records each function tool call as a `tool`
span named after the tool.

- The span's input is the model's arguments, after Pydantic AI has
  validated them, so a default the schema fills in is recorded too.
- It uses the capability hook `wrap_tool_execute`, which runs around every
  function tool call; output tools are internal and are not recorded.
- In a replay, a call before the replay point is served and the tool does
  not run. After it, a call with new arguments runs only if the tool is in
  `live_tools`.
- A tool that raised `ToolFailed` or `ModelRetry` is recorded with that
  exception's type and message. Served, it raises it again, so the model
  sees the same failed tool result or retry prompt as it did live, and a
  retry counts against the tool's `max_retries` once, as it did live.
- `on_blocked` says what a refused call (`ReplayBlockedError`) does:
  - `"raise"`, the default: the run fails, as with any other tool
    exception in Pydantic AI;
  - `"tell_model"`: the refusal goes back to the model as a failed tool
    result (`ToolFailed`), and the run goes on. The replay counts it in
    `calls["blocked"]`.

Replay works as for any agent (see [REPLAY.md](REPLAY.md)):

```python
result = await r8.areplay(ask, source_trace_id=trace_id, from_span_id=span_id, live_tools=["get_weather"])
```

## 2. Over OTLP

Pydantic AI's instrumentation is off by default. Turn it on for every agent
with `Agent.instrument_all()`, and export with the OpenTelemetry SDK's OTLP
exporter (`opentelemetry-sdk` and `opentelemetry-exporter-otlp-proto-http`):

```python
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from pydantic_ai import Agent

provider = TracerProvider()
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
trace.set_tracer_provider(provider)
Agent.instrument_all()
```

Point the exporter at the server with the standard variables:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4000/otlp
OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer <your API key>"
```

Pydantic AI's spans carry the OpenTelemetry GenAI attributes the server
reads (see [OTLP.md](OTLP.md)). Like every OTLP trace, these can be
inspected and priced but not replayed: to replay, record with the helpers
above.

## Caveats

- **Same input, same call.** A model or tool call is served only when its
  input matches the recording. Pydantic AI puts no per-run values (ids,
  timestamps) in its requests, so an unchanged agent replays as recorded.
  Instructions that include the date or other changing values diverge.
- **Served failures raise the provider SDK's error.** A failed OpenAI or
  Anthropic model call is replayed as the SDK's own error class (chosen by
  the recorded error's name, else by its HTTP status, as the SDK maps it),
  which is also a `RecordedCallError`, with the recorded message and status.
  So Pydantic AI turns it into a `ModelHTTPError`, and `FallbackModel` and
  model-error retry capabilities take the path they took live. When that
  class can't be built (the SDK isn't imported, or the recorded error is no
  SDK API error and has no status), the call raises a plain
  `RecordedCallError` named after the recorded error, which Pydantic AI does
  not turn into a `ModelHTTPError`, so those capabilities may act
  differently.
- **Not recorded:** the Anthropic and OpenAI calls that are not
  `messages` or `chat.completions` / `responses` (`count_tokens`, OpenAI
  Responses' `compact`, `retrieve` and background polling), the OpenAI
  Responses WebSocket mode, and batch requests. They still run live in a
  replay.
- **Deferred tools.** A tool that defers (`CallDeferred`,
  `ApprovalRequired`) is not supported by `trace_pydantic_ai_tools`: the
  deferral is recorded as a failed call.
