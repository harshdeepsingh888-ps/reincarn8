# reincarn8 (Python)

The Python SDK for [Reincarn8](https://github.com/harshdeepsingh888-ps/reincarn8), a **replay-first debugger for
AI agents**. It records your agent's steps as spans, wraps OpenAI, Anthropic and Gemini clients, and replays a recorded
run from any step, without paying again for the steps before it.

- Python 3.10 or later, zero runtime dependencies.
- The same wire format, reserved attributes and replay semantics as the TypeScript SDK
  ([`packages/sdk`](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/packages/sdk/README.md)), down to the bytes of canonical JSON and its hashes.
- Nothing the SDK does raises into your code: problems are logged once per kind (logger `reincarn8`).

## Install

Install it from PyPI into a virtual environment.

PowerShell:

```powershell
py -m venv .venv
.venv\Scripts\python.exe -m pip install reincarn8
```

bash (Linux, macOS, Git Bash):

```bash
python3 -m venv .venv && .venv/bin/python -m pip install reincarn8
```

The commands name the environment's Python rather than a bare `python` or `pip`: on Windows, `python` may be the
Microsoft Store's placeholder ("Python was not found") even where `py` and `pip` work, and calling
`.venv\Scripts\python.exe` needs no `Activate.ps1`, which PowerShell's default execution policy blocks. In this README,
`python` means that Python: `.venv\Scripts\python.exe` on Windows, `.venv/bin/python` elsewhere.

To work on the SDK, install a clone of the repository in editable mode instead, from its root:
`python -m pip install -e ./python`. [Development](#development) installs `"python[dev]"`, which adds the test and
lint tools.

`reincarn8.__version__` is the SDK's version (also exported as `SDK_VERSION`, the same value, as in the TypeScript
SDK).

## Try it offline

A cassette test, in two minutes, with no server, no API key and no network: record a run of a small agent, replay it
as a pytest test, then change one line and watch the test fail. In an empty folder, make a virtual environment and
install the SDK and pytest into it.

PowerShell:

```powershell
py -m venv .venv
.venv\Scripts\python.exe -m pip install reincarn8 pytest
.venv\Scripts\Activate.ps1
```

bash (Linux, macOS, Git Bash):

```bash
python3 -m venv .venv && .venv/bin/python -m pip install reincarn8 pytest
source .venv/bin/activate
```

If PowerShell refuses to run `Activate.ps1`, run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once, or call
`.venv\Scripts\python.exe -m pytest` wherever this section says `pytest`.

### The agent

Save this as `agent.py`. Its model is a plain function under `@r8.span(kind="llm")`, standing in for a real model
call: a cassette serves an OpenAI, Anthropic or Gemini call the same way.

```python
from reincarn8 import Reincarn8

r8 = Reincarn8(enabled=False)  # no server and no key: nothing is sent anywhere


@r8.span(kind="tool")
def get_weather(city: str) -> dict:
    return {"city": city, "sky": "light rain", "temperature_c": 14}


@r8.span(kind="llm", name="model")
def model(prompt: str) -> str:
    # Stands in for a real model call. A replay serves what it returned, so the test never calls it.
    return "Yes, take an umbrella." if "rain" in prompt else "No umbrella needed."


@r8.trace("umbrella-agent")
def umbrella_agent(city: str) -> str:
    weather = get_weather(city)
    prompt = f"It is {weather['temperature_c']} degrees with {weather['sky']} in {city}. Do I need an umbrella?"
    return model(prompt)
```

### The test

Save this as `test_agent.py`, beside it:

```python
from agent import r8, umbrella_agent


def test_umbrella_agent(reincarn8_cassette):
    run = reincarn8_cassette(lambda: umbrella_agent("Oslo"), reincarn8=r8)
    assert run.value == "Yes, take an umbrella."
```

### Record it, replay it, break it

1. Record the cassette, in PowerShell or bash:

   ```bash
   pytest --reincarn8-record=missing
   ```

   pytest's header says `reincarn8: recording cassettes (missing, from --reincarn8-record)`. The run is recorded to
   `cassettes/test_agent/test_umbrella_agent.json`, beside the test. Commit it with the test.
2. Run `pytest`. The test passes: it replays the cassette, and serves the tool and the model from it.
3. In `agent.py`, change `Do I need an umbrella?` to `Should I take an umbrella?`, and run `pytest` again. The model
   now gets another prompt than the one recorded, and the test fails:

   ```text
   reincarn8.testing.CassetteMismatch: the replay did not follow the cassette (input_mismatch at the llm "model" call, step 2 of 2):
   - input_mismatch: The llm "model" call (step 2 of 2, recorded span e652afe4d38ec2e4) has another input than the recording: at [0], recorded "It is 14 degrees with light rain in Oslo. Do I need an umbrella?" vs now "It is 14 degrees with light rain in Oslo. Should I take an umbrella?"
   If the change is intended, record the cassette again with REINCARN8_RECORD=all (or pytest --reincarn8-record=all).
   ```

   The span id is your run's. If the change is intended, record again with `pytest --reincarn8-record=all`.

The same works with a real model: wrap your client with `wrap_openai`, `wrap_anthropic` or `wrap_genai` (see
[LLM wrappers](#llm-wrappers) and [Gemini](#gemini-google-genai)), record once with your key, and the test replays without it.
[Record and cassette tests](#record-and-cassette-tests) has the rest: outcome checks, async, reports. To send traces
to the viewer as well, carry on with the quick start.

## Quick start

This needs a running server and its API key, the `openai` package (`python -m pip install openai`) and an OpenAI
API key.
The server runs from its published Docker image, with no clone
([the published image](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/SELF_HOSTING.md#without-a-clone-the-published-image)), or from a clone of the
repository ([the 60-second path](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/README.md#or-the-60-second-path-with-docker) or
[the quickstart](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/README.md#quickstart-the-first-10-minutes)).
On its first start the server prints an API key once, and a link to create your account in the viewer, where you can
make more keys.

The SDK reads its settings from the environment only, never from a `.env` file: the key you saved in the root `.env`
in the main README's quickstart is read only by the example scripts and the CLI. Set both keys in the shell that runs
your code. To use a `.env` anyway, load it before you create `Reincarn8`, for example with python-dotenv's
`load_dotenv()`. When the SDK finds no key but `./.env` has one, its warning says so.

PowerShell:

```powershell
$env:REINCARN8_API_KEY = "at_..."
$env:OPENAI_API_KEY = "sk-..."
```

bash:

```bash
export REINCARN8_API_KEY=at_...
export OPENAI_API_KEY=sk-...
```

```python
import os

from reincarn8 import Reincarn8, wrap_openai
from openai import OpenAI

r8 = Reincarn8()  # reads REINCARN8_API_KEY and REINCARN8_BASE_URL (default http://127.0.0.1:4000)
client = wrap_openai(OpenAI(), reincarn8=r8)

@r8.span(kind="tool")
def get_weather(city: str) -> dict:
    return {"city": city, "temperature_c": 14}

@r8.trace("weather-agent")
def agent(question: str) -> str:
    weather = get_weather("Oslo")
    reply = client.chat.completions.create(
        model="gpt-4o-mini", messages=[{"role": "user", "content": f"{question} {weather}"}]
    )
    trace_id = r8.current_span().trace_id
    # The viewer at the server's address; a browser keeps its key for localhost, as the README opens it.
    viewer = os.environ.get("REINCARN8_BASE_URL", "http://127.0.0.1:4000").replace("127.0.0.1", "localhost")
    print(f"Trace {trace_id}: {viewer.rstrip('/')}/traces/{trace_id}")
    return reply.choices[0].message.content

agent("Do I need an umbrella?")
r8.shutdown()  # sends what is still queued
```

It prints the trace's link in the viewer. Open it once `r8.shutdown()` has sent the spans.

**Next:** in the viewer, pick a span and press **Replay from here**. It gives you the
[`r8.replay`](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/python/README.md#replay) call to paste, with the IDs filled in, and
[**Make this a test**](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/TESTING.md#turn-a-failed-run-into-a-test) turns a run into a cassette test.

Without an API key, or with `enabled=False`, the SDK records nothing and only runs your code. With
`enabled=False`, the `disabled` message comes at the first traced call, and never inside `r8.record`, `r8.replay`
or `cassette_test`.

On Windows, write `127.0.0.1` rather than `localhost` in `REINCARN8_BASE_URL` when the server runs on your machine. It
listens on IPv4 only by default, in Docker or from source, and Python tries `localhost` as `::1` first, which adds about 2 seconds to every request.

## Spans

`r8.trace()` starts a new trace and `r8.span()` a child of the active span. `r8.wrap()` traces a function. Each one
works as a context manager or as a decorator, on sync and async functions:

```python
with r8.trace("answer", input={"question": q}) as span:
    with r8.span("search", kind="retrieval", input=q) as search:
        search.set_output(results)
    span.set_usage(input_tokens=120, output_tokens=40, cost_usd=0.0004)
    span.set_model("gpt-4o-mini", "openai")
    span.set_attributes({"user.tier": "pro"})

@r8.trace                      # the function's name; input: its arguments; output: its return value
async def run(question): ...

@r8.span(kind="tool")          # kinds: agent, llm, tool, retrieval, function
def send_email(to, body): ...

fetch = r8.wrap(requests_get, name="fetch", kind="tool")
```

- **Context:** the active span lives in a `contextvars.ContextVar`, so it follows `await` and asyncio tasks. A new
  thread starts with no active span.
- **Inputs and outputs:**
  - a decorated function's input is its positional arguments, then its keyword arguments as one object;
  - its output is the return value, unless `span.set_output()` chose another (recorded as
    `reincarn8.output.source = "set_output"`);
  - inside a decorated function, `r8.current_span()` gives the span handle;
  - a function that returns a generator or an async generator (a generator function, or one that returns such an
    object) is traced while you read it: the span ends when the generator returns, raises (the span's error) or is
    closed early, by `close()`, `aclose()` or a `break` that lets it go (the span is then marked
    `reincarn8.stream.incomplete`), and spans its body opens are inside it. Its values are not recorded: the span
    has no output and, with content captured, `reincarn8.output.source` is `"iterator"` (or `"async_iterable"`, the
    TypeScript SDK's names), so a replay refuses it with
    `not_replayable` rather than give your code something it did not read. Return a list to have the call recorded
    and served.
- **The span handle** (`as span`, or `r8.current_span()`) is a `SpanHandle`: `trace_id` and `span_id` (properties; all
  zeros when nothing is recorded), `set_output(output)`, `set_usage(...)`, `set_model(model, provider=None)` and
  `set_attributes(attributes)`. No method raises, and calls after the span ended are ignored.
- **Exporting:**
  - spans are sent from a background thread in batches, gzipped above 16 KiB;
  - retries back off and honour `Retry-After`; a 401 stops sending, and a 413 splits the batch;
  - after a `502`, `503` or `504` the server, or the host in front of it, is there but still starting (a restart, a
    deploy, a free host that sleeps when nobody uses it). The batch is then kept and tried for 60 s, at most 5 s apart
    (`Retry-After` aside), not 3 times, and a `server_unavailable` report says so after the third try;
  - once a batch has used up its 3 attempts (no answer, a network error or a 5xx), or those 60 s, the rest of that
    send is dropped without being tried, with one `export_failed` report, and the next send tries a single request
    before it retries again. So a server that cannot be reached holds `r8.flush()` for one batch's retries plus one
    request (about 33 + 10 s, or 70 + 10 s if it said it was starting), not one batch's retries per batch. Spans
    queued after the send that gave up are still tried, and once the server answers, full retries resume;
  - when the queue holds `max_queue_size` spans or `max_queue_bytes` bytes of their JSON, the oldest spans are
    dropped to make room (reported once as `queue_full`);
  - `r8.flush(timeout)` and `r8.shutdown(timeout)` wait for delivery. Without either, an exit handler tries once, for
    up to 5 s, and says how many spans it could not send: end your program with `r8.shutdown()`, which waits for a
    server that is starting;
  - `r8.stats()` returns `Stats(queued_spans, exported_spans, dropped_spans)`: spans waiting to be sent, accepted by
    the server, and given up on.

Options: `api_key`, `base_url`, `enabled`, `capture_content` (False: no inputs or outputs), `mask` (hides secrets and
personal data: see [Hiding secrets](#hiding-secrets)), `max_payload_bytes`
(default 1 MiB per field; larger values become a truncation marker carrying the whole value's SHA-256),
`max_queue_size` (default 10,000 spans), `max_queue_bytes` (default 64 MiB), `max_batch_size`, `max_batch_bytes`,
`flush_interval` (seconds), `logger` (a callable given a
`Problem(type, message, error)` for each problem inside the SDK; by default each type is logged once, as a warning,
to the `reincarn8` logger), `transport` (a callable given `(url, headers, body)`, the body as gzipped or plain
bytes, which sends the request and returns a `reincarn8.Response(status, headers, body)` with the answer's status,
headers and text, or raises on a network failure; the default uses `urllib`).
A span's input is serialized when the call starts, so a function that mutates its arguments records them as they
were when it was called. A `set_output` value is serialized when it is set, a return value when the span ends;
attributes are read when the span ends.

## Good and bad runs

A run that ended without an error can still be wrong. A check of your own can say so, and the viewer then shows it,
lists the bad runs and counts them over time. Score a run once it has ended, by its trace ID:

```python
with r8.trace("refund agent", input=ticket) as span:
    answer = refund_agent(ticket)
    span.set_output(answer)

r8.score(
    span.trace_id,
    "right-amount",
    good=answer["amount"] == ticket["amount"],
    note=f"Refunded {answer['amount']} of {ticket['amount']}",
)
```

`r8.score(trace_id, name, good, *, value=None, note=None)` sends the run's spans first, then the score, and waits for the
answer: in async code, `await asyncio.to_thread(r8.score, ...)`. It returns True once the server has the score. It never
raises: otherwise it returns False, and `logger` gets why, as `score_failed`. `value` is a number behind it, such as a
judge's 0.82. A score of the same name takes the earlier one's place. See [docs/SCORES.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/SCORES.md).

## Hiding secrets

A mask hides secrets and personal data in what is recorded, and leaves the rest readable. Your agent, its tools and the
model get the values as they are.

```python
from reincarn8 import Reincarn8, create_mask

r8 = Reincarn8(mask=create_mask())
# {"to": "ana@example.com", "api_key": "k-123"} is recorded as {"to": "ana@example.com", "api_key": "[masked]"}
```

`create_mask()` finds what has a known form or a telling name. It can't know that a sentence is private. Its arguments,
all by keyword:

- `secrets` (default True): API keys and tokens in the forms OpenAI, Anthropic, Google, AWS, GitHub, GitLab, Slack,
  Stripe, npm, PyPI and Hugging Face use; JSON Web Tokens, `Bearer` values, private keys, passwords in URLs; and any
  value named like a secret, such as `password`, `api_key`, `client_secret` or `Authorization`.
- `card_numbers` (default True): payment card numbers, 13 to 19 digits that pass the card checksum.
- `emails` (default False): email addresses. Agents often look things up by them, and with a mask they all look the
  same.
- `keys`: other names whose values to hide, with all they contain: `["phone", "address"]`. Case, `_` and `-` don't
  matter.
- `patterns`: anything else, every match of each regular expression: `[r"EMP-\d+"]`.

What to know about it:

- **Masked:** inputs, outputs, attributes, error messages, and what `r8.record`, `r8.replay`, `cassette_test` and
  `r8.find_break` report of a run's output.
- **Not masked:** the names of spans and models, and the `value` an outcome holds for your own code. Spans another tool
  sends to the server over OTLP never pass through this SDK.
- **Use the same mask to record and to replay.** See
  [Replaying with a mask](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/REPLAY.md#replaying-with-a-mask).

### Your own mask

`mask` also takes a function of your own, a `Mask`. It gets one text at a time and the names that lead to it, and
returns the text to record:

```python
from reincarn8 import Reincarn8, create_mask

usual = create_mask()


def mask(text: str, path: tuple[str, ...]) -> str:
    return "[masked]" if path[-1:] == ("diagnosis",) else usual(text, path)


r8 = Reincarn8(mask=mask)
```

It is called for each string, for each number (as text; a number it leaves as it is stays a number), and for each dict
key that isn't a plain name, such as an email address. If it raises, or returns something else than a string, that text
is recorded as `[mask failed]`, and the logger gets a `mask_failed` problem.

## LLM wrappers

```python
from anthropic import Anthropic
from openai import OpenAI

from reincarn8 import Reincarn8, wrap_anthropic, wrap_openai

r8 = Reincarn8()
openai_client = wrap_openai(OpenAI(), reincarn8=r8)           # chat.completions and responses: create, parse, stream
anthropic_client = wrap_anthropic(Anthropic(), reincarn8=r8)  # messages and beta.messages: create, stream
```

- **What is recorded:** each call is an `llm` span with the request as its input, and the reply as its output
  (messages, tool calls, content blocks). The input leaves out how the call was sent (`extra_headers`, `extra_query`,
  `timeout`), as the TypeScript SDK does; `extra_body`, which the model receives, stays. It also carries:
  - the model and token usage. `inputTokens` is every prompt token, cached ones included;
  - the response ID;
  - the finish reasons;
  - the cached part of the prompt, as the attributes in the table below, when the response reports it (0 included).
- **What you get back:** sync and async clients both work, streaming included. The objects returned are the
  provider's own, so a stream is still an `openai.Stream`, observed as you iterate it. Closing a stream early
  marks the span `reincarn8.stream.incomplete`.
- **Copies:** a copy made with `client.with_options(...)` or `client.copy(...)` is wrapped too, with the same
  `reincarn8`, so a request sent through one is recorded and served. Pydantic AI sends every request through such a
  copy when its model settings set `max_retries`.
- **Raw responses:** a call made through `with_raw_response` or `with_streaming_response` is recorded from the value
  its `parse()` returns, so it gets the same span as a plain call; a raw response never parsed sends no span. Served in
  a replay, such a call returns a stand-in whose `parse()` gives the served value, with no request ID and no headers.
  Its body is the served value as the API's JSON, read as the live response reads it: `read()`, `text()`, `json()`,
  and `iter_bytes()`, `iter_text()` and `iter_lines()` (awaitable, and async iterators, from an async client). A
  served stream has no body: reading or iterating it raises `TypeError`; iterate `parse()` instead.
- **Structured outputs:** `chat.completions.parse`, `beta.chat.completions.parse` and `responses.parse`, sync, async
  and through `with_raw_response`, are recorded as `create` is. The input is the request body sent, with the
  `response_format` or `text_format` class as its JSON schema; the output is what `create` records for the same
  reply. Served, the call returns a `ParsedChatCompletion` or `ParsedResponse` made from the recorded reply by the
  SDK's own parser, so `parsed` and parsed tool arguments come back as they do live. A call the parser refuses live
  (`LengthFinishReasonError`, `ContentFilterFinishReasonError`) keeps its token usage on its failed span; replayed,
  it raises as any failed call does, a `RecordedCallError` subclass with the same name. The `stream()` helpers
  (`chat.completions.stream`, `beta.chat.completions.stream`, `responses.stream`) call `create`, so they are recorded
  and served too. Anthropic's `messages.stream()` and `beta.messages.stream()` helpers send their request
  themselves, not through `create`; they are recorded and served as well, so `text_stream` and
  `get_final_message()` work in a replay. A served `beta.messages` reply has the beta classes (`BetaMessage`,
  `BetaRawMessageStreamEvent`), as live.
- **Recorded Anthropic streams** keep each tool block's input JSON text exactly as the model streamed it (spacing,
  `1.0`, key order), under the reserved key `reincarn8.input_json` on the recorded block, as the TypeScript SDK does.
  A replayed stream sends that text again when it still parses to the block's `input`, and the key never reaches
  your code.

| Attribute | OpenAI | Anthropic |
| --- | --- | --- |
| `gen_ai.usage.cache_read.input_tokens` | `usage.prompt_tokens_details.cached_tokens` (Chat Completions, including a stream's final usage chunk) or `usage.input_tokens_details.cached_tokens` (Responses) | `usage.cache_read_input_tokens` |
| `gen_ai.usage.cache_creation.input_tokens` | `usage.prompt_tokens_details.cache_write_tokens` (Chat Completions, including a stream's final usage chunk) or `usage.input_tokens_details.cache_write_tokens` (Responses) | `usage.cache_creation_input_tokens` |

For Anthropic, `inputTokens` is `input_tokens` plus both cache counts; OpenAI's input count already includes its cached
tokens. So that a cost can use the rate the call was actually billed at, the span also keeps what the response says
about how it was served, each only when reported (0 included):

| Attribute | OpenAI | Anthropic |
| --- | --- | --- |
| `anthropic.usage.cache_creation.ephemeral_5m_input_tokens` | Not reported by OpenAI | `usage.cache_creation.ephemeral_5m_input_tokens` |
| `anthropic.usage.cache_creation.ephemeral_1h_input_tokens` | Not reported by OpenAI | `usage.cache_creation.ephemeral_1h_input_tokens` |
| `openai.usage.cache_creation.ttl_30m_input_tokens` | `usage.input_tokens_details.cache_write_tokens_details.ttl_30m_tokens` (Responses) | Not reported by Anthropic |
| `openai.usage.cache_creation.ttl_12h_input_tokens` | `usage.input_tokens_details.cache_write_tokens_details.ttl_12h_tokens` (Responses) | Not reported by Anthropic |
| `reincarn8.llm.service_tier` | `service_tier` of the response (for a stream, the last chunk that has it), verbatim: `"priority"` and `"fast"` are both OpenAI's Fast tier; `"auto"` is never recorded | `usage.service_tier` |
| `reincarn8.llm.speed` | Not reported by OpenAI | `usage.speed` |

For an Anthropic stream these are read from `message_start` and updated by `message_delta`; a field a later event
leaves out or sends as `None` keeps its earlier value, as does each key inside `cache_creation`. A call served in a
replay hands back these counts and details where the response had them, but its own span records no tokens and none of
these attributes: nothing was spent.

## Gemini (google-genai)

For Google's Gemini models, on the Gemini API or Vertex AI, through a `google.genai.Client` of google-genai (tested
with google-genai 3.12.0 and made-up replies, not against the live API). `wrap_genai(client, reincarn8=None)` traces
four methods, and so chats (`client.chats`), which call them:

| Method | Span |
| --- | --- |
| `client.models.generate_content`, `client.aio.models.generate_content` | One `llm` span per call |
| `client.models.generate_content_stream`, `client.aio.models.generate_content_stream` | One `llm` span per call, traced as you read the stream |

```python
from google import genai

from reincarn8 import wrap_genai

client = wrap_genai(genai.Client(), reincarn8=r8)  # key: GEMINI_API_KEY or GOOGLE_API_KEY; vertexai=True for Vertex AI
response = client.models.generate_content(model="gemini-2.5-flash", contents="Capital of France?")
```

The client is patched in place and returned (wrapping it twice records each call once), and you get google-genai's
own objects back. google-genai is not a dependency of `reincarn8`, and importing `reincarn8` does not import it.
The spans are those `wrapGenAI` records in TypeScript (both SDKs pass `fixtures/contract/genai-calls.json` and
`genai-cost.json`), so a cassette recorded in one SDK replays in the other:

| Field | Value |
| --- | --- |
| name | `generate_content <model>`, with the model from the request |
| provider | `gcp.gemini`, or `gcp.vertex_ai` for a client made with `vertexai=True` |
| model | The response's `modelVersion`, else from the request, without `models/` |
| input | The request as the API's camelCase JSON, minus `config.http_options`. A config object is dumped with the API's names; a config dict keeps its values as given, with the API's names. A Python function in `tools` is recorded as `{"callableTool": true}`. A pydantic class (or other type) as `response_schema` is recorded as the schema the client sends for it |
| output | The candidate's content, `{role, parts}`, or the list of them when there are several. For a stream, the merged content: text joined to the text before it, thoughts to thoughts |
| tokens | From `usage_metadata`. `inputTokens` is `prompt_token_count`, which includes the cached ones, plus `tool_use_prompt_token_count`. `outputTokens` is `candidates_token_count` plus `thoughts_token_count` |

| Attribute | Value |
| --- | --- |
| `gen_ai.response.id`, `gen_ai.response.finish_reasons` | `response_id`, and each candidate's `finish_reason` |
| `gen_ai.usage.cache_read.input_tokens` | `cached_content_token_count` |
| `reincarn8.llm.service_tier` | `service_tier`, or for Vertex AI the tier its `traffic_type` names (`priority`, `flex`, `offpeak`, `provisioned_throughput`). Left out for `unspecified` and `ON_DEMAND`, the standard tier |
| `reincarn8.genai.response` | The rest of the response, so that a replay can return all of it: everything but the candidates' content, the HTTP headers and `parsed` |
| `reincarn8.genai.chunks` | For a stream, its chunks, whole and in order. A replay serves exactly these |
| `reincarn8.genai.afc`, `reincarn8.genai.usage_scope` | See automatic function calling, below |

`reincarn8.genai.response` and `reincarn8.genai.chunks` share one `max_payload_bytes` between them, apart from the
output's. A replay refuses to serve a call when one of them was cut ("its output was cut by max_payload_bytes"). With
`capture_content=False` the chunks are not recorded, and of the response only `usage_metadata`, `model_version`,
`response_id`, `create_time` and each candidate's `index`, `finish_reason` and `safety_ratings` are.

- **A blocked prompt:** the API answers with `prompt_feedback.block_reason` and no candidates, and the client
  returns that response. The span ends with the error `PromptBlocked`, "The prompt was blocked: <reason>"; a replay
  ends it the same way and returns the response.
- **Errors:** a failed call raises google-genai's `ClientError` or `ServerError`, and so does its replay, by the
  recorded HTTP status: `code`, `str(error)` and the RPC `status` as recorded, with no response object.
- **Streams:** the request goes out when you first read the stream (the first `next()`, or the first `__anext__`
  after the `await`), and the span starts then. A stream you stop early ends its span with what it had read, marked
  `reincarn8.stream.incomplete`, when it is closed: by `close()` or `aclose()`, or, after a `break`, when Python lets
  the generator go (at once for a sync one; for an async one, when the event loop finalizes it, at the latest when
  `asyncio.run` returns). A stream that broke off is replayed with the chunks it had sent, then its error. An
  automatic continuation (the client asking the API to go on with a long answer) is one span with the merged answer,
  streamed or not.
- **Served responses** are google-genai's own `GenerateContentResponse` objects, built as the client builds them: so
  `parsed` comes back from your `response_schema`, as live.

**Automatic function calling.** Given Python functions as `tools` (or MCP sessions, on `client.aio`), the client runs
them itself and asks the model again, up to `maximum_remote_calls` times, inside your one call. That call is one span,
with `reincarn8.genai.afc: true`:

- **Its usage covers the last round trip only.** The client returns no other, and the span says so:
  `reincarn8.genai.usage_scope: "last_round_trip"`.
- **The tools are not traced by themselves.** Decorate them with `@r8.span(kind="tool")`: their spans are then
  children of the call. A served call runs no tool.
- **In a stream,** the span describes the last round trip too: a round trip ends where the chunks'
  `automatic_function_calling_history` grows. With `ignore_call_history`, which leaves it out, a round trip ends where
  the response id changes, and with no response ids either, the round trips' answers are merged into one output. Every
  chunk after the first round trip carries that whole history, so a long one can exceed `max_payload_bytes`, and the
  call then cannot be replayed.
- **`automatic_function_calling_history`:** the client sets it to `[]` on every call where automatic function calling
  is not off, even when no tool ran. The recording leaves that empty list out, as the API's JSON (and a TypeScript
  recording) has none; a replay puts it back by the client's own rule, so you get what a live call gives.
- **Chats run the tools themselves:** `chat.send_message` calls `generate_content` once per round trip, with automatic
  function calling off, so a chat gives a span per round trip, each with its own usage. Between them the chat runs
  your functions live, in a replay too, unless they are decorated with `@r8.span(kind="tool")`, whose calls a
  replay serves.
- **Across SDKs:** the Python client yields no chunk for the tools' results in a stream, where `@google/genai` does.
  A Python recording of a streamed call with automatic function calling replays in TypeScript without them; a
  TypeScript one replays in Python with them left out, as the Python client would. A failed call recorded in Python
  is a `ClientError` or `ServerError`, which a TypeScript replay throws as its default error of that name, with the
  recorded status and message; an `ApiError` recorded in TypeScript is raised in Python as a `ClientError` or
  `ServerError`.

## Replay

```python
result = r8.replay(agent, source_trace_id=trace_id)   # full replay: every llm/tool/retrieval call served
result = r8.replay(agent, source_trace_id=trace_id, from_span_id=span_id, live_tools=["send_email"])
result = await r8.areplay(async_agent, cassette=cassette_dict)  # in async code; the cassette as a dict
```

`r8.replay(fn, …)` runs `fn()` again, with the recorded trace standing in for every step before `from_span_id`.
The ids come from the viewer: **Replay from here** on a span gives this call with its trace and span ids filled in.
For a cassette, copy a span's id from `python -m reincarn8 inspect <file>` (see [Command line](#command-line)).


- **Before the point:** `llm`, `tool` and `retrieval` calls return (or raise) what they did in the recording without
  running. `agent` and `function` spans run again.
- **The point, and what comes after it:** run live. A tool whose input changed is refused with `ReplayBlockedError`
  unless it is listed in `live_tools` (or `live_tools="all"`), so a replay never repeats a side effect by accident.
- **`from_span_id=None`:** a full replay, which calls no provider at all.
- **Matching:** each call is matched to a recorded span with the same kind and name under the same parent. The
  first one with an equal input (SHA-256 of canonical JSON) wins, in sequence order.
- **Divergences:** each one carries `region` = `"before"`, `"point"` or `"after"`. Before the point, a divergence
  raises `ReplayDivergenceError` at the call; pass `on_divergence="live"` to let it run live instead.

`ReplayResult` holds `trace_id` (the replay's own trace), `source_trace_id`, `from_span_id` (`None` for a full
replay), `outcome`, `divergences`, `calls` (`{"cached", "live", "blocked"}`), `steps`, `inputs_verified` and
`reached_replay_point` (whether the replay point ran; `None` for a full replay). `outcome` is an
`Outcome(ok, value, error)`: what `fn` returned (`ok` is true, the value in `value`) or raised (the exception in
`error`); `outcome.unwrap()` returns the value or raises the error. `r8.replay` itself raises `ReplaySetupError`,
before `fn` runs, or `TypeError` once `fn` has returned a generator (see
[Record and cassette tests](#record-and-cassette-tests)).

- **`steps`:** a `ReplayStep(span_id, parent_span_id, source_span_id, name, kind, mode, status, duration_ms)` per span
  of the replay, in the order they started; `mode` is `"cached"` (served, its function not called), `"live"` or
  `"blocked"` (a tool blocked for a new input, or a call stopped at a divergence).
- **`divergences`:** a `Divergence(kind, name, span_kind, region, message, span_id, source_span_id, path, recorded,
  replayed)` each; `kind` is `input_mismatch`, `unexpected_call`, `name_mismatch`, `unexpected_trace`, `missing_call`,
  `replay_point_not_reached` or `other_client` (first, when a diverged replay's calls went through another
  Reincarn8 client: replay with the agent's own `r8`). An `input_mismatch` says which call (`The 3rd llm "chat" call (step 5 of 200, ...)`)
  and where the inputs first differ; `path`, `recorded` and `replayed` hold that, and are `None` otherwise. A
  wrapped function's input is its list of arguments, so the path starts at the argument's index.
  [docs/REPLAY.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/REPLAY.md) explains each kind and the message, with the same fields in camel case as the
  server and the TypeScript SDK give them.
- **Printing** a `ReplayResult`, `RecordResult` or `CassetteRun` gives a one-line summary; `to_json()` and the
  fields have everything.

- **Served LLM calls** come back in the provider's own types: a `ChatCompletion`, a `Response` with `output_text`, an
  Anthropic `Message`. A served stream yields the provider's chunk or event types.
- **A call that failed in the recording** raises a `RecordedCallError` subclass named after the recorded error type.
  When that type is a built-in exception (`ValueError`, `KeyError`, `TimeoutError`), the error is also an instance of
  it, so `except ValueError` catches it in a replay as it did live.
  A failed API call's HTTP status is recorded too, and set again as `status_code` and `status`, so a retry policy
  that reads it (a 400 is not retried, a 429 is) decides as it did live. `is_replayed_error(error)` tells such an
  error apart from your code's own errors and from the replay's (`ReplayDivergenceError`, `ReplayBlockedError`,
  `ReplaySetupError`).
- **A `with` block** cannot be skipped, so it is never served from the recording. Put calls you want served in
  decorated functions or LLM wrappers.

### Find where it broke

`r8.find_break(fixed_agent, source_trace_id=...)` (`await r8.afind_break(...)` for an async agent) replays a failed
run with your fix from one step after another, from the latest before the failure back toward the start, and stops
at the first replay that succeeds (and passes `expect`, outcome matchers from `reincarn8.testing`):

```python
result = r8.find_break(fixed_agent, source_trace_id=trace_id, live_tools=["get_weather"])
if result.found:
    print(f"It broke at {result.found.name}; the fixed run is trace {result.found.replay_trace_id}")
print(result.stopped_by, [(attempt.name, attempt.status) for attempt in result.attempts])
```

- **The result** is a `FindBreakResult`: `source_trace_id`, `strategy`, `found`, `candidates`, `skipped`, `attempts`
  and `stopped_by` (`"found"`, `"exhausted"` or `"max_attempts"`).
- **Steps** are `FindBreakStep(span_id, name, kind, full_replay)`, in two kinds: `found` is a `FindBreakFound` (with
  the succeeding replay's `replay_trace_id`) or None, and `skipped` lists `FindBreakSkipped` (with a `reason`):
  candidates not replayed because their tool may not run live.
- **Each attempt** is a `FindBreakAttempt`: the step, then `status` (`succeeded`, `failed`, `expect_failed`,
  `blocked`, `diverged` or `not_reached`), `replay_trace_id`, `error`, `expect_failures`, `blocked_tools`,
  `divergences`, `calls`, `usage` and `duration_ms`.
- Options: `source_trace_id` or `cassette`, `candidates`, `expect`, `live_tools`, `strategy` (`"linear"`, the
  default, or `"bisect"`) and `max_attempts` (default 8). It raises `ReplaySetupError` before any replay, or
  `TypeError` at its first replay if `fixed_agent` returns a generator.
- After each attempt it waits up to 30 seconds for that attempt's replay trace to be sent, so a long run's attempts
  don't push each other's spans out of the queue.

How it picks the candidates and the failure point: [docs/REPLAY.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/REPLAY.md#find-where-it-broke).

## Record and cassette tests

`r8.record(fn)` runs `fn()` and keeps the trace it starts as a cassette, with or without a server. It returns
`RecordResult(cassette, trace_id, outcome)`, `outcome` an `Outcome` as in a replay. `await r8.arecord(fn)` does
the same for an async function. If `fn()` returns a generator, `r8.record`, `arecord`, `replay`, `areplay` and
`cassette_test` raise `TypeError`: the trace would end before anything read it, so read it inside `fn`, as in
`r8.record(lambda: list(agent()))`.

```python
from reincarn8.testing import cassette_test

def test_weather_agent():
    run = cassette_test(lambda: agent("Umbrella?"), "tests/cassettes/weather.json", reincarn8=r8)
    assert "umbrella" in run.value.lower()

# The fixture's cassette is cassettes/<test file stem>/[<Class>.]<test name>.json beside the test file: here, in
# tests/test_weather.py, tests/cassettes/test_weather/test_with_fixture.json.
def test_with_fixture(reincarn8_cassette):
    assert reincarn8_cassette(lambda: agent("Umbrella?")).value
```

pytest's `--reincarn8-record` option picks the mode for one run, `pytest --reincarn8-record=missing`, and the
`REINCARN8_RECORD` environment variable for every run that sees it, as in CI. The option wins over the variable, and
a test's own `record=` wins over both. While a run records, pytest's header says so and where the mode came from:
`reincarn8: recording cassettes (missing, from REINCARN8_RECORD)`.

| Mode | Behaviour |
| --- | --- |
| `none` | The default. Replay; a missing cassette fails the test |
| `missing` | Record when the cassette does not exist yet, otherwise replay |
| `all` | Always record, overwriting the cassette |

- **A replay calls no provider.** Every recorded llm, tool and retrieval call is served, and any divergence fails
  the test with `CassetteMismatch`. If the run raised an error of its own, such as a `TypeError` in your code, the
  message starts with `the run threw TypeError: ...`, and the error is chained as its cause.
- **The outcome and the output are compared too.** With no divergence, the test fails when the run ends another
  way than recorded (succeeded, or failed with another error), or returns another value, shown as a line diff.
  `compare_output=False` turns the output check off; it is off when `expect` is given.
- **Reports:** with `REINCARN8_REPORT_DIR` set, each run writes a JSON report there.
- **Async:** use `acassette_test`, or `await reincarn8_cassette.arun(fn)`.
- **Outcome checks:** pass `expect=[output_matches("umbrella"), tool_called("get_weather")]` to check what the run
  returned and which tools it called. There are also `output_equals`, `tool_not_called` and `satisfies`, all in
  `reincarn8.testing`. Divergences and another outcome still fail.
- **The full reference** is [docs/TESTING.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/TESTING.md): `cassette_test`'s keywords, the `CassetteRun` it
  returns, the fixture (`CassetteRunner`, `cassette_path_for`), the record modes and the outcome checks.

## OpenAI Agents SDK

An [OpenAI Agents SDK](https://openai.github.io/openai-agents-python/) agent is traced through its OpenAI client and
its tools. Give the Agents SDK a wrapped `AsyncOpenAI`, and put `r8.wrap` under `@function_tool`, which reads the
function's signature and docstring through it:

```python
from agents import Agent, Runner, function_tool, set_default_openai_client
from openai import AsyncOpenAI

from reincarn8 import wrap_openai

set_default_openai_client(wrap_openai(AsyncOpenAI(), reincarn8=r8))  # or a model's openai_client=


@function_tool
@r8.wrap(kind="tool")
def get_weather(city: str) -> str:
    """The current weather in a city."""
    return "14°C, light rain"


agent = Agent(name="weather", instructions="Answer briefly.", tools=[get_weather], model="gpt-4.1")


@r8.trace
async def ask(question: str) -> str:
    return (await Runner.run(agent, question)).final_output


answer = await ask("Umbrella in Oslo?")
```

- **What you get:** one `llm` span per model call (the Responses API, `Runner.run` and `Runner.run_streamed`, with
  tool calls, tokens and the cache counts), and a `tool` span per tool call. `r8.replay`, `r8.record` and
  `acassette_test` work on the run as on any other: replayed from a tool call, the model calls before it are
  served, and a cassette test of the run calls no model.
- **The Agents SDK's own tracing** is separate, and on by default: it sends its traces to OpenAI's platform. Reincarn8
  neither needs nor changes it; turn it off with `set_tracing_disabled(True)` if you do not want it.
- **Upgrading openai-agents** keeps your recordings: the `User-Agent` it sends with its version is a header, and
  headers are not recorded. A change in what it sends the model (its instructions, tool schemas or request fields)
  still makes the model calls replay with `input_mismatch`; record the cassettes again then.
- **Not covered:** the Agents SDK's `OpenAIChatCompletionsModel` goes through `chat.completions.create`, which is
  traced, but only the Responses API is tested here. The Responses WebSocket transport and the Realtime and voice
  pipelines make no call the wrapper sees. Hosted tools (web search, file search) run inside the model call: they show
  in its `llm` span's output, not as `tool` spans.

## LangChain and LangGraph

A [LangChain](https://python.langchain.com/) or [LangGraph](https://langchain-ai.github.io/langgraph/) agent is traced
through its chat models' clients and its tools. Give `ChatAnthropic` and `ChatOpenAI` wrapped clients, and pass the
tools through `trace_langchain_tools`:

```python
from anthropic import Anthropic, AsyncAnthropic
from langchain_anthropic import ChatAnthropic
from langchain_core.tools import tool
from langchain_openai import ChatOpenAI
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition
from openai import AsyncOpenAI, OpenAI

from reincarn8 import trace_langchain_tools, wrap_anthropic, wrap_openai

claude = ChatAnthropic(
    model="claude-sonnet-4-5",
    client=wrap_anthropic(Anthropic(), reincarn8=r8),
    async_client=wrap_anthropic(AsyncAnthropic(), reincarn8=r8),
)

openai_sync = wrap_openai(OpenAI(), reincarn8=r8)
openai_async = wrap_openai(AsyncOpenAI(), reincarn8=r8)
# All four: ChatOpenAI builds the sync pair only when client is missing, and the async pair only when async_client
# is missing, so a pair left out is built unwrapped and its calls are not recorded.
gpt = ChatOpenAI(
    model="gpt-4.1",
    root_client=openai_sync,
    client=openai_sync.chat.completions,
    root_async_client=openai_async,
    async_client=openai_async.chat.completions,
)


@tool
def get_weather(city: str) -> str:
    """The current weather in a city."""
    return "14°C, light rain"


tools = trace_langchain_tools([get_weather], reincarn8=r8)
model = gpt.bind_tools(tools)  # or claude.bind_tools(tools)

builder = StateGraph(MessagesState)
builder.add_node("model", lambda state: {"messages": [model.invoke(state["messages"])]})
builder.add_node("tools", ToolNode(tools, handle_tool_errors=True))
builder.add_edge(START, "model")
builder.add_conditional_edges("model", tools_condition)
builder.add_edge("tools", "model")
graph = builder.compile(checkpointer=InMemorySaver())


@r8.trace
def ask(question: str, thread_id: str) -> str:
    state = graph.invoke({"messages": [("user", question)]}, {"configurable": {"thread_id": thread_id}})
    return state["messages"][-1].content


answer = ask("Umbrella in Oslo?", thread_id="t1")
```

- **What you get:** one `llm` span per model call, streamed or not (`graph.stream` with `stream_mode="messages"`
  streams the model's calls), structured output (`with_structured_output`) included, and a `tool` span per tool call.
  `r8.replay`, `r8.record` and `acassette_test` work on the run as on any other: replayed from a tool call, the model
  calls and tool calls before it are served. Parallel tool calls are matched by their arguments, in any order.
- **`ChatAnthropic`** uses `client` and `async_client` as they are. **`ChatOpenAI`** needs all four of `root_client`,
  `client`, `root_async_client` and `async_client`. It builds the sync pair (`root_client`, `client`) only when
  `client` is missing, and the async pair only when `async_client` is missing: a pair left out is built unwrapped, so
  its calls are not recorded (and building it needs an `OPENAI_API_KEY`), and given `client` without `root_client` it
  has no client for the Responses API.
- **`trace_langchain_tools(tools, reincarn8=None)`** returns copies of the `StructuredTool`s you give it (what `@tool`
  and `StructuredTool.from_function` make), sync and async, and leaves the tools passed in unchanged. Each call is
  recorded with only the arguments the model gave: what LangChain or LangGraph injects (`InjectedState`,
  `InjectedStore`, `ToolRuntime`, `InjectedToolCallId`, a `RunnableConfig` parameter, callbacks) reaches the function
  but is not recorded, so a replay matches the call. Do not use `@r8.wrap` under `@tool` for a tool that takes
  injected values: it records them, and they change on every run. Other tools (a `BaseTool` subclass with its own
  `_run`) are returned unchanged; wrap their work with `r8.wrap(kind="tool")`.
- **A refused tool fails the graph run by default.** After the replay point, a tool call with new arguments that is
  not in `live_tools` raises `ReplayBlockedError`, and `ToolNode`'s default `handle_tool_errors` raises again
  everything but invalid arguments. With `handle_tool_errors=True`, as above, the refusal becomes a `ToolMessage` the
  model sees, and the replay's `calls["blocked"]` counts it.
- **Checkpointers are not recorded.** A replay runs the graph again against the checkpointer you give it: with a
  persistent one and the same `thread_id`, it starts from that thread's latest checkpoint, not the recorded one, and
  writes new checkpoints. Replay with an `InMemorySaver()` or a fresh `thread_id`.
- **Interrupts:** a run paused with `interrupt()` and resumed with `Command(resume=...)` spans several invocations,
  each its own trace. A resumed invocation cannot be replayed on its own: the checkpoint it resumed from is not in
  its recording.
- **Not recorded:** chat models Reincarn8 has no wrapper for (Gemini, Bedrock, Ollama and others), and token counting
  (`get_num_tokens_from_messages`, which calls the provider's count endpoint and goes live in a replay). LangChain's
  own callbacks and LangSmith tracing are separate and unchanged.
- **In a replay**, the traced function must get the same input as the recording (the same question): only what
  happens after the replay point may differ.
- **How this is verified:** checked end to end against langchain-core 1.9.6, langchain-openai 1.8.11,
  langchain-anthropic 1.9.3 and langgraph 1.3.6: `ChatOpenAI` and `ChatAnthropic`, a tool with an injected
  `tool_call_id`; a recording, a full replay, and a replay from a step with a refused and an allowed tool. CI does not
  install LangChain; `tests/test_readme.py` checks the example above with stand-ins for it.

## LlamaIndex

A [LlamaIndex](https://developers.llamaindex.ai/python/framework/) workflow agent (`FunctionAgent`, `ReActAgent`,
`AgentWorkflow`) records and replays like any other: give its LLM a wrapped client, and trace its tools with
`trace_llama_index_tools`.

```python
from llama_index.core.agent.workflow import FunctionAgent
from llama_index.llms.openai import OpenAI as LlamaOpenAI
from openai import AsyncOpenAI

from reincarn8 import trace_llama_index_tools, wrap_openai


def get_weather(city: str) -> str:
    """The current weather in a city."""
    return "14°C, light rain"


agent = FunctionAgent(
    tools=trace_llama_index_tools([get_weather], reincarn8=r8),
    llm=LlamaOpenAI(model="gpt-4.1", async_openai_client=wrap_openai(AsyncOpenAI(), reincarn8=r8)),
)


@r8.trace("ask")
async def ask(question: str) -> str:
    return str(await agent.run(user_msg=question))


print(await ask("Do I need an umbrella in Oslo?"))
```

- **Models:** `llama_index.llms.openai`'s `OpenAI` and `OpenAIResponses` take your wrapped clients as
  `async_openai_client=` (what the agents use) and `openai_client=`; leave `reuse_client` at `True`. The Anthropic LLM
  takes no client: `trace_llama_index_llm(Anthropic(...), reincarn8=r8)` wraps the ones it builds, in place.
- **Tools:** the functions are traced, not the tools, so LlamaIndex builds each `ToolOutput` itself, served or not. A
  `FunctionTool`, an agent or an `AgentWorkflow` is traced in place. The workflow `Context` a tool takes is left out of
  the recorded input, a tool error is served as the same error, and `AgentWorkflow`'s `handoff` is never traced.
- **A served tool does not write to the `Context`.** Name a tool that does in `rerun`
  (`trace_llama_index_tools([...], reincarn8=r8, rerun=["remember_city"])`): it runs in every replay, so keep outside
  calls out of it. `live_tools` does not run it before the replay point.

The details (Anthropic, retries, OTLP) are in [docs/LLAMA_INDEX.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/LLAMA_INDEX.md).

## Microsoft Agent Framework

A [Microsoft Agent Framework](https://github.com/microsoft/agent-framework) `Agent` records and replays like any
other: give its chat client a wrapped client, and trace its tools with `trace_agent_framework_tools`.

```python
from agent_framework import Agent
from agent_framework_openai import OpenAIChatClient
from openai import AsyncOpenAI

from reincarn8 import trace_agent_framework_tools, wrap_openai


def get_weather(city: str) -> str:
    """The current weather in a city."""
    return "14°C, light rain"


agent = Agent(
    OpenAIChatClient(model="gpt-4.1", async_client=wrap_openai(AsyncOpenAI(), reincarn8=r8)),
    "Answer weather questions.",
    tools=trace_agent_framework_tools([get_weather], reincarn8=r8),
)


@r8.trace("ask")
async def ask(question: str) -> str:
    return (await agent.run(question)).text


print(await ask("Do I need an umbrella in Oslo?"))
```

- **Models:** `OpenAIChatClient` (Responses), `OpenAIChatCompletionClient` and Azure OpenAI take a wrapped client as
  `async_client=`, and `AnthropicClient` (a beta) as `anthropic_client=`. Background responses (`background=True`)
  are not recorded, and their polls go out live in a replay.
- **Tools:** the functions are traced, not the tools, so Agent Framework validates the arguments and builds each
  tool result itself, served or not. A `FunctionTool` or an `Agent` is traced in place. The
  `FunctionInvocationContext` a tool takes is left out of the recorded input, a tool error is served as the same
  error, and `HandoffBuilder`'s handoff tools are never traced. `rerun=["name"]` runs a tool that changes in-process
  state again in every replay.
- **Streaming:** read the answer from `await stream.get_final_response()`; with `OpenAIChatClient`, joining every
  update's text doubles it.

The details (models, the session, OTLP) are in [docs/AGENT_FRAMEWORK.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/AGENT_FRAMEWORK.md).

## Claude Agent SDK

A [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-python) run (`claude-agent-sdk`) is recorded from
the messages it streams. Wrap what `query()` returns, or `ClaudeSDKClient.receive_response()`, and iterate as before:
every message comes through unchanged.

```python
from contextlib import aclosing

from claude_agent_sdk import ClaudeAgentOptions, query

from reincarn8 import trace_claude_agent

prompt = "Why is the build failing?"
options = ClaudeAgentOptions(allowed_tools=["Read", "Grep", "Bash"])
async with aclosing(trace_claude_agent(query(prompt=prompt, options=options), name="ci-doctor", input=prompt,
                                       reincarn8=r8)) as messages:
    async for message in messages:
        print(message)
```

- **What you get:** one `agent` span for the run, one `llm` span per model message (model, tokens, cache counts and
  their TTL split, as `wrap_anthropic` records them), and one `tool` span per tool call: built-in tools, MCP tools and
  your own SDK tools, with the tool's input and, as its output, the result the model was shown; the SDK's own
  result for the tool (often richer) is in the `claude_agent.tool_use_result` attribute. A failed tool call (`is_error`) is an error span. A subagent's
  messages nest under the `Agent` tool span that started it; by default the SDK streams only a subagent's tool calls
  and results, so its `llm` spans hold just those blocks, unless you pass `ClaudeAgentOptions(forward_subagent_text=True)` to the SDK. The agent span's output is the result message's `result`,
  and its status the result's `is_error`.
- **Cost:** each `llm` span is priced by the server, as any Claude call is, so the trace's cost is an estimate per call.
  The SDK's own figures are on the agent span as attributes: `claude_agent.total_cost_usd`, `claude_agent.num_turns`,
  `claude_agent.duration_ms`, `claude_agent.duration_api_ms`, `claude_agent.session_id`,
  `claude_agent.result_subtype`, `claude_agent.stop_reason` and the per-model `claude_agent.model_usage`. They are not
  added to the trace's cost, which would count the run twice.
- **Timing is approximate.** The agent loop runs inside the Claude Code CLI, a subprocess, so the times are when each
  message reached your code. An `llm` span starts when the previous message arrived and ends when its last block
  arrived. A `tool` span runs from the tool call to its result.
- **Close it when you stop early.** `break` leaves an async generator suspended until it is garbage collected; with
  `aclosing` it closes at once. Spans still open then end with a `ClaudeAgentStreamError`
  (`from reincarn8.claude_agent import ClaudeAgentStreamError`). An exception from the stream
  is recorded on them and raised as usual.
- **Messages are read by their shape.** Reincarn8 does not import or require `claude-agent-sdk`. Messages are recognised
  by class name (`AssistantMessage`, `UserMessage`, `ResultMessage`); others (system, stream events, task progress) pass
  through without a span.
- **No replay.** The model and tool calls happen inside the CLI, where a replay cannot serve them. Inside `r8.replay`,
  `r8.areplay` or a cassette test, `trace_claude_agent` raises `ClaudeAgentReplayError` instead of running the agent
  live. To go back to a step of a real run, use the SDK's own `resume=<session id>` with `resume_session_at=<message
  uuid>` and `fork_session=True`: it branches the session from that message and runs live from there. Playing a whole
  recorded run back, with no CLI, so your code around the agent can be tested offline, is planned.
- **The CLI's own OpenTelemetry export**, if you turn it on, goes to Reincarn8's OTLP endpoint as any OTLP trace does
  ([docs/OTLP.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/OTLP.md)): it can be viewed, and it cannot be replayed.

## Other frameworks

Each has a doc of its own, with an example:

- **Google ADK:** `LlmAgent(model=Gemini(model="gemini-2.5-flash", client=wrap_genai(genai.Client(), reincarn8=r8)),
  tools=trace_adk_tools([get_weather], reincarn8=r8))` (or `OpenAILlm` / `AnthropicLlm` given a wrapped client),
  with `rerun=["name"]` for a tool that writes `tool_context.state`. See [docs/ADK.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/ADK.md).
- **CrewAI:** `wrap_crewai_llm(LLM("openai/gpt-4.1"), reincarn8=r8)` and
  `trace_crewai_tools([GetWeather()], reincarn8=r8)`. See [docs/CREWAI.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/CREWAI.md).
- **Pydantic AI:** `Agent(model, tools=[get_weather], capabilities=[trace_pydantic_ai_tools(reincarn8=r8)])`. See
  [docs/PYDANTIC_AI.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/PYDANTIC_AI.md).
- **Agno:** `Agent(..., tool_hooks=[agno_tool_hook(reincarn8=r8)])`, and `raise_agno_error(agent.run(...))`, which
  raises `AgnoRunError` when Agno caught an error in the run. See [docs/AGNO.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/AGNO.md).

The tool helpers (`trace_langchain_tools`, `trace_crewai_tools`, `agno_tool_hook`, `trace_pydantic_ai_tools`,
`trace_llama_index_tools`, `trace_adk_tools`, `trace_agent_framework_tools`) trace a tool that returns a generator as
`r8.wrap` does (see [Spans](#spans)): its error is recorded, and a replay refuses the call.

Every framework, and what can be replayed with each: [docs/INTEGRATIONS.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/INTEGRATIONS.md).

## Command line

`python -m reincarn8` downloads a recorded trace as a cassette file, prints a cassette as a tree of spans, and
records the runs of a downloaded file on another server. It is the TypeScript CLI (`@reincarn8/cli`, the `reincarn8` command) in Python, with no dependencies: the same commands,
flags, output and exit codes.

PowerShell, with the environment from [Install](#install):

```powershell
.venv\Scripts\python.exe -m reincarn8 pull <traceId> [-o <file>]
.venv\Scripts\python.exe -m reincarn8 inspect <file>
.venv\Scripts\python.exe -m reincarn8 import <file> [--project <name>]
.venv\Scripts\python.exe -m reincarn8 doctor [--allow-insecure]
.venv\Scripts\python.exe -m reincarn8 --help
.venv\Scripts\python.exe -m reincarn8 --version
```

bash:

```bash
.venv/bin/python -m reincarn8 pull <traceId> [-o <file>]
.venv/bin/python -m reincarn8 inspect <file>
.venv/bin/python -m reincarn8 import <file> [--project <name>]
.venv/bin/python -m reincarn8 doctor [--allow-insecure]
.venv/bin/python -m reincarn8 --help
.venv/bin/python -m reincarn8 --version
```

- **Options:** `-o <file>` is short for `--output <file>`. `--help` (or `-h`, or `help`) prints the help, and so does
  `--help` or `-h` after any command: `pull`, `inspect`, `import` or `doctor` (before a `--`, after which it is an argument);
  with no command at all, the help is printed and the exit code is `2`. `--version` (or `-v`) prints the SDK's
  version, since the command line is part of the SDK (the TypeScript CLI prints its own package's).
- **`pull`** downloads `GET /v1/traces/<traceId>/cassette` with `REINCARN8_API_KEY` from `REINCARN8_BASE_URL`.
  It reads both from the shell, or else from the `.env` in the current folder (only these keys and `PORT`; a value
  set in the shell wins). Without `REINCARN8_BASE_URL`, the server is `http://127.0.0.1:<PORT>`, or port 4000 when
  `PORT` is unset or not a port. It reads single-line `KEY=value` entries, with an optional `export `, quotes and
  `#` comments, exactly as the TypeScript CLI reads them (a quoted value that spans lines keeps its opening quote,
  and its other lines are skipped). It writes the cassette to
  `.reincarn8/cassettes/<root span name>-<first 8 characters of the trace id>.cassette.json`, or to the file `-o`
  names. The root span's name is made a slug: lowercased, each run of characters other than a-z and 0-9 becomes
  `-`, and it is cut at 60 characters, so "Weather Agent" gives `weather-agent-<8 characters>.cassette.json`. The
  file is pretty JSON with LF line endings, byte for byte what the TypeScript CLI writes, ready to commit and to
  replay with `cassette_test`. It is written whole or not at all: to `.<name>.<pid>.tmp` beside the file,
  then renamed over it, so a failed or interrupted pull (Ctrl-C included) leaves the file that was there. A process
  killed with SIGKILL, which cannot be caught, can leave that `.tmp` file: the old file is intact, and the `.tmp`
  can be deleted.
- **`inspect`** prints the tree, here in `examples/python-weather-agent`:

  ```text
  $ python -m reincarn8 inspect tests/cassettes/weather.cassette.json
  Trace 8a5c4e782a1eb16ca0673277f96f10f6  weather-agent  ok  4 spans  346 ms
  `- agent  weather-agent  ok  [82e66c011cc8f37d]
     |- llm  chat gpt-4o-mini (gpt-4o-mini-2024-07-18)  ok  62 in / 18 out tokens  [ed75b1d13ecd34a2]
     |- tool  get_weather  ok  [16e28fffe0033f2d]
     `- llm  chat gpt-4o-mini (gpt-4o-mini-2024-07-18)  ok  104 in / 21 out tokens  [7b403d5ec3b71903]
  ```

  Each line ends with the span's id, whole, in brackets: paste it as `from_span_id` to replay from that span.

  The drawing stops at 32 levels: a deeper span keeps that indentation and says `[depth N] ` before its kind. A
  cassette whose spans share an id (`span id "…" appears twice (spans 3 and 7)`, positions from 1) or never reach a
  root because their parents form a cycle is not drawn: `inspect` says so and exits `1`. Both CLIs print the same
  text for the cases in `fixtures/cli-inspect-cases.json`.

- **`import`** records the runs of a file from the viewer (**Usage**, **Download the runs**) in the
  project of `REINCARN8_API_KEY`. It reads the same settings as `pull`. So runs move from one Reincarn8 server to
  another, or into another project:

  ```text
  $ python -m reincarn8 import "Main runs 2026-12-28.jsonl" --project quiz-agent
  Recorded 1,132 steps in 61 runs.
  ```

  `--project <name>` takes only the runs that were in that project; without it, every run in the file goes in. A run
  keeps its id and times. A step the project has already is not recorded twice, so an import that stopped midway can
  be run again. A run gets its scores too, but for those it has. When the server is busy, out of reach or fails,
  `import` tries up to 5 more times, for about half a minute, before it stops.

- **`doctor`** checks your setup, one line per check (`ok`, `warn` or `FAIL`), in this order:
  - the server URL `pull` would use, and where it came from;
  - whether `GET /health` answers within 3 seconds, with the quickstart's start commands when it doesn't;
  - whether `REINCARN8_API_KEY` is set in the environment, only in `./.env` (a warning: the SDK reads only the
    environment), or not at all;
  - whether the server accepts the key (`GET /v1/pricing`);
  - the transport: over plain `http://` to a host other than this machine (`127.0.0.1`, `::1`, `localhost`) the key
    would travel unencrypted, so `doctor` warns and doesn't send it unless given `--allow-insecure`;
  - `REINCARN8_RECORD`: unset or `none` is fine, `missing` or `all` is a warning (tests will record), anything else
    fails;
  - the SDK's and Python's versions.

  It never prints any part of the key. It exits `0` when no check fails (warnings allowed), `1` when one does. Its
  text is in `fixtures/contract/doctor.json`, which the TypeScript CLI's `doctor` prints too. With the server not started:

  ```text
  $ python -m reincarn8 doctor
  ok    server URL: http://127.0.0.1:4000 (from the default)
  FAIL  reachable: http://127.0.0.1:4000/health: connection refused
        Start it from the root of a clone of the repository, as the README's quickstart does:
          docker compose up -d --wait
          npm start
        (the quickstart's steps 1 to 4: the first time, create .env and run npm install, npm run build and
        npm run db:migrate before npm start)
  ok    API key: REINCARN8_API_KEY is set in the environment
  warn  key accepted: skipped: the server didn't answer
  ok    transport: http to this machine (loopback)
  ok    record mode: REINCARN8_RECORD is not set: cassette tests replay
  ok    versions: reincarn8 0.3.0, Python 3.12.10
  1 check failed.
  ```

  A refused connection, a timeout and an unknown host read the same on every system; the versions are yours. A
  `user:password@` in `REINCARN8_BASE_URL` fails the first check, since neither the CLI nor the SDKs can use one,
  and an empty `REINCARN8_API_KEY` in the environment fails the key check, as it hides any key in `./.env`.

- **Exit codes:** `0` done; `1` the command failed, and the message says why (401: wrong key, 404: no such trace in
  the key's project, 409: the trace is incomplete or cannot be replayed, an unreachable server, a file that is not a
  cassette, or one that `import` can't read or the server refuses); `2` wrong arguments (no command, an unknown command or option, an option without its value, not
  exactly one trace id or file, or a trace id that is not 32 hex characters), or `REINCARN8_API_KEY` is not set.

## Example

[`examples/python-weather-agent`](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/examples/python-weather-agent/README.md) mirrors `examples/basic-agent`.
`main.py` records a run in which the weather API times out once and is retried. `replay.py <trace_id>` then
replays it from the failed call with the API fixed, and prints the link to the diff. Its cassette test replays
offline with the pytest plugin. The model is a scripted fake, so it needs no network and no OpenAI key.

## Development

Any Python from 3.10 on works: CI runs the tests and ruff on 3.10 to 3.14, and the end-to-end job on 3.12.

PowerShell:

```powershell
py -m venv python/.venv
python/.venv/Scripts/python.exe -m pip install -e "python[dev]"
python/.venv/Scripts/python.exe -m pytest python/tests
cd python; .venv/Scripts/python.exe -m ruff check . ../examples/python-weather-agent ../examples/python-openai-agents; cd ..
```

Linux and macOS:

```sh
python3 -m venv python/.venv && python/.venv/bin/python -m pip install -e "python[dev]"
python/.venv/bin/python -m pytest python/tests
(cd python && .venv/bin/python -m ruff check . ../examples/python-weather-agent ../examples/python-openai-agents)
```

- **The contract with TypeScript:**
  - `fixtures/contract/canonical.json` is generated by `npm run contract:fixture -w @reincarn8/sdk`, and the
    Python suite must reproduce every vector;
  - `fixtures/contract/python-spans.json` is checked by the server's span validation. Regenerate it with
    `REINCARN8_UPDATE_FIXTURES=1`.
- **The end-to-end test** (`tests/test_e2e.py`) runs when `TEST_DATABASE_URL` points at a database of its own. It
  migrates that database, starts the TypeScript server from this repository on port 4200
  (`REINCARN8_E2E_PORT`), records a run, then replays it from the server's cassette with no model requests. Run
  `npm ci` first.
