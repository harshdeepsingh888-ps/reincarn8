# CrewAI

[CrewAI](https://www.crewai.com) agents (Python) work with Reincarn8 in two
ways:

1. **Record and replay:** wrap the agent's LLM with `wrap_crewai_llm` and
   its tools with `trace_crewai_tools`. Runs are recorded like any other,
   and replay from any step.
2. **Over OTLP:** CrewAI's own tracing can export to the server's OTLP
   endpoint, with a few lines of setup. You can inspect these traces, but
   not replay them.

Checked end to end against crewai 1.15.54, openai 2.54.0 and anthropic
0.73.0, with a mock API:

- an agent with a `BaseTool`, on `LLM("openai/gpt-4.1")` and
  `LLM("anthropic/claude-sonnet-4-5")`;
- record, full replay, and replay from a step, with a refused tool and an
  allowed one;
- a divergence, with the default retry limit and with `max_retry_limit=0`;
- OTLP.

OpenAI was checked with call and stream, Anthropic with call. Anthropic
streaming goes through the Anthropic SDK's `messages.stream()`, which
`wrap_anthropic` records and serves since #78. CI does not install CrewAI.

## 1. Record and replay

```python
from crewai import LLM, Agent, Crew, Task
from crewai.tools import BaseTool
from pydantic import BaseModel

from reincarn8 import Reincarn8, trace_crewai_tools, wrap_crewai_llm

r8 = Reincarn8()


class WeatherArgs(BaseModel):
    city: str


class GetWeather(BaseTool):
    name: str = "get_weather"
    description: str = "The current weather in a city"
    args_schema: type[BaseModel] = WeatherArgs

    def _run(self, city: str) -> str:
        return look_up_weather(city)


llm = wrap_crewai_llm(LLM("openai/gpt-4.1"), reincarn8=r8)
tools = trace_crewai_tools([GetWeather()], reincarn8=r8)
agent = Agent(role="Forecaster", goal="Answer weather questions", backstory="...",
              llm=llm, tools=tools, max_retry_limit=0)
task = Task(description="Umbrella in Oslo?", expected_output="An answer", agent=agent)


@r8.trace("ask")
def ask() -> str:
    return str(Crew(agents=[agent], tasks=[task]).kickoff())
```

**`wrap_crewai_llm(llm)`** wraps the OpenAI or Anthropic client that
CrewAI built for a native LLM (`LLM("openai/...")`,
`LLM("anthropic/...")`, or a known model name), sync and async. It uses
`wrap_openai` or `wrap_anthropic`, so the LLM's `base_url`, API key and
interceptor stay, and returns the same LLM.

- Each model call is an `llm` span.
- CrewAI has no public way to pass a client in, so this reads its private
  `_get_sync_client()` and `_get_async_client()`. If a CrewAI release
  renames them, it raises a `TypeError` rather than record nothing.
- An LLM that goes through LiteLLM has no such client and is refused.

**`trace_crewai_tools(tools)`** records each tool call as a `tool` span
named after the tool.

- The span's input is the model's arguments, after CrewAI has validated
  them with the tool's `args_schema`, so a default the schema fills in is
  recorded too.
- It wraps a `BaseTool`'s `_run`, and its `_arun` if it defines one, and a
  `@tool` function's `func`. Both of CrewAI's tool paths (native function
  calling and ReAct) end there, so each call is recorded once.
- The tools are changed in place and returned.

Replay works as for any agent (see [REPLAY.md](REPLAY.md)):

```python
result = r8.replay(ask, source_trace_id=trace_id, from_span_id=span_id, live_tools=["get_weather"])
```

The served calls make no HTTP request, and a tool before the replay point
is not run.

## 2. Over OTLP

CrewAI's tracing module can export its spans to any OTLP endpoint. Its
spans carry the OpenTelemetry GenAI attributes the server reads (see
[OTLP.md](OTLP.md)):

```python
from crewai.telemetry.tracing.session import otlp_exporter, telemetry_session

exporter = otlp_exporter(
    "http://127.0.0.1:4000/otlp/v1/traces",
    headers={"Authorization": f"Bearer {REINCARN8_API_KEY}"},
)
with telemetry_session(kickoff_id="weather-1", automation_name="weather", exporters=[exporter]):
    crew.kickoff()
```

Each run is a trace:

- `execute crew` at the root, then `execute task` and `execute agent`;
- a `call llm` span per model call (the model, tokens, and the input and
  output messages);
- a `call tool` span per tool call (its arguments and result). The server
  stores it as `call tool <name>`, such as `call tool get_weather`, so tool
  calls can be told apart; the name CrewAI sent is kept in the
  `reincarn8.otlp.span_name` attribute (see [OTLP.md](OTLP.md)).

`crewai.telemetry.tracing.session` is not a documented public API (checked
against crewai 1.15.54). Like every OTLP trace, these can be inspected and
priced but not replayed: to replay, record with the helpers above.

`CREWAI_DISABLE_TELEMETRY` does not turn this export off.
OpenInference's `CrewAIInstrumentor` and OpenLIT also export CrewAI over
OTLP, but they have not been tested with Reincarn8.

## Caveats

- **Set `max_retry_limit=0` on the agent in replays and cassette tests.**
  - CrewAI runs a failed task again, by default twice, on any error,
    including a replay error.
  - A replay that diverged still fails correctly: after a divergence,
    every later model and tool call in it throws the same error (see
    [REPLAY.md](REPLAY.md)).
  - With retries off, it fails at once with that error, instead of after
    two more attempts.
- **A refused tool goes back to the model.** With native function calling
  (CrewAI's default for OpenAI and Anthropic models), a tool's error is
  handed to the model as `Error executing tool: ...`, and the run goes on.
  So a tool refused in a replay (not in `live_tools`) is shown to the model,
  and the replay reports it in `calls["blocked"]`.
  - CrewAI's ReAct path calls a failing tool again several times before
    the error reaches the model, so prefer native function calling.
- **Anthropic counts tokens first.** CrewAI's Anthropic LLM calls
  `messages.count_tokens` before each model call. Those calls are not
  recorded, so a replay or a cassette test still makes them, with your API
  key, streaming or not; without network access CrewAI falls back to an
  estimate.
- **Tool cache.** With `Crew(cache=True)`, a cached tool result skips the
  tool, so there is no tool span. Keep the cache off (the default) when
  recording.
- **Large tool results.** By default (`use_better_compaction=True`), CrewAI
  replaces a very large tool result with a message that holds a random id,
  which the model then repeats. The next model call then differs from the
  recording. Turn it off for replays. This comes from reading CrewAI's
  source and has not been tested.
- **The date.** `inject_date=True` puts the current date in the prompt, so
  a replay on another day diverges. It is off by default. This also comes
  from reading the source and has not been tested.
- **Memory and knowledge.** Memory recall and knowledge search add what
  your stores hold now to the prompt, and their embedding calls do not go
  through the wrapped LLM. Turn them off in replays, or use a fresh store.
