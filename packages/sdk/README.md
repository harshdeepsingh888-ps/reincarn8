# @reincarn8/sdk

The TypeScript SDK for [Reincarn8](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/README.md). It records your agent's
steps, LLM calls and tool calls as spans, and sends them to a Reincarn8
server in the background.

- **Zero runtime dependencies.** The OpenAI, Anthropic and Gemini wrappers
  work by shape, so you do not need any of their SDKs unless you use it.
- **It never gets in your way.** The SDK never throws into your code, and
  never changes what your functions return or throw. If the server is down,
  your agent still runs.
- Node.js 20 or later (the server needs Node.js 20.19+ or 22.12+). ESM and CommonJS builds, with type
  declarations.

## Install

```bash
npm install @reincarn8/sdk
```

Inside the Reincarn8 repository it is a workspace package, and `npm
install` at the root links it. To use it from another project, build it in
the clone and install the folder:

```bash
# in the clone
npm install
npm run build -w @reincarn8/sdk

# in your project
npm install /path/to/reincarn8/packages/sdk
```

`SDK_VERSION` is the SDK's version, as in its `package.json` (the Python SDK exports the same name).

## Try it offline

A cassette test, in two minutes, with no server, no API key and no network: record a run of a small agent, replay it
as a `node:test` test, then change one line and watch the test fail. It needs Node.js 20 or later and nothing else.
The files are plain JavaScript (`.mjs`), so they run without a build step; in TypeScript the code is the same.

Install the SDK from npm in a new folder. The commands are the same in PowerShell and bash:

```bash
mkdir umbrella
cd umbrella
npm install @reincarn8/sdk
```

### The agent

Save this as `agent.mjs`. Its model is a plain function wrapped as an `llm` span, standing in for a real model
call: a cassette serves an OpenAI, Anthropic or Gemini call the same way.

```js
import { createReincarn8 } from "@reincarn8/sdk";

export const r8 = createReincarn8({ enabled: false }); // no server and no key: nothing is sent anywhere

const getWeather = r8.wrap(async (city) => ({ city, sky: "light rain", temperatureC: 14 }), {
  name: "get_weather",
  kind: "tool",
});

// Stands in for a real model call. A replay serves what it returned, so the test never calls it.
const model = r8.wrap(
  async (prompt) => (prompt.includes("rain") ? "Yes, take an umbrella." : "No umbrella needed."),
  { name: "model", kind: "llm" },
);

export function umbrellaAgent(city) {
  return r8.trace("umbrella-agent", async () => {
    const weather = await getWeather(city);
    const prompt = `It is ${weather.temperatureC} degrees with ${weather.sky} in ${city}. Do I need an umbrella?`;
    return model(prompt);
  });
}
```

### The test

Save this as `agent.test.mjs`, beside it:

```js
import assert from "node:assert/strict";
import test from "node:test";
import { cassetteTest } from "@reincarn8/sdk/testing";
import { r8, umbrellaAgent } from "./agent.mjs";

test("the umbrella agent", async () => {
  const { value } = await cassetteTest({
    reincarn8: r8,
    cassette: "cassettes/umbrella-agent.cassette.json",
    run: () => umbrellaAgent("Oslo"),
  });
  assert.equal(value, "Yes, take an umbrella.");
});
```

### Record it, replay it, break it

1. Record the cassette. PowerShell:

   ```powershell
   $env:REINCARN8_RECORD = "missing"; node --test; Remove-Item Env:REINCARN8_RECORD
   ```

   bash:

   ```bash
   REINCARN8_RECORD=missing node --test
   ```

   A PowerShell variable stays set for the rest of the session, and later runs would then record a missing cassette
   instead of failing, so the line removes it again. A run that records says so once, on stderr:
   `reincarn8: recording cassettes (missing, from REINCARN8_RECORD)`; a run that replays prints nothing. The run is
   recorded to `cassettes/umbrella-agent.cassette.json`. Commit it with the test.
2. Run `node --test`. The test passes: it replays the cassette, and serves the tool and the model from it.
3. In `agent.mjs`, change `Do I need an umbrella?` to `Should I take an umbrella?`, and run `node --test` again. The
   model now gets another prompt than the one recorded, and the test fails with:

   ```text
   cassetteTest "umbrella-agent": the replay differs from cassettes/umbrella-agent.cassette.json (input_mismatch at the llm "model" call, step 2 of 2)
     input_mismatch: The llm "model" call (step 2 of 2, recorded span 8ab65342070c5e7e) has another input than the recording: at [0], recorded "It is 14 degrees with light rain in Oslo. Do I need an umbrella?" vs now "It is 14 degrees with light rain in Oslo. Should I take an umbrella?"
   If the change is intended, record the cassette again with REINCARN8_RECORD=all.
   ```

   The span id is your run's. If the change is intended, record again with `REINCARN8_RECORD=all` in place of
   `missing` in step 1.

