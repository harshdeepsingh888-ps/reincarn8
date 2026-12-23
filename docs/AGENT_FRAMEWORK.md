# Microsoft Agent Framework

[Microsoft Agent Framework](https://github.com/microsoft/agent-framework) agents (Python) work with Reincarn8 in two
ways:

1. **Record and replay:** give the agent's chat client an OpenAI, Azure OpenAI or Anthropic client wrapped with
   `wrap_openai` or `wrap_anthropic`, and trace its function tools with `trace_agent_framework_tools`. Runs are
   recorded like any other, and replay from any step.
2. **Over OTLP:** Agent Framework's own OpenTelemetry instrumentation can export to the server's OTLP endpoint. You
   can inspect these traces, but not replay them.

Written against agent-framework-core 1.29.0, agent-framework-openai 1.19.1, agent-framework-orchestrations 1.4.2 and
agent-framework-anthropic 1.0.0b261215 (a beta). CI does not install Agent Framework: the tests run it against
stand-ins of its classes, and against the real packages where they are installed
(`python/tests/test_agent_framework_e2e.py`).

## 1. Record and replay

```python
import asyncio

from agent_framework import Agent
from agent_framework_openai import OpenAIChatClient
from openai import AsyncOpenAI

from reincarn8 import Reincarn8, trace_agent_framework_tools, wrap_openai

r8 = Reincarn8()


def get_weather(city: str) -> str:
    """The current weather in a city."""
    return look_up_weather(city)


agent = Agent(
    OpenAIChatClient(model="gpt-4.1", async_client=wrap_openai(AsyncOpenAI(), reincarn8=r8)),
    "Answer weather questions.",
    tools=trace_agent_framework_tools([get_weather], reincarn8=r8),
)


@r8.trace("ask")
async def ask(question: str) -> str:
    response = await agent.run(question)
    return response.text


asyncio.run(ask("Do I need an umbrella in Oslo?"))
r8.flush()
```

Replay works as for any agent (see [REPLAY.md](REPLAY.md)):

```python
result = r8.replay(lambda: asyncio.run(ask("Do I need an umbrella in Oslo?")), source_trace_id=trace_id,
                   from_span_id=span_id, live_tools=["get_weather"])
```

The served calls make no HTTP request, and a tool before the replay point is not run.

### Models

Pass a wrapped client to the chat client; no other helper is needed. Each model call is an `llm` span, streamed or not.

- **`OpenAIChatClient`** (the Responses API): `async_client=wrap_openai(AsyncOpenAI())`. It calls
  `responses.with_raw_response.create` and `.parse`, which are recorded and served; a served raw response has empty
  `headers`. A streamed structured output (`response_format`) goes through `responses.stream`, recorded too.
- **`OpenAIChatCompletionClient`** (Chat Completions): `async_client=wrap_openai(AsyncOpenAI())`.
- **Azure OpenAI:** either client with `async_client=wrap_openai(AsyncAzureOpenAI(...))`. On Azure, Agent Framework
  reads the model that served a call from the `x-ms-served-model` response header; a served call has no headers, so
  the response's model is your deployment name in a replay.
- **`AnthropicClient`** (`agent-framework-anthropic`, a beta): `anthropic_client=wrap_anthropic(AsyncAnthropic())`.
  It calls `beta.messages.create`, recorded and served.

Not recorded:

- **Background responses** (`background=True` with a `continuation_token`): Agent Framework polls them with
  `responses.with_raw_response.retrieve`, which `wrap_openai` does not wrap. The first call is recorded and served,
  but the polls are not recorded, and in a replay they go out to the API live, for a response the replay never
  created. Don't replay runs that use them.
- Embeddings (`OpenAIEmbeddingClient`).

Agent Framework does not retry a failed call itself; the client's own `max_retries` applies, inside one `llm` span.

**Streaming.** `agent.run(question, stream=True)` returns a stream of updates. Their text is not meant to be joined:
an update can carry text to append or text that replaces what came before. With `OpenAIChatClient`, the Responses API
ends a message with its whole text (`response.output_text.done`), so joining every `update.text` doubles it. Use the
final response for the answer:

```python
stream = agent.run(question, stream=True)
async for update in stream:
    show(update.text)
answer = (await stream.get_final_response()).text
```

A served stream arrives in fewer, larger pieces than the live one ([REPLAY.md](REPLAY.md)), so a replay shows fewer
updates; the final response is the same.

### Tools

**`trace_agent_framework_tools(tools)`** records each call of a function tool as a `tool` span named after the tool,
with the model's arguments as its input.

- **A list:** a plain function, sync or async, comes back wrapped. It keeps its signature, name, docstring and type
  hints, so Agent Framework builds the same schema for the model. A `FunctionTool` (from `@tool`) is traced in place
  and comes back as it is. Anything else (an MCP tool, a hosted tool, a dict) is returned unchanged.
- **An `Agent`:** the function tools in its `default_options["tools"]` are traced in place:
  `trace_agent_framework_tools(agent, reincarn8=r8)`.
- **The function is traced, not the tool's `invoke`.** Agent Framework still validates the arguments, asks for
  approval, and turns what the function returns into the tool result, served or not.
- **The `FunctionInvocationContext`** a tool takes is still passed to it, and left out of the recorded input, as is
  the instance of a method tool.
- **A tool that raises** is recorded as a failed span. In a replay the served call raises again, so the model gets the
  same result as it did live: `Error: Function failed.`, with the exception's text when `include_detailed_errors` is
  on.
- **Handoff tools are never traced.** `HandoffBuilder` adds `handoff_to_<agent>` tools that a middleware answers
  before they run, so a handoff happens in a replay too. They are recognized by where their function is defined, so
  a tool of your own named `handoff_to_...` is traced like any other. Trace your tools before you build the
  workflow. Agent Framework itself requires every handoff participant to be built with
  `Agent(..., require_per_service_call_history_persistence=True)`; `HandoffBuilder` raises otherwise. With that
  flag, each handoff costs one more model request (Agent Framework settles the handoff's result with the service),
  recorded and served like any other.
- A call the replay refuses (a tool after the replay point that is not in `live_tools`) raises, so the model sees it
  as a tool error.
- **`rerun=["name", ...]`** names tools a replay runs again instead of serving: see
  [A served tool does not touch the session](#a-served-tool-does-not-touch-the-session).
- Tracing twice changes nothing, and a function already traced with `r8.wrap(kind="tool")` is not traced again.

Return values the cassette can hold as they are (strings, numbers, lists and dicts of them) are served as the same
value. Any other object (a pydantic model, say) is served as its JSON form, so Agent Framework may turn it into
another text for the model than in the live run: return plain data from a tool you want to replay exactly.

## A served tool does not touch the session

In a replay, a tool call before the replay point is served from the recording: the function does not run, so
**neither do its effects**: writes to `session.state` through its `FunctionInvocationContext`, or tools it adds to the
run. If the rest of the run depends on them, the replay can take another path than the recording did.

`live_tools` does not change this: it only lets a tool run at or after the replay point. To have such a tool run in a
replay, name it in `rerun`:

```python
tools = trace_agent_framework_tools([remember_city, get_weather], reincarn8=r8, rerun=["remember_city"])
```

It is still recorded, with the model's arguments (not the `FunctionInvocationContext`) as its input, but in a replay
it runs again, so its effects happen; the other tools and the model calls are still served. Names are the ones the
model sees: a `FunctionTool`'s `name`, a plain function's `__name__`. A name that matches none of the tools, a
handoff tool, or a function traced already with `r8.wrap` or `@r8.span` (set `replay="rerun"` there instead) raises
`ValueError` before anything is traced.

> **A `rerun` tool runs in every replay, before the replay point too:** a full replay, a replay from a later span,
> each attempt of `find_break` (which is what you want for state), and cassette tests in CI. Use it for a tool that
> only changes in-process state. A tool that also calls an outside service would make that call in every replay and
> test: split it, so the outside call is a function of its own traced with `r8.wrap(kind="tool")` (served), and only
> the state change is left to run.

The other ways: leave the tool out of `trace_agent_framework_tools` and trace the outside calls it makes instead
(with `r8.wrap(kind="tool")`, or a wrapped client): an untraced tool runs in every replay, and the calls inside it are
still served. Or replay from its span, or from an earlier one.

## 2. Over OTLP

Agent Framework's spans follow the OpenTelemetry GenAI conventions (`invoke_agent`, `chat`, `execute_tool`), which the
server reads (see [OTLP.md](OTLP.md)). Send them with an HTTP exporter (Agent Framework's own OTLP default is gRPC,
which the server does not take):

```python
from agent_framework.observability import configure_otel_providers
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

configure_otel_providers(exporters=[OTLPSpanExporter(
    endpoint="http://127.0.0.1:4000/otlp/v1/traces",
    headers={"Authorization": f"Bearer {REINCARN8_API_KEY}"},
)])
```

Prompts and responses are in the spans only with `enable_sensitive_data=True`. These traces can be inspected but not
replayed. Turned on together with the wrappers above, Agent Framework's spans go to the exporter and Reincarn8's to
the server, each once.
