# Google ADK

[Google ADK](https://google.github.io/adk-docs/) (Agent Development Kit)
agents (Python) work with Reincarn8 in two ways:

1. **Record and replay:** give the agent a `Gemini`, `OpenAILlm` or
   `AnthropicLlm` whose client is wrapped with `wrap_genai`, `wrap_openai`
   or `wrap_anthropic`, and wrap its function tools with `trace_adk_tools`. Runs are recorded like any
   other, and replay from any step.
2. **Over OTLP:** ADK's own tracing can export to the server's OTLP
   endpoint. You can inspect these traces, but not replay them.

Checked end to end against google-adk 2.17.1, google-genai 3.12.0, openai
3.76.1 and anthropic 2.25.0, with a mock API and `InMemoryRunner`:

- an `LlmAgent` with a tool, on `Gemini` (streamed with `StreamingMode.SSE`
  and not), on `OpenAILlm` and on `AnthropicLlm`;
- record, full replay, and replay from a step with a live tool or a live
  model call;
- a divergence;
- OTLP export.

Models that go through LiteLLM (`"openai/..."`, `LiteLlm`) are not
recorded: LiteLLM takes no client. Their runs can still be exported over
OTLP. CI does not install ADK.

## 1. Record and replay

```python
from google.adk.agents import LlmAgent
from google.adk.integrations.openai import OpenAILlm
from google.adk.runners import InMemoryRunner
from google.genai import types
from openai import AsyncOpenAI

from reincarn8 import Reincarn8, trace_adk_tools, wrap_openai

r8 = Reincarn8()


def get_weather(city: str) -> str:
    """The current weather in a city."""
    return look_up_weather(city)


agent = LlmAgent(
    name="forecaster",
    model=OpenAILlm(model="gpt-4.1", client=wrap_openai(AsyncOpenAI(), reincarn8=r8)),
    instruction="Answer weather questions.",
    tools=trace_adk_tools([get_weather], reincarn8=r8),
)


@r8.trace("ask")
async def ask(question: str) -> str:
    runner = InMemoryRunner(agent=agent, app_name="weather")
    session = await runner.session_service.create_session(app_name="weather", user_id="user")
    message = types.Content(role="user", parts=[types.Part(text=question)])
    answer = ""
    async for event in runner.run_async(user_id="user", session_id=session.id, new_message=message):
        if event.is_final_response() and event.content and event.content.parts:
            answer = "".join(part.text or "" for part in event.content.parts)
    return answer
```

**Models.** Pass a model **object** whose client you wrapped:

- `Gemini(model=..., client=wrap_genai(genai.Client()))`, from
  `google.adk.models.google_llm`, for Gemini on the Gemini API or Vertex AI
  (ADK's default models). The model keeps the client it is given for its
  lifetime, so use one agent per event loop: building the agent inside the
  function that `asyncio.run` runs is enough for most apps;
- `OpenAILlm(model=..., client=wrap_openai(AsyncOpenAI()))`, from
  `google.adk.integrations.openai` (install `google-adk[openai]`);
- `AnthropicLlm(model=..., client=wrap_anthropic(AsyncAnthropic()))`, from
  `google.adk.models.anthropic_llm` (it is not exported from
  `google.adk.models`).

Each model call is an `llm` span, streamed or not. For OpenAI and Anthropic
the client must be the async one (`AsyncOpenAI`, `AsyncAnthropic`): ADK's
field takes only those types (a sync client was not tried). ADK calls
Gemini through `client.aio`, which `wrap_genai` wraps too.

A model given as a **string** is not recorded: `model="gemini-2.5-flash"`
(ADK's default) makes a `Gemini`, and `model="gpt-4.1"` an `OpenAILlm`,
each with a client of its own, and `model="claude-..."` makes ADK's Vertex
AI `Claude` class, which takes only a Vertex AI client.

**`trace_adk_tools(tools)`** records each call of a function tool as a
`tool` span named after the function, with the model's arguments as its
input.

- The functions keep their signature, name and docstring, so ADK builds the
  same declaration for the model.
- What ADK passes in itself is still passed to the function, and left out
  of the recorded input: its context (a parameter named `tool_context`, or
  annotated with `ToolContext`, `CallbackContext` or `Context`) and, in
  live mode, the `input_stream` of a streaming tool.
- It returns a new list. Plain functions, sync or async, are wrapped;
  anything else (a `FunctionTool`, a `BaseTool`, an `AgentTool`, a toolset)
  is returned unchanged. To trace a `FunctionTool` you build yourself, wrap
  its function first: `FunctionTool(trace_adk_tools([fn], reincarn8=r8)[0])`.
- A call the replay refuses (a tool after the replay point that is not in
  `live_tools`) raises, like any tool error. An `on_tool_error_callback` can
  turn it into a result for the model.
- `rerun=["name", ...]` names tools a replay runs again instead of serving:
  see [A served tool does not touch the context](#a-served-tool-does-not-touch-the-context).

Replay works as for any agent (see [REPLAY.md](REPLAY.md)):

```python
result = r8.replay(lambda: asyncio.run(ask("Umbrella in Oslo?")), source_trace_id=trace_id,
                   from_span_id=span_id, live_tools=["get_weather"])
```

The served calls make no HTTP request, and a tool before the replay point
is not run.

## A served tool does not touch the context

In a replay, a tool call before the replay point is served from the
recording: the function does not run, so **neither do its effects on
ADK's context**. Writes to `tool_context.state`, its `actions` (such as
`escalate`, `transfer_to_agent` and `skip_summarization`) and saved
artifacts do not happen. If the rest of the run depends on them, the
replay can take another path than the recording did.

`live_tools` does not change this: it only lets a tool run at or after the
replay point. To have such a tool run in a replay, name it in `rerun`:

```python
tools = trace_adk_tools([remember_city, get_weather], reincarn8=r8, rerun=["remember_city"])
```

It is still recorded, with the model's arguments (not `tool_context`) as its
input, but in a replay it runs again, so its context changes happen; the
other tools and the model calls are still served. Names are the ones the
model sees: the function's `__name__`, which ADK names its tool after. A
name that matches none of the functions, a `FunctionTool` (wrap its function
instead), or a function traced already with `r8.wrap` or `@r8.span` (set
`replay="rerun"` there instead) raises `ValueError` before anything is
wrapped.

> **A `rerun` tool runs in every replay, before the replay point too:** a
> full replay, a replay from a later span, each attempt of `find_break`
> (which is what you want for state), and cassette tests in CI. Use it for a
> tool that only changes ADK's context. A tool that also calls an outside
> service would make that call in every replay and test: split it, so the
> outside call is a function of its own traced with `r8.wrap(kind="tool")`
> (served), and only the context change is left to run.

The other ways: leave the tool out of `trace_adk_tools` and trace the
outside calls it makes instead (with `r8.wrap(kind="tool")`, or a wrapped
model client): an untraced tool runs in every replay, and the calls inside
it are still served. Or replay from its span, or from an earlier one.
Prefer `rerun` to `r8.wrap(kind="tool", replay="rerun")`: `r8.wrap` records
every argument, `tool_context` too, so whether the replay's call matches
depends on how the context serializes; `rerun` records the model's
arguments only.

## 2. Over OTLP

ADK traces with the global OpenTelemetry tracer provider, which a script
sets up itself:

```python
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

provider = TracerProvider()
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(
    endpoint="http://127.0.0.1:4000/otlp/v1/traces",
    headers={"Authorization": f"Bearer {REINCARN8_API_KEY}"},
)))
trace.set_tracer_provider(provider)
```

Give the full path in `endpoint=` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`):
`OTEL_EXPORTER_OTLP_ENDPOINT` gets `/v1/traces` appended.

The spans carry the OpenTelemetry GenAI attributes the server reads (see
[OTLP.md](OTLP.md)):

- `invoke_workflow forecaster`, then `invoke_agent forecaster`: `agent`
  spans;
- `generate_content gpt-4.1` per model call: an `llm` span with the model
  and tokens;
- `execute_tool get_weather` per tool call: a `tool` span.

**Content is off by default.** Without it, the spans have no input or
output. Set `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=SPAN_ONLY`
(or `SPAN_AND_EVENT`) to add the model's messages and the tools' arguments
and results. `true` or `1` puts the content on events only, which the
server does not read.

**Models through LiteLLM are labelled Gemini.** ADK names the provider
of every model call `gcp.gemini`, whatever the model: a real capture had
`generate_content gpt-4.1` under `gcp.gemini`. The price table has no
`gpt-4.1` for Gemini, so those calls get no cost, with the note
`unknown_model`, and the trace counts them as unpriced. If you know what
they are, price them in your own prices file
([COSTS.md](COSTS.md#your-own-prices)) under the provider `gemini`,
which is what `gcp.gemini` resolves to, at the real provider's price:

```json
{
  "tableDate": "2026-12-23",
  "models": [
    { "provider": "gemini", "model": "gpt-4.1", "input": 2, "output": 8, "cacheRead": 0.5, "cacheWrite": 2 }
  ]
}
```

The calls are then estimated at those prices like any other. The server
does not guess the provider from the model's name.

Like every OTLP trace, these can be inspected and priced but not replayed:
to replay, record with the helpers above. If you do both, each model and
tool call is reported twice, once in each trace.

## Caveats

- **A served tool does not touch the context**: see
  [above](#a-served-tool-does-not-touch-the-context).
- **Tool results as the model sees them.** ADK hands a result that is not a
  dict to the model as `{"result": ...}`, and the OTLP tool span's output
  is that too. The recorded `tool` span keeps what the function returned.
- **Errors are raised.** A model or tool error, and a replay divergence,
  propagate out of `runner.run_async`, so the traced function fails as the
  run did. ADK's traceback then also shows a `ModuleNotFoundError` for
  `opentelemetry.util.genai`, an optional import ADK tried while handling
  the error. It is unrelated: the raised error is the one that matters.
- **A warning on import.** With opentelemetry 1.46 or later, importing ADK
  shows a `DeprecationWarning` for `opentelemetry._logs`, from ADK's own
  telemetry. It is harmless.
- **Sync tools run on the event loop** unless ADK's tool thread pool is
  configured (`RunConfig`). That is ADK's behaviour, with or without
  Reincarn8.
