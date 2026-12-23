# LlamaIndex

[LlamaIndex](https://developers.llamaindex.ai/python/framework/) workflow agents (`FunctionAgent`, `ReActAgent`,
`AgentWorkflow`) work with Reincarn8 in two ways:

1. **Record and replay:** give the agent's LLM a client wrapped with `wrap_openai` (or wrap an Anthropic LLM's
   clients with `trace_llama_index_llm`), and trace its function tools with `trace_llama_index_tools`. Runs are
   recorded like any other, and replay from any step.
2. **Over OTLP:** OpenInference's `openinference-instrumentation-llama-index` exports to the server's OTLP endpoint.
   You can inspect these traces, but not replay them.

Written against llama-index-core 0.14.26, llama-index-llms-openai 0.9.1 and llama-index-llms-anthropic 0.13.2.
CI does not install LlamaIndex: the tests run it against stand-ins of its classes, and against the real packages
where they are installed (`python/tests/test_llama_index_e2e.py`).

## 1. Record and replay

```python
import asyncio

from llama_index.core.agent.workflow import FunctionAgent
from llama_index.llms.openai import OpenAI
from openai import AsyncOpenAI

from reincarn8 import Reincarn8, trace_llama_index_tools, wrap_openai

r8 = Reincarn8()


def get_weather(city: str) -> str:
    """The current weather in a city."""
    return look_up_weather(city)


agent = FunctionAgent(
    tools=trace_llama_index_tools([get_weather], reincarn8=r8),
    llm=OpenAI(model="gpt-4.1", async_openai_client=wrap_openai(AsyncOpenAI(), reincarn8=r8)),
    system_prompt="Answer weather questions.",
)


@r8.trace("ask")
async def ask(question: str) -> str:
    return str(await agent.run(user_msg=question))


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

**OpenAI.** `llama_index.llms.openai.OpenAI` and `OpenAIResponses` take your own clients:
`async_openai_client=wrap_openai(AsyncOpenAI())`, and `openai_client=wrap_openai(OpenAI())` for the sync methods.
The workflow agents only use the async one. Each model call is an `llm` span, streamed or not (the agents stream by
default). `OpenAI` uses Chat Completions, `OpenAIResponses` the Responses API; both are recorded and served.

Leave `reuse_client` at its default, `True`. With `reuse_client=False`, `OpenAI` builds a new client for every call
and ignores the one you passed, so nothing is recorded.

**Anthropic.** `llama_index.llms.anthropic.Anthropic` takes no client: it builds its own in `__init__`. Wrap them in
place:

```python
from llama_index.llms.anthropic import Anthropic

from reincarn8 import trace_llama_index_llm

