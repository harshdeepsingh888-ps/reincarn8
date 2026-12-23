# Agno

[Agno](https://www.agno.com) agents (Python) work with Reincarn8 in two
ways:

1. **Record and replay:** give the agent's model clients wrapped with
   `wrap_openai` or `wrap_anthropic`, and add `agno_tool_hook()` to its
   `tool_hooks`. Runs are recorded like any other, and replay from any step.
2. **Over OTLP:** OpenInference's Agno instrumentation can export to the
   server's OTLP endpoint. You can inspect these traces, but not replay
   them.

Checked end to end against agno 3.3.5, openai 3.76.1 and anthropic 2.25.0,
with a mock API:

- an agent with a tool, on `OpenAIChat` (call and stream, sync and async)
  and `Claude` (call and stream);
- record, full replay, and replay from a step with a live tool;
- a divergence, with the model's `retries=2`;
- OTLP export with OpenInference's `AgnoInstrumentor`.

CI does not install Agno.

## 1. Record and replay

```python
from agno.agent import Agent
from agno.models.openai import OpenAIChat
from openai import AsyncOpenAI, OpenAI

from reincarn8 import Reincarn8, agno_tool_hook, raise_agno_error, wrap_openai

r8 = Reincarn8()


def get_weather(city: str) -> str:
    """The current weather in a city."""
    return look_up_weather(city)


model = OpenAIChat(
    id="gpt-4.1",
    client=wrap_openai(OpenAI(), reincarn8=r8),
    async_client=wrap_openai(AsyncOpenAI(), reincarn8=r8),
)
agent = Agent(model=model, tools=[get_weather], tool_hooks=[agno_tool_hook(reincarn8=r8)], telemetry=False)


@r8.trace("ask")
def ask() -> str:
    return raise_agno_error(agent.run("Umbrella in Oslo?")).content
```

**Models.** `OpenAIChat`, `OpenAIResponses` and `Claude` take an SDK client
through their public `client=` and `async_client=` fields, and use it as
long as it is open. Pass clients wrapped with `wrap_openai` (or, for
`Claude`, `wrap_anthropic` with `Anthropic()` and `AsyncAnthropic()`). Each
model call is an `llm` span. Wrap **both** clients: Agno uses `client` for
`agent.run` and `async_client` for `agent.arun`, and builds an unwrapped
client for a field you leave empty.

**`agno_tool_hook()`** returns an Agno tool hook that records each tool call
as a `tool` span named after the function, with the model's arguments as
its input.

- In a replay, a tool call before the replay point is served from the
  recording and the tool is not run; after it, a call with a new input runs
  only if the tool is in `live_tools`.
- The hook is a plain (sync) function, and Agno runs it in sync and async
  runs alike: Agno skips an async hook in a sync run.
- Other tool hooks still run, around it or inside it, in the order of
  `tool_hooks`.

**`raise_agno_error(run)`** returns `run` unchanged, or raises
`AgnoRunError` (a `RuntimeError`) when Agno caught an error in it. See
[Agno returns failed runs](#agno-returns-failed-runs): keep it in the traced
function.

Replay works as for any agent (see [REPLAY.md](REPLAY.md)):

```python
result = r8.replay(ask, source_trace_id=trace_id, from_span_id=span_id, live_tools=["get_weather"])
```

The served calls make no HTTP request, and a tool before the replay point
is not run.

## Agno returns failed runs

Agno's run loop catches an exception from the model and returns normally: a
run whose `status` is `RunStatus.error` and whose `content` is the error's
text. A stream yields a `RunError` event instead. So:

- a run that failed for real (a 401, a 429, a timeout) is recorded as a
  success whose answer is the error text;
- in a replay that diverged, the traced function still returns normally.
  The divergence is recorded (`result.divergences`), and `find_break` and
  `cassette_test` fail on it, but a check of `result.outcome` alone sees a
  success.

`raise_agno_error` turns both back into an exception, so the outcome says
what happened:

```python
@r8.trace("ask")
def ask() -> str:
    return raise_agno_error(agent.run("Umbrella in Oslo?")).content


@r8.trace("ask_stream")
def ask_stream() -> str:
    parts = []
    for event in agent.run("Umbrella in Oslo?", stream=True):
        raise_agno_error(event)
        if event.event == "RunContent" and event.content:
            parts.append(event.content)
    return "".join(parts)
```

## 2. Over OTLP

Agno's own tracing (`agno.tracing`) uses OpenInference's
`AgnoInstrumentor`. With an OTLP exporter, its spans go to the server:

```python
from openinference.instrumentation.agno import AgnoInstrumentor
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

provider = TracerProvider()
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(
    endpoint="http://127.0.0.1:4000/otlp/v1/traces",
    headers={"Authorization": f"Bearer {REINCARN8_API_KEY}"},
)))
AgnoInstrumentor().instrument(tracer_provider=provider)
```

The spans carry OpenInference's attributes, which the server maps (see
[OTLP.md](OTLP.md)): `Agent.run` is an `agent` span, `OpenAIChat.invoke`
(the model class's `invoke`) an `llm` span with its model and tokens, and
each tool call a `tool` span named after the function. Like
every OTLP trace, these can be inspected and priced but not replayed: to
replay, record with the helpers above. Checked with
openinference-instrumentation-agno 1.2.9 and OpenTelemetry 1.46.2.

## Caveats

- **Telemetry.** Agno sends usage analytics to Agno by default. Pass
  `telemetry=False` to the agent for replays and tests that must stay
  offline.
- **Tool result cache.** With `cache_results=True`, Agno serves a repeated
  tool call from its cache, and tool hooks still run: the span records the
  cached result, which is what the agent saw, though the tool did not run.
- **Calls that are not wrapped.** `OpenAIResponses` also polls background
  responses (`responses.retrieve`) and uploads files and vector stores
  (`files.create`, `vector_stores.*`). Those calls are not recorded, and
  run live in a replay.
- **A rejected `previous_response_id`.** When the API rejects the chain of
  a `previous_response_id`, `OpenAIResponses` sends the request again
  without it: one model call is then two `llm` spans.
- **Retries.** The model's `retries` (0 by default) restarts a failed call,
  a stream from its start. After a divergence, the replay is stopped: each
  later model or tool call raises without being run (see
  [REPLAY.md](REPLAY.md)), retries included.
- **Claude's beta path.** With betas or structured outputs, `Claude` calls
  `beta.messages`, which `wrap_anthropic` records too.