The same works with a real model: wrap your client with `wrapOpenAI`, `wrapAnthropic` or `wrapGenAI`, record once with your key,
and the test replays without it. [Traces as tests](#traces-as-tests) and
[docs/TESTING.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/TESTING.md) have the rest. To
send traces to the viewer as well, carry on with the quickstart.

## Quickstart

Start the server and create an API key, then set it in the shell that runs your code.
The server runs from its published Docker image, with no clone
([the published image](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/SELF_HOSTING.md#without-a-clone-the-published-image)), or from a clone of the
repository ([the 60-second path](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/README.md#or-the-60-second-path-with-docker) or
[the quickstart](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/README.md#quickstart-the-first-10-minutes)).
On its first start the server prints an API key once, and a link to create your account in the viewer, where you can
make more keys.

The SDK reads its settings from the environment only, never from a `.env` file: the key you saved in the root
`.env` in that quickstart is read only by the example scripts and the CLI. To use a `.env` anyway, load it when you start your code: `node --env-file=.env app.js` (Node 20.6 or later) or
`npx tsx --env-file=.env app.ts`. When the SDK finds no key but `./.env` has one, its warning says so.

bash:

```bash
export REINCARN8_API_KEY="at_..."
export REINCARN8_BASE_URL="http://127.0.0.1:4000"   # the default
```

PowerShell:

```powershell
$env:REINCARN8_API_KEY = "at_..."
$env:REINCARN8_BASE_URL = "http://127.0.0.1:4000"   # the default
```

In your project, with the SDK installed as above, install the OpenAI SDK and `tsx`, and set your OpenAI key:

```bash
npm install openai
npm install --save-dev tsx
export OPENAI_API_KEY="sk-..."        # PowerShell: $env:OPENAI_API_KEY = "sk-..."
```

Save this as `quickstart.ts` and run it with `npx tsx quickstart.ts`:

```ts
import OpenAI from "openai";
import { createReincarn8, wrapOpenAI } from "@reincarn8/sdk";

const r8 = createReincarn8(); // reads REINCARN8_API_KEY and REINCARN8_BASE_URL
const openai = wrapOpenAI(new OpenAI());
const question = "How do I reset my password?";

const searchDocs = r8.wrap(
  async (query: string) => [`Result for ${query}`],
  { name: "search_docs", kind: "retrieval" },
);

async function main() {
  const answer = await r8.trace("support-agent", { input: { question } }, async () => {
    const docs = await searchDocs(question);
    const completion = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: `Answer from these documents:\n${docs.join("\n")}` },
        { role: "user", content: question },
      ],
    });
    return completion.choices[0]?.message.content;
  });
  console.log(answer);

  // In a script: send what is still queued before the process exits.
  await r8.shutdown();
}

main();
```

`npx tsx` runs it in a CommonJS or an ES module project. The other snippets below are fragments: run any
`await` in them inside an async function like `main`, or in a `.mts` file.

This records one trace: a `support-agent` span with two children,
`search_docs` and `chat gpt-4o-mini`.

For a complete agent that runs without an OpenAI key, see
[examples/basic-agent](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/examples/basic-agent/src/agent.ts) (`npm run
example` from the root).

**Next:** open the trace in the viewer, pick a span and press **Replay from here**. The viewer gives you the
[`r8.replay`](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/packages/sdk/README.md#r8replayoptions-fn) call to paste, with the IDs filled in, and
[**Make this a test**](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/TESTING.md#turn-a-failed-run-into-a-test) turns a run into a cassette test.

## API

### `createReincarn8(options?)`

Returns a `Reincarn8`; `options` is a `Reincarn8Options`. It never throws. A bad option is reported and
replaced by its default. Without an API key the SDK is disabled: every call
below still runs your code, records nothing, and you get one `disabled`
message. Options are listed under [Configuration](#configuration).

### `r8.trace(name, [options], fn)`

Runs `fn` as the root span of a **new trace**, even when called inside
another span. The kind defaults to `"agent"`. `fn` receives the span's
handle.

Returns a Promise of `fn`'s result. If `fn` throws or rejects, the span is
marked `error` and the promise rejects with the same error, unchanged.

### `r8.span(name, [options], fn)`

Like `trace()`, but the span is a child of the active span. Outside any
span it starts a new trace. The kind defaults to `"function"`.

The active span follows your async calls through `AsyncLocalStorage`, so
nested `span()`, `wrap()` and LLM calls attach to the right parent without
any handle being passed around.

### `r8.wrap(fn, options?)`

Returns a function with the same signature as `fn` that records every call
as a span:

- **Input:** the arguments, as an array.
- **Output:** the return value, or what the returned promise resolves to.
  A generator or a stream gives its values only as you read it, after the
  call, so they are not recorded: the span has no output, and
  `r8.replay` refuses a replay that needs it. Return an array to have
  them recorded.

The wrapped function returns exactly what `fn` returns. A synchronous `fn`
stays synchronous, and an async one returns the same promise object. The
options are a `WrapOptions`:

| Option | Default |
| --- | --- |
| `name` | `fn.name` |
| `kind` | `"function"` |
| `attributes` | none |
| `replay` | `"cache"` or `"rerun"`: what [`r8.replay`](#r8replayoptions-fn) does with it before the replay point. Default: serve `llm`, `tool` and `retrieval`, rerun the rest |

Wrap anything with side effects (sending email, paying, writing) with
`kind: "tool"`: a replay serves tools from the recording before the replay
point, and blocks a tool call with a new input after it unless allowed.

### Span options

`trace()` and `span()` accept an options object, a `SpanOptions`, as their second argument.

| Option | Meaning |
| --- | --- |
| `kind` | A `SpanKind`: `"agent"`, `"llm"`, `"tool"`, `"retrieval"` or `"function"` |
| `input` | What the step received. Any value |
| `attributes` | Extra key/value data, ideally with [OpenTelemetry GenAI](https://opentelemetry.io/docs/specs/semconv/gen-ai/) names |
| `replay` | As for `wrap()` |

### The span handle

`fn` in `trace()` and `span()` receives a `SpanHandle`. None of its methods
throw. Calls after the span ends are ignored, and reported once as
`span_already_ended`.

| Member | Purpose |
| --- | --- |
| `traceId`, `spanId` | The span's ids, as hex strings. All zeros when the SDK is disabled |
| `setAttributes(attributes)` | Merges more attributes into the span |
| `setModel(model, provider?)` | Records the model, and optionally the provider |
| `setUsage({ inputTokens?, outputTokens?, costUsd? })` | Records usage, a `Usage`. Fields you leave out keep their earlier values |
| `setOutput(value)` | Records `value` as the output, in place of the return value |

### `wrapOpenAI(client, options?)` and `wrapAnthropic(client, options?)`

These trace four methods. Each call becomes an `llm` span, a child of the
active span.

| Wrapper | Method |
| --- | --- |
| `wrapOpenAI` | `client.chat.completions.create` (OpenAI and compatible clients) |
| `wrapOpenAI` | `client.responses.create` (OpenAI's Responses API), if the client has it |
| `wrapAnthropic` | `client.messages.create` |
| `wrapAnthropic` | `client.beta.messages.create`, if the client has it |

A copy made with `client.withOptions(...)` is wrapped too, with the same
options, so a request sent through one is recorded and served. The options
are an `LlmWrapperOptions`. `OpenAIClientLike` and `AnthropicClientLike` are
structural stand-ins for the providers' client types, so the SDK depends on
neither package; you do not import them.

| Field | Value |
| --- | --- |
| name | `chat <model>`, with the model from the request |
| provider | `openai` or `anthropic` |
| model | From the response (`gpt-4o-mini-2024-07-18`), else from the request |
| input | The request parameters, minus any `AbortSignal`. The second argument (headers, timeouts) is never recorded |
| output | Chat Completions: the assistant message, `choices[].message` (an array when `n > 1`). Responses: the response's `output` items. Anthropic: `{ role, content }` |
| tokens | From `usage`: `prompt_tokens` and `completion_tokens`, or `input_tokens` and `output_tokens` for Responses and Anthropic. `inputTokens` is every prompt token, cached ones included: for Anthropic, it adds the cache reads and cache writes to `input_tokens` |
| attributes | `gen_ai.response.id` and `gen_ai.response.finish_reasons`. For Responses, the finish reason is `incomplete_details.reason` if there is one, else `status`. The cache counts and serving details below, when the response reports them |

The cached part of `inputTokens` is kept in two attributes, set only when the
response reports the count (0 included):

| Attribute | OpenAI | Anthropic |
| --- | --- | --- |
| `gen_ai.usage.cache_read.input_tokens` | `usage.prompt_tokens_details.cached_tokens` (Chat Completions, including a stream's final usage chunk) or `usage.input_tokens_details.cached_tokens` (Responses) | `usage.cache_read_input_tokens` |
| `gen_ai.usage.cache_creation.input_tokens` | `usage.prompt_tokens_details.cache_write_tokens` (Chat Completions, including a stream's final usage chunk) or `usage.input_tokens_details.cache_write_tokens` (Responses) | `usage.cache_creation_input_tokens` |

So that a cost can use the rate the call was actually billed at, the span
also keeps what the response says about how it was served, each only when
reported (0 included):

| Attribute | OpenAI | Anthropic |
| --- | --- | --- |
| `anthropic.usage.cache_creation.ephemeral_5m_input_tokens` | Not reported by OpenAI | `usage.cache_creation.ephemeral_5m_input_tokens` |
| `anthropic.usage.cache_creation.ephemeral_1h_input_tokens` | Not reported by OpenAI | `usage.cache_creation.ephemeral_1h_input_tokens` |
| `openai.usage.cache_creation.ttl_30m_input_tokens` | `usage.input_tokens_details.cache_write_tokens_details.ttl_30m_tokens` (Responses) | Not reported by Anthropic |
| `openai.usage.cache_creation.ttl_12h_input_tokens` | `usage.input_tokens_details.cache_write_tokens_details.ttl_12h_tokens` (Responses) | Not reported by Anthropic |
| `reincarn8.llm.service_tier` | `service_tier` of the response (for a stream, the last chunk that has it), verbatim: `"priority"` and `"fast"` are both OpenAI's Fast tier; `"auto"` is never recorded | `usage.service_tier` |
| `reincarn8.llm.speed` | Not reported by OpenAI | `usage.speed` |

For an Anthropic stream these are read from `message_start` and updated by
`message_delta`; a field a later event leaves out or sends as `null` keeps
its earlier value, as does each key inside `cache_creation`.

A call served in a replay hands back these counts and details where the
response had them, but its own span records no tokens and none of these
attributes: nothing was spent.

A Responses API response with `status: "failed"` reaches you as the API
returned it, and its span is marked `error` with the response's `error.code`
and `error.message`.

The SDK helpers built on these methods are traced through them, one span per
request:

- OpenAI: `chat.completions.parse()`, `chat.completions.stream()`,
  `responses.parse()` and `responses.stream()`. A `parse()` helper's span
  holds the response it returns, `parsed` fields included;
- Anthropic: `messages.stream()`, `beta.messages.stream()`, and
  `beta.messages.toolRunner()` without `stream: true` (one span per turn).

`beta.messages.toolRunner({ ..., stream: true })` is not traced: each turn
starts an `llm` span that is never sent. The runner calls
`beta.messages.create`, takes the raw response from the promise it returns,
and parses it itself, so that promise is never parsed. `thread: false`
takes the same path. To trace a streaming tool loop, run the runner without
`stream: true`, or call `beta.messages.stream()` in your own loop.

The SDK does not compute a cost: `costUsd` stays empty unless you set it.
The server estimates one from the model's list price, using the tokens and
the attributes above: see [docs/COSTS.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/COSTS.md).

The client is patched in place and returned. Wrapping the same client twice
has no further effect. The calls return exactly what they return
unwrapped: the `APIPromise` keeps `.withResponse()` and `.asResponse()`,
and a stream is still the provider's own `Stream` object, with its
`controller` and methods.

**When a span ends.** The SDK never reads the response body itself: it
records the response when the client parses it, which happens when you
read the result, with `await` or `.withResponse()`. HTTP and network errors
end the span as soon as they happen. Two consequences:

- if you take the raw response with `.asResponse()`, the body is yours to
  read, and the span ends then, without output or tokens;
- a call whose result you never read is not parsed, so its span is never
  sent.

The spans go to `options.reincarn8` if you pass one. Otherwise they go to
the most recently created `Reincarn8`, looked up at each call. That is why
`wrapOpenAI` can run before `createReincarn8`.

**Streaming.** With `stream: true`, chunks reach you unchanged while the
SDK rebuilds the message: text, tool calls and tool arguments. Every way of
reading the stream is traced, once: `for await`, `toReadableStream()`, and
both branches of `tee()`, whose chunks are counted once, not per branch. The
span ends when one of these happens:

- the stream is read to the end;
- the stream fails, and the span is marked `error`;
- you stop early (`break` out of `for await`). The span is then marked
  `reincarn8.stream.incomplete = true`.

OpenAI's Chat Completions API sends token usage in a stream only if you
ask for it with `stream_options: { include_usage: true }`. The SDK never
adds that for you, because it changes the chunks you receive. Responses and
Anthropic streams always carry usage.

A Responses API stream is recorded from its final event,
`response.completed`, `response.incomplete` or `response.failed`, which
holds the whole response: output, model and usage. If you stop reading
before that event, the span's output is the `response.output_text.delta`
text received so far, without tokens, and the span is marked
`reincarn8.stream.incomplete = true`.

Other methods, such as `embeddings.create`, are not traced.

### `wrapGenAI(client, options?)`

For Google's Gemini models, on the Gemini API or Vertex AI, through a
`GoogleGenAI` client of `@google/genai` (tested with the client of version
3.12.0 and made-up replies, not against the live API). It traces two
methods, and so a chat (`client.chats`), whose `sendMessage` and
`sendMessageStream` call them:

| Method | Span |
| --- | --- |
| `client.models.generateContent` | One `llm` span per call |
| `client.models.generateContentStream` | One `llm` span per call, traced as you read the stream |

```ts
import { GoogleGenAI } from "@google/genai";
import { createReincarn8, wrapGenAI } from "@reincarn8/sdk";

const r8 = createReincarn8();
const ai = wrapGenAI(new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }), { reincarn8: r8 });
```

The client is patched in place and returned, and you get what it returns
unwrapped. `GenAIClientLike` is a structural stand-in for its type: the SDK
does not depend on `@google/genai`.

| Field | Value |
| --- | --- |
| name | `generate_content <model>`, with the model from the request |
| provider | `gcp.gemini`, or `gcp.vertex_ai` for a client made with `vertexai: true` |
| model | The response's `modelVersion`, else from the request, without `models/` |
| input | The request, minus `config.abortSignal` and `config.httpOptions`. A tool the client can run itself is recorded as `{ callableTool: true }` |
| output | The candidate's content, `{ role, parts }`, or the list of them when there are several. For a stream, the merged content: text joined to the text before it, thoughts to thoughts |
| tokens | From `usageMetadata`. `inputTokens` is `promptTokenCount`, which includes the cached ones, plus `toolUsePromptTokenCount`. `outputTokens` is `candidatesTokenCount` plus `thoughtsTokenCount` |

| Attribute | Value |
| --- | --- |
| `gen_ai.response.id`, `gen_ai.response.finish_reasons` | `responseId`, and each candidate's `finishReason` |
| `gen_ai.usage.cache_read.input_tokens` | `cachedContentTokenCount` |
| `reincarn8.llm.service_tier` | `serviceTier`, or for Vertex AI the tier its `trafficType` names (`priority`, `flex`, `offpeak`, `provisioned_throughput`). Left out for `unspecified` and `ON_DEMAND`, the standard tier |
| `reincarn8.genai.response` | The rest of the response, so that a replay can return all of it: everything but the candidates' content and the HTTP headers |
| `reincarn8.genai.chunks` | For a stream, its chunks, whole and in order. A replay serves exactly these |
| `reincarn8.genai.afc`, `reincarn8.genai.usage_scope` | See automatic function calling, below |

`reincarn8.genai.response` and `reincarn8.genai.chunks` share one
[`maxPayloadBytes`](#configuration) between them, apart from the output's, so a
Gemini span can store up to twice that for what came back. A replay refuses
to serve a call when one of them was cut. With `captureContent: false` the chunks are not recorded,
and of the response only `usageMetadata`, `modelVersion`, `responseId`,
`createTime` and each candidate's `index`, `finishReason` and
`safetyRatings` are: grounding, citations and URL context quote the prompt
and its sources.

**Automatic function calling.** Given a `CallableTool`, such as
`mcpToTool()` returns, the client runs the tools itself and asks the model
again, up to `maximumRemoteCalls` times, inside your one call. That call is
one span, with `reincarn8.genai.afc: true`:

- **Its usage covers the last round trip only.** The client returns no
  other, and the span says so: `reincarn8.genai.usage_scope:
  "last_round_trip"`. When the client did run a tool, the tokens and the
  estimated cost are lower than what you were billed.
- **The tools are not traced by themselves.** Wrap the function that does a
  tool's work with [`r8.wrap`](#r8wrapfn-options) and `kind: "tool"`: its
  spans are then children of the call. A served call runs no tool. A call
  that runs live in a replay does run them, and only a wrapped one is held
  back by `liveTools`.

To have a span with its own usage for every request, set
`automaticFunctionCalling: { disable: true }` and run the loop yourself.

**Automatic continuation.** When the client asks the API to go on with a
long answer, the call is one span with the merged response. Its usage is the
client's own sum over all the requests.

**A blocked prompt.** The API answers with `promptFeedback.blockReason` and
no candidates. You get that response, live and in a replay, and the span is
marked `error`, with type `PromptBlocked`.

**In a replay** the response is a `GenerateContentResponse`, and a failed
call rejects with an `ApiError`, once the process has seen a live one of each
class. A process that only replays has not: there, a stand-in with the same
getters (`text`, `data`, `functionCalls`, `executableCode`,
`codeExecutionResult`) is returned, and an `Error` with the same `name`,
`status` and `message` is thrown. If your code uses `instanceof`, pass the
classes, in the options (a `GenAIWrapperOptions`):

```ts
import { ApiError, GenerateContentResponse, GoogleGenAI } from "@google/genai";

wrapGenAI(new GoogleGenAI({}), { reincarn8: r8, responseClass: GenerateContentResponse, errorClass: ApiError });
```

A served call's span records no tokens, since nothing was spent, and keeps
the output, `reincarn8.genai.response` and `reincarn8.genai.chunks`, so a
replay can be replayed too.

The client's other methods (embeddings, images, video, Live, the
Interactions API) are not traced.

### `r8.flush(timeoutMs?)`

Sends every span queued so far. The promise resolves to `true` once they are
all sent or given up on, or to `false` if `timeoutMs` passed first, while
sending goes on in the background. It never rejects.

Without `timeoutMs` it waits until they are sent or given up on. That is
bounded: against a server that cannot be reached, it waits for one batch's
retries plus one request (about 33 + 10 s), and the rest is dropped (see
[How spans are sent](#how-spans-are-sent)).

### `r8.shutdown(timeoutMs?)`

Flushes, then stops recording. Spans started afterwards are not recorded,
but your functions still run. It resolves as `r8.flush()` does, and stops
recording even when `timeoutMs` passes first.

### `r8.stats()`

Returns a `Reincarn8Stats`, with counters:

- `queuedSpans`: spans waiting to be sent;
- `exportedSpans`: spans the server accepted;
- `droppedSpans`: spans given up on.

### `r8.score(traceId, score)`

Says whether a recorded run was good, as a check of your own found: a run that
ended without an error can still be wrong. Call it once the run has ended, with
the `traceId` of its span handle and a `Score`: a `name`, `good`, and if you
like a `value` (a number) and a `note`.

```ts
await r8.score(runId, { name: "right-amount", good: false, note: "Refunded 20 of 40" });
```

It sends the run's spans first. The promise resolves to `true` once the server
has the score. It never rejects: otherwise it resolves to `false`, and `logger`
gets why. A score of the same name takes the earlier one's place. See
[SCORES.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/SCORES.md).

### `r8.replay(options, fn)`

Runs `fn` again as a replay of a recorded trace, from one of its spans:
`llm`, `tool` and `retrieval` calls before that span return their recorded
results without running (no network, no tokens), and that span and
everything after it run live. The replay is recorded as a new trace linked
to the source, which the viewer can compare with it.

```ts
const result = await r8.replay(
  { sourceTraceId: "<trace id>", fromSpanId: "<span id>", liveTools: ["search"] },
  () => runMyAgent(question),
);
await r8.flush();
console.log(result.traceId, result.outcome, result.divergences);
```

It rejects only with `ReplaySetupError`, before `fn` runs; its `code` is a
`ReplaySetupErrorCode`: `no_server`, `cassette_not_found`, `unauthorized`,
`invalid_cassette`, `invalid_options`, `span_not_found`, `not_replayable` or
`nested_replay`. In a replay, and only there, a call can throw
`ReplayDivergenceError` (it differs from the recording before the replay
point) or `ReplayBlockedError` (a tool not in `liveTools` would run with a
new input after it). A call that failed in the recording throws again;
`isReplayedError(error)` tells such an error (a plain replayed `Error`, or a
provider SDK's error class rebuilt for a served `llm` call) apart from your
code's own and from the replay's. Options, results, what
can be replayed and the limitations are in
[docs/REPLAY.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/REPLAY.md).

Without `fromSpanId`, the whole run is replayed: every recorded `llm`,
`tool` and `retrieval` call is served, and your own code runs again.

`options` is a `ReplayOptions`, and the result a `ReplayResult`:

- **`steps`:** a `ReplayStep` per span of the replay, in the order they
  started: `spanId`, `parentSpanId`, `sourceSpanId`, `name`, `kind`, `mode`
  (a `ReplayMode`: `"cached"`, `"live"` or `"blocked"`), `status` (a
  `SpanStatus`, `"ok"` or `"error"`, or `null`) and `durationMs`.
- **`divergences`:** `ReplayDivergence`s: `kind` (a `ReplayDivergenceKind`:
  `input_mismatch`, `unexpected_call`, `name_mismatch`, `unexpected_trace`,
  `missing_call`, `replay_point_not_reached` or `other_client`: first, when
  a diverged replay's calls went through another Reincarn8 client, so
  replay with the agent's own `r8`), `region` (a
  `ReplayDivergenceRegion`: `"before"`, `"point"` or `"after"`), `name`,
  `spanKind`, `spanId?`, `sourceSpanId?` and `message`. An
  `input_mismatch` whose inputs can both be shown also has `path?` (the JSON
  path where they first differ, `""` for the whole value; an `r8.wrap`
  call's input is its list of arguments, so the path starts at the
  argument's index), `recorded?` and `replayed?` (each side's value there,
  as canonical JSON cut to 120 code points, `"(absent)"` for a key or
  element only the other side has).

### `r8.record(fn)`

Runs `fn` live. It resolves to a `RecordResult`, `{ cassette, traceId, outcome }`, once every
span of the first trace `fn` started has ended. The cassette is a `Cassette`, its spans `CassetteSpan`s. The cassette is the one the
server would return for that trace (`GET /v1/traces/:traceId/cassette`),
built in memory, so no API key or server is needed.

### `r8.findBreak(options)`

Finds where a failed run broke: it replays the run with `run`, your fixed
agent, from one candidate step after another, and stops at the first replay
that succeeds (and passes `expect`):

```ts
const result = await r8.findBreak({
  sourceTraceId: "<trace id>",
  run: () => runMyAgent(question),
  liveTools: ["search"],
});
if (result.found) {
  console.log(`It broke at ${result.found.name}; the fixed run is trace ${result.found.replayTraceId}`);
}
console.log(result.stoppedBy, result.attempts.map((attempt) => [attempt.name, attempt.status]));
```

- **Options**, a `FindBreakOptions`: `sourceTraceId` or `cassette`, `run`,
  `candidates`, `expect`, `liveTools`, `strategy` (`"linear"`, the default,
  or `"bisect"`) and `maxAttempts` (default 8). `expect` takes
  `FindBreakCheck`s and they see a `FindBreakRun`: the same types as
  `@reincarn8/sdk/testing`'s `OutcomeMatcher` and `RunOutcome`.
- **The result**, a `FindBreakResult`: `sourceTraceId`, `strategy`, `found`
  (the step with its replay's `replayTraceId`, or `null`), `candidates`,
  `skipped` (each with a `reason`), `attempts` and `stoppedBy` (`"found"`,
  `"exhausted"` or `"max_attempts"`).
- **A step**, a `FindBreakStep`: `spanId`, `name`, `kind` and `fullReplay`.
- **An attempt**, a `FindBreakAttempt`: the step, then `status`, a
  `FindBreakStatus` (`succeeded`, `failed`, `expect_failed`, `blocked`,
  `diverged` or `not_reached`), `replayTraceId`, `error`, `expectFailures`,
  `blockedTools`, `divergences`, `calls`, `usage` and `durationMs`.
- After each attempt it waits up to 30 s for that attempt's replay trace to
  be sent, so the traces `replayTraceId` links to are complete: a replay ends
  its spans faster than they are sent, and a long search would otherwise
  overflow the queue.
- It rejects only with `ReplaySetupError`, before any replay.

The default candidates are the steps before the run's failure point, which
`failurePoint(spans)` finds; it is exported for your own use, and takes
spans with the fields of a `FailurePointSpan`. How both work:
[docs/REPLAY.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/REPLAY.md#find-where-it-broke).

## Vercel AI SDK

```ts
import { reincarn8Middleware, traceTools } from "@reincarn8/sdk";
import { generateText, wrapLanguageModel } from "ai";

const result = await generateText({
  model: wrapLanguageModel({ model, middleware: reincarn8Middleware() }),
  tools: traceTools({ search, saveNote }),
  prompt,
});
```

The middleware records each model call, streamed or not, as an `llm`
span. `traceTools` records each tool's `execute` as a `tool` span. Both
replay, and work with `ai` 6 and 7. `reincarn8Middleware(options?)` returns a `Reincarn8Middleware`, and
both take an `AiSdkOptions`. `AiSdkModelLike`, `AiSdkCallOptionsLike`,
`AiSdkWrapOptions`, `AiSdkGenerateResultLike`, `AiSdkStreamResultLike` and
`AiSdkToolLike` are structural stand-ins for the AI SDK's own types, so the
SDK does not depend on its package; you do not import them. See [docs/AI_SDK.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/AI_SDK.md).

## OpenAI Agents SDK

An [OpenAI Agents SDK](https://openai.github.io/openai-agents-js/) (`@openai/agents`) agent is traced
through its OpenAI client and its tools. Give the Agents SDK a client wrapped with `wrapOpenAI`, and
wrap each tool's `execute` with `traceToolExecute`:

```ts
import { Agent, run, setDefaultOpenAIClient, setTracingDisabled, tool } from "@openai/agents";
import { createReincarn8, traceToolExecute, wrapOpenAI } from "@reincarn8/sdk";
import OpenAI from "openai";
import { z } from "zod";

const r8 = createReincarn8();
setDefaultOpenAIClient(wrapOpenAI(new OpenAI())); // or new OpenAIResponsesModel(wrapOpenAI(client), model)
setTracingDisabled(true);

const getWeather = tool({
  name: "get_weather",
  description: "The current weather in a city.",
  parameters: z.object({ city: z.string() }),
  execute: traceToolExecute("get_weather", async ({ city }: { city: string }) => `${city}: 14°C, light rain`),
});

const agent = new Agent({ name: "weather", instructions: "Answer briefly.", tools: [getWeather], model: "gpt-4.1" });

const answer = await r8.trace("ask", async () => (await run(agent, "Umbrella in Oslo?")).finalOutput);
```

- **What you get:** one `llm` span per model call (the Responses API or Chat Completions, streamed or
  not, with tool calls, tokens and cache counts), and a `tool` span per tool call, under the span you
  run the agent in. `r8.replay`, `r8.record` and `cassetteTest` work on the run as on any other:
  replayed from a tool call, the model calls and tools before it are served. After the replay point,
  a tool call whose input matches a recorded one is served too; one with a new input runs only if
  the tool is in `liveTools`, and is otherwise refused with a `ReplayBlockedError`.
- **A refused or failing tool does not stop the run.** The Agents SDK catches what `execute` throws
  and, with the default `errorFunction`, hands the model an error message as the tool's result, as
  the AI SDK does. A refusal shows in the replay's `calls.blocked` and its `steps`, not as a
  rejection of `run()`.
- **`traceToolExecute(name, execute, options?)`** records `execute`'s first argument, the tool's parsed
  input, as the span's input, and returns a function of the same type as `execute`. Annotate
  `execute`'s parameter, as above, so its type does not depend on inference through `tool()`. The Agents SDK also passes the run context and the call's details;
  they reach `execute` unchanged but are not recorded, so a replay matches the call by its input. Do
  not use `r8.wrap` here: it records every argument, the run context included, so no replay would
  match. The name is required, and nothing in `traceToolExecute` is specific to the Agents SDK: it
  fits any framework that calls `execute(input, ...context)`. Its options are a `TraceToolExecuteOptions`.
- **The Agents SDK's own tracing** is separate, and on by default: it sends its traces to OpenAI's
  platform with your OpenAI key. Reincarn8 neither needs nor changes it; turn it off with
  `setTracingDisabled(true)` if you do not want it. Its agent, handoff and guardrail spans are not
  recorded by Reincarn8.
- **Not recorded or replayed:** the Responses WebSocket transport
  (`setOpenAIResponsesTransport("websocket")`), which does not go through the client's
  `responses.create`; Realtime and voice agents; and hosted tools (web search, file search, code
  interpreter), which run inside the model call and appear only in its output.
- **How this is verified:** checked end to end against `@openai/agents` 0.25.0 and `openai` 7.82.1
  with a small local model: the SDK's own `run()`, over the Responses API and over
  `OpenAIChatCompletionsModel`, each with and without `stream: true`; recorded, then replayed from the
  tool call. A test in this repository makes `OpenAIResponsesModel`'s exact calls
  (`responses.create` with request options, `withResponse()` and its streamed `data`) on a wrapped
  client. CI does not install `@openai/agents`.

## LangChain.js and LangGraph.js

A [LangChain.js](https://js.langchain.com/) or [LangGraph.js](https://langchain-ai.github.io/langgraphjs/)
agent is traced through its chat model's client and its tools. Wrap `ChatOpenAI` with
`wrapChatOpenAI`, or give `ChatAnthropic` a wrapped client with `createClient`, and build each tool's
function with `traceToolExecute`:

```ts
import type { AIMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { MemorySaver, MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";
import { ToolNode, toolsCondition } from "@langchain/langgraph/prebuilt";
import { ChatOpenAI } from "@langchain/openai";
import { createReincarn8, traceToolExecute, wrapChatOpenAI } from "@reincarn8/sdk";
import { z } from "zod";

const r8 = createReincarn8();

const getWeather = tool(
  traceToolExecute("get_weather", async ({ city }: { city: string }) => `${city}: 14°C, light rain`),
  { name: "get_weather", description: "The current weather in a city.", schema: z.object({ city: z.string() }) },
);
const tools = [getWeather];

const model = wrapChatOpenAI(new ChatOpenAI({ model: "gpt-4.1-mini" }), { reincarn8: r8 }).bindTools(tools);

const graph = new StateGraph(MessagesAnnotation)
  .addNode("model", async (state) => ({ messages: [await model.invoke(state.messages)] }))
  .addNode("tools", new ToolNode(tools))
  .addEdge(START, "model")
  .addConditionalEdges("model", toolsCondition)
  .addEdge("tools", "model")
  .compile({ checkpointer: new MemorySaver() });

const answer = await r8.trace("ask", async () => {
  const state = await graph.invoke(
    { messages: [{ role: "user", content: "Umbrella in Oslo?" }] },
    { configurable: { thread_id: "t1" } },
  );
  return (state.messages.at(-1) as AIMessage).content;
});
```

- **What you get:** one `llm` span per model call and a `tool` span per tool call, under the span you
  run the graph in. `r8.replay`, `r8.record` and `cassetteTest` work on the run as on any other:
  replayed from a tool call, the model calls and tool calls before it are served. After the replay
  point, a tool call whose input matches a recorded one is served too; one with a new input runs only
  if the tool is in `liveTools`, and is otherwise refused with a `ReplayBlockedError`.
- **`wrapChatOpenAI(model, options?)`** patches the model and returns it. `ChatOpenAI` takes no client
  of yours and makes its own at the first call, so that client is wrapped as it is made, with the
  model's settings (API key, base URL, timeout). The models that `bindTools`, `withConfig` and
  `withStructuredOutput` make from it are recorded too, over Chat Completions and the Responses API,
  and so are `AzureChatOpenAI`, `ChatXAI` and `ChatDeepSeek`. Wrap the model itself, not a chain made
  from it: anything else is a `TypeError`. (`ChatOpenAILike`, its type, asks only for `withConfig`, so
  the compiler does not catch that.) `options` are those of
  [`wrapOpenAI`](#wrapopenaiclient-options-and-wrapanthropicclient-options).
- **`ChatAnthropic`** takes a client through `createClient`, which it calls with the options it would
  build its own from (API key, base URL, retries), so passing them on keeps its settings:

  ```ts
  import Anthropic from "@anthropic-ai/sdk";
  import { ChatAnthropic } from "@langchain/anthropic";
  import { wrapAnthropic } from "@reincarn8/sdk";

  const model = new ChatAnthropic({
    model: "claude-sonnet-4-5",
    createClient: (options) => wrapAnthropic(new Anthropic(options), { reincarn8: r8 }),
  }).bindTools(tools);
  ```
- **`traceToolExecute` inside `tool(fn, fields)`:** `tool()` calls your function with the parsed input
  and the run's config. Only the input is recorded; the config reaches the function unchanged, so a
  replay matches the call by its input. Do not use `r8.wrap` here: it records every argument, the
  config included, so no replay would match. Annotate the function's parameter, as above.
- **A refused tool does not stop the run by default.** LangGraph.js's `ToolNode` defaults to
  `handleToolErrors: true`: the `ReplayBlockedError` goes back to the model as a tool message, and the
  replay's `calls.blocked` counts it. With `new ToolNode(tools, { handleToolErrors: false })` the
  graph run fails with the `ReplayBlockedError`.
- **In a replay**, the traced function must get the same input as the recording (the same question):
  only what happens after the replay point may differ.
- **Replay errors are not retried.** They are marked so LangChain.js does not retry them
  (`@langchain/core` 1.3.0 or newer). With an older `@langchain/core`, set `maxRetries: 0` on
  `ChatOpenAI` in replays; on `ChatAnthropic`, set it always and give the client its own retries,
  `createClient: (options) => wrapAnthropic(new Anthropic({ ...options, maxRetries: 2 }), { reincarn8: r8 })`.
  Otherwise LangChain retries a replay error with backoff, so a diverging replay takes minutes and ends
  with a misleading error.
- **Checkpointers are not recorded.** A replay runs the graph again against the checkpointer you give
  it: with a persistent one and the same `thread_id`, it starts from that thread's latest checkpoint,
  not the recorded one, and writes new checkpoints. Replay with a `new MemorySaver()` or a fresh
  `thread_id`.
- **Interrupts:** a run paused with `interrupt()` and resumed with `new Command({ resume })` spans
  several invocations, each its own trace. A resumed invocation cannot be replayed on its own: the
  checkpoint it resumed from is not in its recording.
- **Not recorded:** other chat models Reincarn8 has no wrapper for, and LangChain's own callbacks and
  LangSmith tracing, which are separate and unchanged.
- **How this is verified:** checked end to end against `@langchain/core` 1.5.7,
  `@langchain/openai` 1.9.1, `@langchain/anthropic` 1.6.12 and `@langchain/langgraph` 1.8.2
  (`ChatOpenAI` via `wrapChatOpenAI`, `ChatAnthropic` via `createClient`, a `tool()` built on
  `traceToolExecute`; a recording, a full replay, and a replay from a step). `wrapChatOpenAI` was also
  run on `@langchain/openai` 1.5.13, 1.0.0 and 0.6.17, against a stand-in for the API. CI does not
  install LangChain.js.

## Claude Agent SDK

```ts
import { query } from "@anthropic-ai/claude-agent-sdk";
import { traceClaudeAgent } from "@reincarn8/sdk";

const prompt = "Why is the build failing?";
for await (const message of traceClaudeAgent(query({ prompt, options: { allowedTools: ["Read", "Grep", "Bash"] } }), {
  name: "ci-doctor",
  input: prompt,
})) {
  console.log(message);
}
```

A [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript) run is recorded from the
messages `query()` streams; every message comes through unchanged. To see such a trace with no CLI, no SDK
install and no API key for Claude, run `npm run claude-agent -w examples/basic-agent`: it streams a recorded
run ([examples/basic-agent/src/claude-agent.ts](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/examples/basic-agent/src/claude-agent.ts))
through `traceClaudeAgent` to your server.

- **What you get:** one `agent` span for the run, one `llm` span per model message (model, tokens, cache
  counts and their TTL split, as `wrapAnthropic` records them), and one `tool` span per tool call: built-in
  tools, MCP tools and your own SDK tools, with the tool's input and, as its output, the result the model
  was shown. The SDK's own result for the tool (often richer) is in the `claude_agent.tool_use_result`
  attribute. A failed tool call (`is_error`) is an error span. A subagent's messages nest under the `Agent`
  tool span that started it; by default the SDK streams only a subagent's tool calls and results, so its
  `llm` spans hold just those blocks, unless you set `forwardSubagentText: true`. The agent span's output is
  the result message's `result`, and its status the result's `is_error`.
- **Cost:** each `llm` span is priced by the server, as any Claude call is, so the trace's cost is an
  estimate per call. The SDK's own figures are on the agent span as attributes:
  `claude_agent.total_cost_usd`, `claude_agent.num_turns`, `claude_agent.duration_ms`,
  `claude_agent.session_id` and the per-model `claude_agent.model_usage`. They are not added to the
  trace's cost, which would count the run twice.
- **Timing is approximate.** The agent loop runs inside the Claude Code CLI, a subprocess, so the times
  are when each message reached your code. An `llm` span starts when the previous message arrived and
  ends when its last block arrived. A `tool` span runs from the tool call to its result.
- **Leaving early is handled.** `break`, `return` or a throw in the loop calls the generator's `return()`,
  so spans still open end with a `ClaudeAgentStreamError` and the SDK's iterator is closed; nothing to
  add. An error from the stream is recorded on the open spans and thrown as usual.
- **Messages are read by their shape.** Reincarn8 does not import or require
  `@anthropic-ai/claude-agent-sdk`: messages are told apart by `type` (`assistant`, `user`, `result`);
  others (system, stream events, task progress) pass through without a span. `traceClaudeAgent`'s
  options are a `TraceClaudeAgentOptions`. `ClaudeAgentAssistantMessageLike`, `ClaudeAgentUserMessageLike`,
  `ClaudeAgentResultMessageLike` and `ClaudeAgentContentBlockLike` are structural stand-ins for the Claude
  Agent SDK's own types; you do not import them.
- **No replay.** The model and tool calls happen inside the CLI, where a replay cannot serve them. Inside
  `r8.replay` or `cassetteTest`, `traceClaudeAgent` throws `ClaudeAgentReplayError` instead of running
  the agent live. To go back to a step of a real run, use the SDK's own `resume: <session id>` with
  `resumeSessionAt: <message uuid>` and `forkSession: true`: it branches the session from that message
  and runs live from there. Playing a whole recorded run back, with no CLI, so your code around the agent
  can be tested offline, is planned.
- **The CLI's own OpenTelemetry export**, if you turn it on, goes to Reincarn8's OTLP endpoint as any
  OTLP trace does ([docs/OTLP.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/OTLP.md)):
  it can be viewed, and it cannot be replayed.

## Traces as tests

`@reincarn8/sdk/testing` turns a recorded run into a regression test that
replays offline:

```ts
import { cassetteTest } from "@reincarn8/sdk/testing";

const { value } = await cassetteTest({
  reincarn8: r8,
  cassette: "test/cassettes/agent.cassette.json",
  run: () => runMyAgent(question),
});
```

Record the cassette once with `REINCARN8_RECORD=missing`. After that, the
test fails with `CassetteTestError` when a call, the outcome or the output
changes. To check the outcome rather than the exact output, pass
`expect: [outputMatches(/umbrella/), toolCalled("get_weather")]`; there are
also `outputEquals`, `toolNotCalled` and `satisfies`. It works under `node:test`, vitest and jest. See
[docs/TESTING.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/TESTING.md).

## Configuration

| Option | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `apiKey` | `REINCARN8_API_KEY` | none | Your project's key. Without one the SDK is disabled |
| `baseUrl` | `REINCARN8_BASE_URL` | `http://127.0.0.1:4000` | The server. Spans go to `<baseUrl>/v1/spans`. Must be http or https |
| `enabled` | | `true` | `false` makes the SDK a no-op. Your code still runs. The `disabled` message comes at its first traced call, and never inside `r8.record`, `r8.replay` or `cassetteTest`, where `enabled: false` is the setup to use |
| `captureContent` | | `true` | `false` records no inputs or outputs. See [captureContent](#capturecontent) |
| `mask` | | none | Hides secrets and personal data before anything is recorded: `createMask()`, or a function of your own. See [mask](#mask) |
| `maxPayloadBytes` | | `1048576` (1 MiB) | Largest input, output or attributes of one span, as UTF-8 JSON. At least 1024. A [`wrapGenAI`](#wrapgenaiclient-options) span has a fourth part, the response and chunks it keeps for a replay, with the same limit |
| `maxQueueSize` | | `10000` | Spans waiting to be sent. Beyond this, the oldest queued span is dropped for each new one, and counted |
| `maxQueueBytes` | | `67108864` (64 MiB) | UTF-8 bytes of span JSON waiting to be sent. Beyond this, the oldest queued spans are dropped and counted; the newest span is always kept. Each input, output and attributes may be up to `maxPayloadBytes`, so `maxQueueSize` alone does not bound the memory. At least 1024 |
| `maxBatchSize` | | `200` | Spans per request, from 1 to 1000 (the server's limit) |
| `maxBatchBytes` | | `4194304` (4 MiB) | Uncompressed request body. Larger batches are split. At least 1024 |
| `flushIntervalMs` | | `1000` | How long a span may wait before it is sent |
| `logger` | | `console.warn`, once per problem type | A `Reincarn8Logger`: receives every problem as a `Reincarn8Problem`, `{ type, message, error? }` |
| `fetch` | | the global `fetch` | The transport, a `FetchLike` resolving to a `FetchResponseLike`. For tests and custom transports. The JSON body it receives is `{ "spans": ExportedSpan[] }`, the shape `POST /v1/spans` takes, gzipped (with `Content-Encoding: gzip`) above 16 KiB |
| `clock` | | system timers | A `Clock`, whose timers return a `TimerHandle`. For tests |

An option given in code wins over its environment variable. A number that
is not an integer, or is out of range, is reported as `invalid_option` and
replaced by its default or clamped.

The server accepts request bodies up to 5 MiB by default
(`INGEST_MAX_BODY_BYTES`). Keep `maxBatchBytes` under that.

### captureContent

Inputs and outputs are often prompts, documents and personal data. With
`captureContent: false` the SDK sends neither, for any span, LLM spans
included.

It still sends:

- names, kinds and timing;
- status, with the error's type and message;
- model, provider and token usage;
- attributes. `wrapGenAI` leaves the text out of its own.

Keep content out of the attributes you set yourself.

### mask

A mask hides secrets and personal data in what is recorded, and leaves the
rest readable. Your agent, its tools and the model get the values as they
are.

```ts
import { createMask, createReincarn8 } from "@reincarn8/sdk";

const r8 = createReincarn8({ mask: createMask() });
// { to: "ana@example.com", apiKey: "k-123" } is recorded as { to: "ana@example.com", apiKey: "[masked]" }
```

`createMask(options?)` finds what has a known form or a telling name. It
can't know that a sentence is private. `CreateMaskOptions`:

| Option | Default | What it hides |
| --- | --- | --- |
| `secrets` | `true` | API keys and tokens in the forms OpenAI, Anthropic, Google, AWS, GitHub, GitLab, Slack, Stripe, npm, PyPI and Hugging Face use; JSON Web Tokens, `Bearer` values, private keys, passwords in URLs; and any value named like a secret, such as `password`, `apiKey`, `client_secret` or `Authorization` |
| `cardNumbers` | `true` | Payment card numbers: 13 to 19 digits that pass the card checksum |
| `emails` | `false` | Email addresses. Agents often look things up by them, and with a mask they all look the same |
| `keys` | none | Other property names, whose values are hidden with all they contain: `["phone", "address"]`. Case, `_` and `-` don't matter |
| `patterns` | none | Anything else: every match of each regular expression, such as `[/EMP-\d+/]` |

Or pass a function of your own, a `Mask`. It gets one text at a time and
the property names that lead to it, and returns the text to record:

```ts
import { createMask, createReincarn8, type Mask } from "@reincarn8/sdk";

const usual = createMask();
const mask: Mask = (text, path) => (path.at(-1) === "diagnosis" ? "[masked]" : usual(text, path));
const r8 = createReincarn8({ mask });
```

It is called for each string, for each number (as text; a number it leaves
as it is stays a number), and for each object key that isn't a plain name,
such as an email address. If it throws, returns a promise or anything else
than a string, that text is recorded as `[mask failed]`, and the logger gets
`mask_failed`.

- **Masked:** inputs, outputs, attributes, error messages, and what
  `r8.record`, `r8.replay`, `cassetteTest` and `r8.findBreak` report of a
  run's output.
- **Not masked:** the names of spans and models, and the `value` an outcome
  holds for your own code. Spans another tool sends to the server over
  OTLP never pass through this SDK.
- **Use the same mask to record and to replay.** See
  [Replaying with a mask](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/REPLAY.md#replaying-with-a-mask).

## Shutdown

Spans are sent in the background, in batches. In a short-lived script,
`await r8.shutdown()` before the process exits. Otherwise the last spans can
be lost.

The SDK also flushes on Node's `beforeExit` event, which covers a script
that simply runs out of work. `beforeExit` does not fire on
`process.exit()`, on a signal, or after an uncaught exception.

In a long-running server, call `r8.shutdown()` from your SIGTERM handler.

Neither the flush timer nor a retry's wait keeps a process alive on its own.
When the process runs out of work, the `beforeExit` flush tries each batch
once: if the server cannot be reached, the spans still queued are dropped,
counted in `stats().droppedSpans`, with one warning, and the process exits.
`await r8.shutdown()` keeps retrying (each wait at most 30 seconds) instead,
and waits up to about a minute for a server that is starting.

## How spans are sent

- **Batching.** Spans are queued and sent every `flushIntervalMs`, or
  sooner when a batch fills. Bodies over 16 KiB are gzipped.
- **Retries.** These are retried up to 3 attempts, with exponential backoff
  and jitter (1 s base, 30 s cap), honoring `Retry-After`:
  - `408`, `429` and `5xx` responses;
  - network errors and timeouts (10 s per request).
- **A server that is starting.** After a `502`, `503` or `504` the server, or
  the host in front of it, is there but not ready: a restart, a deploy, or a
  free host that sleeps when nobody uses it. The batch is then kept and tried
  for 60 s, at most 5 s apart (`Retry-After` aside), not 3 times. A
  `server_unavailable` warning says so after the third try.
- **Other errors:**
  - `401` stops sending and drops the queue: the key is wrong.
  - `413` splits the batch in two. A single span that is still too large is
    dropped.
  - Any other `4xx` drops the batch and reports the server's message.
- **A server that cannot be reached.** Once a batch has used up its 3
  attempts (no answer, a network error, `408`, `429` or `5xx`), or the 60 s
  of a server that is starting, the rest of that send is dropped without
  being tried, with one `export_failed` warning giving both counts, and the
  next send tries a single request before it retries again. So a server that
  cannot be reached holds `r8.flush()` for one batch's retries plus one
  request (about 33 + 10 s, or 70 + 10 s if it said it was starting), not one
  batch's retries per batch. Spans queued after the send that gave up are
  still tried, and once the server answers, full retries resume.
- **A bounded queue.** When the queue holds `maxQueueSize` spans or
  `maxQueueBytes` bytes of their JSON, the oldest spans are dropped to make
  room, reported once as `queue_full`.
- **Retries are safe.** The server ignores spans it already has.

## Values and limits

Any value can be an input, output or attribute. The SDK converts it to JSON
(a `JsonValue`: a `JsonPrimitive`, an array, or a `JsonObject`) without throwing:

| Value | Becomes |
| --- | --- |
| Circular reference | `"[Circular]"` |
| BigInt | A string |
| `Map` | An object |
| `Set` | An array |
| Generator, stream or other iterable, as an output | The JSON of its own properties. When that has no value in it, only empty objects or lists: no output, and `reincarn8.output.source` is `"async_iterable"` or `"iterator"` |
| `Date` | An ISO string |
| `Error` | `{ name, message }` |
| Binary data | `"[Binary N bytes sha256:<hex>]"`: its length and the SHA-256 of its bytes |
| Function, symbol, `undefined` | Omitted |
| A property whose getter throws | Omitted |
| An object whose `toJSON` throws | `"[Unserializable]"` |

PostgreSQL cannot store NUL characters or unpaired UTF-16 surrogates, so
they become `U+FFFD`.

A span's input is serialized when the call starts, so a function that
mutates its arguments records them as they were when it was called. A
`setOutput` value is serialized when it is set, a return value when the span
ends. Attributes are read when the span ends.

A value over `maxPayloadBytes` is replaced by
`{ "reincarn8.truncated": true, limitBytes, sha256, preview }`. `sha256` is
the hash of the whole value, which lets a replay check that input; it is
left out when the value's JSON is over 8 times `maxPayloadBytes`, since
hashing it would take seconds. The span then lists the field in its
`reincarn8.truncated_fields` attribute. The response and chunks that
[`wrapGenAI`](#wrapgenaiclient-options) keeps for a replay have a limit of
their own, of the same size.

Text fields are cut to the server's limits:

- names: 1024 characters;
- model, provider and error type: 256 characters;
- error message: 32,768 characters.

## Problems

Problems go to `logger`, never to your code. Each has one of these types (`ProblemType`):

| Type | Meaning |
| --- | --- |
| `disabled` | No API key, `enabled: false` (at the first traced call outside `r8.record` and `r8.replay`), a bad `baseUrl`, or no `fetch` |
| `invalid_option` | An option was out of range and was replaced |
| `mask_failed` | The [`mask`](#mask) threw, or returned something else than a string. The text was recorded as `[mask failed]` |
| `span_already_ended` | A span handle was used after its span ended |
| `queue_full` | The oldest queued spans are being dropped because `maxQueueSize` or `maxQueueBytes` was reached. Reported once each time the queue fills, not once per span: it is reported again only after a flush leaves the queue below `maxQueueSize` |
| `unauthorized` | The server rejected the API key (`401`) |
| `span_too_large` | A span was too large for the server, even alone |
| `export_rejected` | The server rejected a batch (`4xx`) |
| `server_unavailable` | The server, or its host, answered `502`, `503` or `504` three times, so it may still be starting. The spans are kept, and sending goes on for up to 60 s |
| `score_failed` | `r8.score` could not score a run: the server has no such run, refused the score, or could not be reached |
| `export_failed` | A batch could not be sent after all retries; the rest of that send was dropped without being tried |
| `other_client` | During a replay, another Reincarn8 client opened a span: its calls run live, unseen by the replay. Reported to the replaying client's logger, at the first such span of each replay |
| `internal` | A bug in the SDK. Your code was not affected |

## Development

From the repository root:

```bash
npm run typecheck -w @reincarn8/sdk
npm test -w @reincarn8/sdk
npm run build -w @reincarn8/sdk
```

Tests run against the source. The build writes `dist/` with tsup, then
checks that the ESM and CommonJS builds load and export the same names.

`test/compat.test.ts` runs the wrappers against the real `openai` and
`@anthropic-ai/sdk` clients, with a fake `fetch` passed to each client that
answers with JSON or server-sent events: no network, no API keys. Both
packages are dev dependencies only. The SDK has no runtime dependencies.