llm = trace_llama_index_llm(Anthropic(model="claude-sonnet-4-5"), reincarn8=r8)
```

`trace_llama_index_llm(llm)` wraps the `_client` and `_aclient` a LlamaIndex LLM holds, with `wrap_openai` or
`wrap_anthropic` as their type says, and returns the LLM. For an OpenAI LLM it makes the clients first if they don't
exist yet. It relies on those private attributes, which a test pins. With `reuse_client=False` it leaves the LLM
as it is, and logs why.

**LlamaIndex's Anthropic LLM needs `anthropic<1`** at the time of writing: llama-index-llms-anthropic 0.13.2 passes
`temperature` to `messages.create`, which anthropic 1.x and 2.x no longer take, so every call fails in LlamaIndex
itself, with or without Reincarn8 (anthropic 0.125.0 works; 1.17.0, read, and 2.25.0, run, do not).

Anthropic's structured output (`structured_predict`, an agent's `output_cls`) calls `beta.messages.parse`, which
`wrap_anthropic` does not wrap: that call is neither recorded nor served. Its token counter
(`beta.messages.count_tokens`) is not either.

### Tools

**`trace_llama_index_tools(tools)`** records each call of a function tool as a `tool` span named after the tool,
with the model's arguments as its input.

- **A list:** a plain function, sync or async, comes back wrapped. It keeps its signature, name and docstring, so
  LlamaIndex builds the same schema for the model. A `FunctionTool` is traced in place and comes back as it is.
  Anything else is returned unchanged.
- **An agent, or an `AgentWorkflow`:** its tools (every agent's) are traced in place:
  `trace_llama_index_tools(workflow, reincarn8=r8)`.
- **The function is traced, not the tool's `acall`.** LlamaIndex still builds the `ToolOutput` from what the function
  returns, served or not, so `return_direct`, callbacks and what the model is shown are the same as in a live run.
- **The workflow `Context`** a tool takes (a parameter annotated `Context`) is still passed to it, and left out of
  the recorded input. LlamaIndex finds that parameter by its annotation object, so in a module with
  `from __future__ import annotations` (where annotations are strings) it is not found, by LlamaIndex or by
  Reincarn8.
- **A tool that raises** is recorded as a failed span. In a replay the served call raises again, so LlamaIndex shows
  the model the same error (`ToolOutput(is_error=True)`), as it did live.
- **`AgentWorkflow`'s `handoff` tool is never traced.** It makes no outside call, and its effect, switching agents
  through `ctx.store`, has to happen in a replay too.
- **Tools a `tool_retriever` finds** are traced only if you traced them before indexing them:
  `ObjectIndex.from_objects(trace_llama_index_tools(tools, reincarn8=r8), ...)`.
- A call the replay refuses (a tool after the replay point that is not in `live_tools`) raises, so the model sees it
  as a tool error.
- **`rerun=["name", ...]`** names tools a replay runs again instead of serving: see
  [A served tool does not touch the Context](#a-served-tool-does-not-touch-the-context).
- Tracing twice changes nothing.

Return values the cassette can hold as they are (strings, numbers, lists and dicts of them) are served as the same
value. Any other object is served as its JSON form, so LlamaIndex may show the model another text for it than in the
live run: return plain data from a tool you want to replay exactly.

## A served tool does not touch the Context

In a replay, a tool call before the replay point is served from the recording: the function does not run, so **neither
do its writes to the workflow `Context`**. `await ctx.store.set(...)`, including the `"state"` an agent puts in its
prompt, does not happen, and events it would write to the stream are not written. If the rest of the run depends on
them, the replay can take another path than the recording did.

`live_tools` does not change this: it only lets a tool run at or after the replay point. To have such a tool run in a
replay:

- **Name it in `rerun`:**

  ```python
  agent = FunctionAgent(tools=trace_llama_index_tools([remember_city, get_weather], reincarn8=r8,
                                                      rerun=["remember_city"]), llm=llm)
  ```

  It is still recorded, with the model's arguments (not the `Context`) as its input, but in a replay it runs again,
  so its `Context` writes happen; the other tools and the model calls are still served. Names are the ones the model
  sees: a `FunctionTool`'s `metadata.name`, a plain function's `__name__`. A name that matches none of the tools, or
  a function traced already with `r8.wrap` or `@r8.span` (set `replay="rerun"` there instead), raises `ValueError`
  before anything is traced.

  > **A `rerun` tool runs in every replay, before the replay point too:** a full replay, a replay from a later span,
  > each attempt of `find_break` (which is what you want for state), and cassette tests in CI. Use it for a tool that
  > only changes in-process state, such as the `Context`. A tool that also calls an outside service would make that
  > call in every replay and test: split it, so the outside call is a function of its own traced with
  > `r8.wrap(kind="tool")` (served), and only the state change is left to run, as below.

- **Or leave it untraced**, and trace the outside calls it makes instead. A tool `trace_llama_index_tools` hasn't traced
  runs in every replay, so its `Context` writes happen; a lookup inside it traced with `r8.wrap(kind="tool")` (or a
  wrapped model client) is still served. Give the agent the tools you trace as a list
  (`trace_llama_index_tools([...])` plus the untraced one); tracing the agent itself traces all of its tools.

  ```python
  @r8.wrap(kind="tool")
  def look_up_station(city: str) -> str:
      return stations.find(city)


  async def remember_station(ctx: Context, city: str) -> str:
      await ctx.store.set("station", look_up_station(city))
      return "saved"


  agent = FunctionAgent(tools=[*trace_llama_index_tools([get_weather], reincarn8=r8), remember_station], llm=llm)
  ```

- **Or replay from its span**, or from an earlier one: a tool call at or after the replay point runs live (if it is in
  `live_tools`, when its arguments are new).

Prefer `rerun` to `r8.wrap(kind="tool", replay="rerun")` for a `Context` tool: `r8.wrap` records every argument,
the `Context` too, so whether the replay's call matches depends on how the `Context` serializes; `rerun` records the
model's arguments only. `handoff` always runs.

## Retries

`llama_index.llms.openai` retries a failed call itself (with tenacity, up to `max_retries` attempts in all, default 3)
on `APIConnectionError`, `APITimeoutError`, `RateLimitError` and `InternalServerError`. Each attempt is its own `llm`
span. In a replay a served failure is raised again as the same OpenAI error class, so LlamaIndex retries it again, and
the next attempt is served from the next recorded call: the replay follows the recording.

A streamed call is not retried by LlamaIndex: the request starts while the stream is read, outside the retry. The
OpenAI client's own `max_retries` still applies; those retries are inside one `llm` span. LlamaIndex passes
`max_retries` to the clients it builds, not to the one you pass, so set it on your client too if you want it the same.

The Anthropic LLM has no retry of its own; the Anthropic client's `max_retries` applies (LlamaIndex's default is 10).

## 2. Over OTLP

Install `openinference-instrumentation-llama-index`, set up an OpenTelemetry tracer provider as in
[OTLP.md](OTLP.md#configure-an-exporter), and instrument:

```python
from openinference.instrumentation.llama_index import LlamaIndexInstrumentor

LlamaIndexInstrumentor().instrument(tracer_provider=provider)
```

The server reads OpenInference's attributes (see [OTLP.md](OTLP.md#openinference-instrumentations)). These traces
have no sequence numbers, so they can be inspected but not replayed.
