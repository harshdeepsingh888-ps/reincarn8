# Reincarn8 ingestion and query API (v1)

This is the wire contract between Reincarn8 SDKs and the server. The
TypeScript SDK (roadmap Phase 2) is built from this document. Anything not
written here is not part of the contract.

- [Conventions](#conventions)
- [Authentication](#authentication)
- [Errors](#errors)
- [POST /v1/spans](#post-v1spans): send spans
- [GET /v1/traces](#get-v1traces): list traces, optionally filtered
- [GET /v1/trends](#get-v1trends): how many traces there were, failed, cost and how long they took
- [Scores of a trace](#scores-of-a-trace): whether a run was good or bad, as a person or a program says it
- [POST /v1/test-runs](#post-v1test-runs): records what cassette tests came to
- [GET /v1/test-runs](#get-v1test-runs): lists them, and shows one
- [GET /v1/traces/{traceId}](#get-v1tracestraceid): one trace with its span tree
- [GET /v1/traces/{traceId}/spans/{spanId}](#get-v1tracestraceidspansspanid): one span with its payloads
- [GET /v1/traces/{traceId}/cassette](#get-v1tracestraceidcassette): the trace as a cassette, to replay
- [GET /v1/diff](#get-v1diff): two traces aligned span by span
- [GET /v1/pricing](#get-v1pricing): the prices costs are estimated from
- [Example](#example)

## Conventions

- Every `/v1` route needs an API key. Data is scoped to the key's project.
  No request can read or write another project's data.
- Request and response bodies are JSON in UTF-8.
- A `/v1` response body of 16 KiB or more is gzipped when the request's
  `Accept-Encoding` allows gzip, with `Content-Encoding: gzip`. Every
  `/v1` response carries `Vary: Accept-Encoding`. Without `Accept-Encoding`,
  or with `identity`, as Python's `urllib` sends, bodies are not compressed.
  `fetch` asks for gzip and decompresses on its own.
- IDs use the OpenTelemetry formats. A **trace ID** is 32 lowercase hex
  characters. A **span ID** is 16 lowercase hex characters. Neither may be
  all zeros.
- Timestamps in responses are UTC ISO-8601 with milliseconds, for example
  `2026-01-15T09:30:00.120Z`.
- Field names are camelCase.
- Every response, API and web UI alike, carries
  `Content-Security-Policy` (same origin only, `frame-ancestors 'none'`),
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and
  `X-Frame-Options: DENY`.

## Authentication

Send the key as a bearer token on every `/v1` request:

```
Authorization: Bearer at_<43 characters>
```

- **Key format:** `at_` followed by 32 random bytes in base64url, 46
  characters in all. The server stores only a SHA-256 hash and the first
  11 characters (for display).
- **The first key:** when the database has never had a key, the server
  makes one for the project `default` once it listens, and prints it once
  (`REINCARN8_FIRST_KEY=off` turns this off).
- **Creating a key:** in the viewer, under **API keys**, or with
  `npm run keys:create -- --project "<name>"`, which
  creates the project if it does not exist yet. The key is shown once and
  cannot be shown again.
- **Revoking a key:** in the same list, or with
  `npm run keys:revoke -- --prefix at_XXXXXXXX`, with the
  first 11 characters of the key.
- **Failure:** a missing header, a scheme other than `Bearer`, an unknown key
  or a revoked key all get `401 UNAUTHORIZED` with
  `WWW-Authenticate: Bearer realm="reincarn8"`.
  - Unknown and revoked keys get the same message.
  - Authentication runs first, before the body is read and before route
    matching, so an unknown `/v1/...` path without a key is a 401, not a 404.
- **Not part of this contract:** the viewer, once somebody has signed in,
  reads the `/v1` routes with its session's cookie and an
  `X-Reincarn8-Project` header, and uses routes of its own under `/api`.
  They can change with any release. Programs use a key.
- **No key needed:** `/health` and `/healthz` (whether the server reaches
  its database; see [SELF_HOSTING.md](SELF_HOSTING.md)). The legacy `/runs` API was removed in
  Phase 4; its paths get a JSON `404 NOT_FOUND`.

## Errors

Every error has the same shape:

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "...", "details": [ ... ] } }
```

`details` appears only on validation errors of a span or a score, and on a 409
that lists what is in the way.

| Status | `code` | When |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | Invalid batch, span, `limit` or `cursor`. Also any body that is not parsed as JSON, for example the wrong `Content-Type` |
| 400 | `MALFORMED_JSON` | Body is not valid JSON |
| 400 | `BAD_REQUEST` | The body could not be read (aborted, or does not match `Content-Length`), or could not be decompressed as its `Content-Encoding` says, or the URL path has invalid percent-encoding (`/v1/traces/%ff`) |
| 401 | `UNAUTHORIZED` | Missing, malformed, unknown or revoked API key |
| 403 | `STEPS_USED_UP`, `STORAGE_FULL`, `SERVER_FULL` | `POST /v1/spans`: the workspace, or the whole server, is at a [limit the server sets](SELF_HOSTING.md#limits-for-a-workspace). Nothing is stored. The message says when it records again. The last two also answer a new [score](#scores-of-a-trace) |
| 404 | `NOT_FOUND` | Unknown route, or the trace does not exist in this project |
| 409 | `trace_incomplete`, `not_replayable` | The trace cannot be replayed (yet): see [the cassette](#get-v1tracestraceidcassette) |
| 409 | `TOO_MANY_SCORES` | The trace has as many [scores](#scores-of-a-trace) as it can |
| 413 | `PAYLOAD_TOO_LARGE` | Body larger than the ingest limit, measured after decompression |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | `Content-Encoding` other than gzip, deflate or br, or a charset that is not a UTF encoding. Send UTF-8 |
| 429 | `RATE_LIMITED` | Too many requests: from this address with a wrong or missing key, or with this key. `Retry-After` says how many seconds to wait. See [rate limits](SELF_HOSTING.md#rate-limits) |
| 500 | `INTERNAL_ERROR` | Server fault. Nothing internal is returned. Safe to retry |

**Retry policy for SDKs:**

- Retry `500`, network errors and timeouts with backoff. Ingestion is
  idempotent, so a retry can never store a span twice. Both SDKs' exporters
  retry network errors, timeouts, `408`, `429` and any `5xx` (a proxy in
  front of the server may send these), honouring `Retry-After`, and never
  retry another `4xx` (`packages/sdk/src/exporter.ts`,
  `python/src/reincarn8/_exporter.py`).
- On a `502`, `503` or `504`, go on for a minute, with at most 5 seconds between
  two tries: the server, or the host that starts it, may still be starting.
- Do not retry `400`, `401`, `403`, `404`, `413`, `415` or a `409 not_replayable`
  unchanged: they will fail the same way. A `409 trace_incomplete` can
  succeed once the root span arrives.
  - On a `413`, split the batch.
  - On a `400`, drop or fix the spans listed in `details`.

## POST /v1/spans

Stores a batch of spans.

### Request headers

| Header | Value |
| --- | --- |
| `Authorization` | `Bearer <api key>` |
| `Content-Type` | `application/json`, optionally with `; charset=utf-8` |
| `Content-Encoding` | Optional: `gzip`, `deflate` or `br` |

### Size limit

The body may be at most `INGEST_MAX_BODY_BYTES` bytes (server setting).
The default is 5,242,880 bytes (5 MiB).

- The limit applies to the **decompressed** body, so compression cannot be
  used to get around it.
- A larger body gets `413 PAYLOAD_TOO_LARGE`, and nothing is stored.
- The limit applies to this route and to `POST /otlp/v1/traces`, the only
  routes that read a body.

### Depth and attribute limits

A span is rejected (`400 VALIDATION_ERROR`, naming the field, and the batch
is not stored) when:

- its `input`, `output` or `attributes` nest arrays and objects more than
  128 levels deep (`must not be nested more than 128 levels deep`). The SDK
  cuts its payloads at 64 levels, so it never sends one;
- its `attributes` have more than 256 keys. The SDK exports the first 224
  of a span's own attributes, and records how many it left out in
  `reincarn8.dropped_attributes`.

`POST /otlp/v1/traces` applies the same limits to each span it converts,
but rejects only that span, in `partialSuccess`. See [OTLP.md](OTLP.md).

### Body

```json
{ "spans": [ <span>, ... ] }
```

- **Batch size:** `spans` must be an array of **1 to 1000** spans.
- **All or nothing:** if any span is invalid, the whole batch is rejected
  and nothing is stored.
- **No repeats:** the same (`traceId`, `spanId`) pair may not appear twice in
  one batch.
- **Order and split:** the spans of one trace may arrive in any order,
  spread over any number of batches.
- **Unknown fields** are ignored, both at the top level and inside spans.

### Span fields

"Optional" fields may be omitted. For every optional field **except
`input` and `output`**, `null` means the same as omitting it.

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `traceId` | string | yes | 32 lowercase hex characters, not all zeros |
| `spanId` | string | yes | 16 lowercase hex characters, not all zeros |
| `parentSpanId` | string or null | no | 16 lowercase hex characters, not all zeros, not equal to `spanId`. Omit it or send null for a root span. The parent may arrive in a later batch |
| `name` | string | yes | 1 to 1024 characters |
| `kind` | string | yes | `"agent"`, `"llm"`, `"tool"`, `"retrieval"` or `"function"` |
| `status` | string | yes | `"ok"` or `"error"` |
| `startTime` | string | yes | Timestamp, see [Timestamps](#timestamps) |
| `endTime` | string | yes | Timestamp, not earlier than `startTime` |
| `sequence` | integer or null | no | 0 to 2147483647. The span's position among its trace's spans in the order they started, numbered by the client. Spans that start in the same millisecond (a loop, `Promise.all`) are ordered by it. It only breaks ties: `startTime` is compared first. The SDK sets it; plain HTTP clients can leave it out |
| `input` | any JSON | no | What the step received. See [input and output](#input-and-output) |
| `output` | any JSON | no | What the step returned. See [input and output](#input-and-output) |
| `error` | object or null | when `status` is `"error"` | `{ "message": string, "type"?: string, "stack"?: string, "status"?: integer }`. Required when `status` is `"error"`. Must be omitted or null when `status` is `"ok"`. `message` may be empty. `type` is 1 to 256 characters. `status` is the failed call's HTTP status, an integer from 100 to 599; any other value is dropped, not rejected. Spans ingested over OTLP carry no `status`. Other keys are dropped |
| `model` | string or null | no | 1 to 256 characters, for example `"claude-sonnet-5-5"` |
| `provider` | string or null | no | 1 to 256 characters, for example `"anthropic"` |
| `inputTokens` | integer or null | no | 0 to 2147483647 |
| `outputTokens` | integer or null | no | 0 to 2147483647 |
| `costUsd` | number or null | no | At least 0 and below 1,000,000. Stored with 8 decimal places, so smaller fractions are rounded. When an `llm` span has none, the server may estimate it from the model's list price: see [docs/COSTS.md](COSTS.md) |
| `attributes` | object or null | no | Any JSON object. Defaults to `{}`. Use it for everything else, ideally with OpenTelemetry attribute names such as `gen_ai.request.temperature` |

Character counts are UTF-16 code units, as JavaScript's `string.length`
counts them.

#### Timestamps

Timestamps are RFC 3339 strings:

- `YYYY-MM-DDTHH:MM:SS`, then optional fractional seconds, then `Z` or an
  offset `±HH:MM`.
- `T` and `Z` must be uppercase.
- An offset is required. A timestamp without one would be ambiguous.

The value must be a real calendar date (`2026-02-30` is rejected), and the
instant in UTC must fall between `1970-01-01T00:00:00.000Z` and
`9999-12-31T23:59:59.999Z`.

Fractional seconds beyond milliseconds are truncated. The server stores
and returns every timestamp as UTC with milliseconds.

#### input and output

These two fields keep apart "not recorded" and "recorded as null":

- **Key absent:** the SDK did not record a value. Responses omit the key
  too.
- **`null`:** the step really received or returned `null`. Responses return
  `null`.
- **Any other JSON value** is stored as sent, as text: objects come back
  with their keys in the order they were sent.

Replay relies on both. It serves a recorded output back to the program, so
"returned null" must not become "returned nothing", and an object must
come back as the program made it: code that builds text from it (a prompt
with `JSON.stringify(result)` in it) must build the same text. SDKs must
check for the key, not test whether the value is truthy.

**Reserved key in an output.** The SDK records an Anthropic message that
was streamed with each tool call's input twice: `input`, parsed, and
`reincarn8.input_json`, the input JSON text exactly as the model
streamed it (its `input_json_delta` pieces joined). It is on the content
block, in `tool_use`, `server_tool_use` and `mcp_tool_use` blocks:

```json
{
  "role": "assistant",
  "content": [
    {
      "type": "tool_use",
      "id": "toolu_1",
      "name": "get_weather",
      "input": { "city": "Oslo", "temp": 1 },
      "reincarn8.input_json": "{\"city\": \"Oslo\", \"temp\": 1.0}"
    }
  ]
}
```

A replay sends that text in its rebuilt stream, and never hands the key to
the program. Other clients should not send keys starting with
`reincarn8.` in payloads.

#### Text that cannot be stored

PostgreSQL cannot store the NUL character (U+0000), or a UTF-16 surrogate
without its pair, which truncated model output sometimes contains. A span
is rejected if either appears in a string or object key in any of these
fields:

- `name`, `model`, `provider`
- `error`
- `input`, `output`
- `attributes`

The error's `field` gives the path, for example `input.messages[1].content`.

#### Reserved attributes

Attribute keys starting with `reincarn8.` belong to Reincarn8. The SDK
sets them, over an application attribute of the same name. Other clients
should not send them unless they mean what is listed here. The table also
lists the OpenTelemetry-style `gen_ai.usage.cache_*` attributes and the
`anthropic.usage.cache_creation.*` and `openai.usage.cache_creation.*`
attributes the SDKs set on LLM spans:
send them with the meaning given here.

| Key | On | Value |
| --- | --- | --- |
| `reincarn8.output.source` | Any span | Set when the span's output is not the function's return value, so replay cannot serve the span. `"set_output"`: it was chosen with `span.setOutput()`. `"async_iterable"` or `"iterator"`: the function returned something to iterate, such as a generator (in Python, a generator or an async generator), whose values were not recorded, and the span has no output |
| `reincarn8.truncated_fields` | Any span | The payload fields (`"input"`, `"output"`) replaced by a truncation marker because they were over the SDK's `maxPayloadBytes`. Also `"reincarn8.genai.response"` and `"reincarn8.genai.chunks"`, the attributes of those names |
| `reincarn8.dropped_attributes` | Any span | How many of the span's own attributes the SDK left out, past the first 224 it exports |
| `reincarn8.stream.incomplete` | LLM spans, the Vercel AI SDK's tool spans, and Python spans of a generator | `true` when the program stopped reading a streamed response, or a tool's streamed result, before its end, or a generator before it finished |
| `reincarn8.replay.source_trace_id` | A replay's root span | The trace it replays (32 hex characters) |
| `reincarn8.replay.from_span_id` | A replay's root span, unless it is a full replay | The span it replays from (16 hex characters). Absent on a full replay, which has no replay point |
| `reincarn8.replay.mode` | Every span of a replay | `"cached"` (served from the recording), `"live"` or `"blocked"` (a tool call the replay refused to run) |
| `reincarn8.replay.source_span_id` | Spans of a replay | The recorded span it was matched to |
| `reincarn8.replay.divergence` | Spans of a replay | Why it differs from the recording: `"input_mismatch"`, `"unexpected_call"`, `"name_mismatch"` |
| `reincarn8.replay.blocked_reason` | Blocked spans of a replay | `"after_divergence"` when the call did not run because the replay had already diverged (the call itself may not differ). Absent on a tool kept from running live with a new input |
| `reincarn8.llm.service_tier` | LLM spans | The service tier the provider says served the call, verbatim: OpenAI `"default"`, `"flex"`, `"priority"`, `"fast"`, `"ultrafast"`, `"scale"`; Anthropic `"standard"`, `"priority"`, `"batch"`. OpenAI's `"priority"` and `"fast"` are the same tier, Fast: priority processing was renamed Fast mode on 2026-07-30, and a Fast call to GPT-5.6 or an earlier model still reports `"priority"`. Never the tier requested, and never `"auto"`, which is a request value |
| `reincarn8.llm.speed` | LLM spans | The speed mode Anthropic says served the call, verbatim: `"standard"` or `"fast"` |
| `reincarn8.genai.response` | Gemini LLM spans | The response without its candidates' content, which is the span's output, and without HTTP headers. A replay builds its response from the two |
| `reincarn8.genai.chunks` | Gemini LLM spans of a streamed call | The chunks of the stream, whole and in order. A replay serves these |
| `reincarn8.genai.afc` | Gemini LLM spans | `true` when the client could run tools itself during the call (automatic function calling) |
| `reincarn8.genai.usage_scope` | Gemini LLM spans | `"last_round_trip"`: with automatic function calling, the token counts are the last request's only, so the call's cost is at least the estimate |
| `gen_ai.usage.cache_read.input_tokens` | LLM spans | Prompt tokens read from the provider's prompt cache, a non-negative integer. A part of `inputTokens`, not added to it |
| `gen_ai.usage.cache_creation.input_tokens` | LLM spans | Prompt tokens written to the provider's prompt cache, a non-negative integer. A part of `inputTokens`, not added to it |
| `anthropic.usage.cache_creation.ephemeral_5m_input_tokens` | LLM spans | The part of `gen_ai.usage.cache_creation.input_tokens` written to a 5-minute cache entry, a non-negative integer |
| `anthropic.usage.cache_creation.ephemeral_1h_input_tokens` | LLM spans | The part of `gen_ai.usage.cache_creation.input_tokens` written to a 1-hour cache entry, a non-negative integer |
| `openai.usage.cache_creation.ttl_30m_input_tokens` | LLM spans | The part of `gen_ai.usage.cache_creation.input_tokens` written with a 30-minute retention (OpenAI's default), a non-negative integer |
| `openai.usage.cache_creation.ttl_12h_input_tokens` | LLM spans | The part of `gen_ai.usage.cache_creation.input_tokens` written with a 12-hour retention, a non-negative integer |

The server reads some of them. A trace whose root span has a well-formed
`reincarn8.replay.source_trace_id` is a replay of that trace
([`replayOf`](#trace-summary)): from the span its
`reincarn8.replay.from_span_id` names, or, when that attribute is absent, a
full replay. A malformed value, including a `from_span_id` that is present
but not an ID, means no lineage; it is kept in the span's attributes and
never rejects the span. The diff pairs
a replay's spans with recorded ones through `reincarn8.replay.source_span_id`
and marks served ones by `reincarn8.replay.mode`. See
[REPLAY.md](REPLAY.md). Cost estimates read `reincarn8.replay.mode`,
`reincarn8.llm.service_tier`, `reincarn8.llm.speed` and the cache
attributes: see [COSTS.md](COSTS.md).

**Token usage on LLM spans.** `inputTokens` is every prompt token of the
call, cached ones included, and `provider` is `"openai"` or `"anthropic"`
for those vendors. The two `gen_ai.usage.cache_*` attributes split out the
cached part, and are present only when the provider reported the count (0
when it reported 0). The SDKs set them from these fields:

| Attribute | OpenAI | Anthropic | Vercel AI SDK |
| --- | --- | --- | --- |
| `gen_ai.usage.cache_read.input_tokens` | `usage.prompt_tokens_details.cached_tokens` (Chat Completions), `usage.input_tokens_details.cached_tokens` (Responses) | `usage.cache_read_input_tokens` | `usage.inputTokens.cacheRead` |
| `gen_ai.usage.cache_creation.input_tokens` | `usage.prompt_tokens_details.cache_write_tokens` (Chat Completions) or `usage.input_tokens_details.cache_write_tokens` (Responses) | `usage.cache_creation_input_tokens` | `usage.inputTokens.cacheWrite` |

For Anthropic, whose `input_tokens` leaves the cached tokens out, the SDKs
send `inputTokens` as `input_tokens` plus both cache counts. OpenAI's input
count already includes both: it bills each input token at one rate, uncached,
cached or cache write. Other clients should send the same: the total in
`inputTokens` and the cache read and write parts in these attributes.

**Details that change the price.** The SDKs also record what the provider
says about how it served the call, so a cost can use the right rate rather
than the standard one. Each is present only when the response reports it
(a count of 0 included); none is ever inferred from the request.

| Attribute | OpenAI | Anthropic | Vercel AI SDK |
| --- | --- | --- | --- |
| `anthropic.usage.cache_creation.ephemeral_5m_input_tokens` | Not reported | `usage.cache_creation.ephemeral_5m_input_tokens` | Not recorded |
| `anthropic.usage.cache_creation.ephemeral_1h_input_tokens` | Not reported | `usage.cache_creation.ephemeral_1h_input_tokens` | Not recorded |
| `openai.usage.cache_creation.ttl_30m_input_tokens` | `usage.input_tokens_details.cache_write_tokens_details.ttl_30m_tokens` (Responses) | Not reported | Not recorded |
| `openai.usage.cache_creation.ttl_12h_input_tokens` | `usage.input_tokens_details.cache_write_tokens_details.ttl_12h_tokens` (Responses) | Not reported | Not recorded |
| `reincarn8.llm.service_tier` | `service_tier` of the Chat Completions response (a stream's last chunk that has it) or of the Responses object | `usage.service_tier` | Not recorded |
| `reincarn8.llm.speed` | Not reported | `usage.speed` | Not recorded |

For Gemini, `wrapGenAI` records `reincarn8.llm.service_tier` from
`usageMetadata.serviceTier`, or on Vertex AI from the tier that
`usageMetadata.trafficType` names; the others are not reported.

For an Anthropic stream these come from `message_start` and are updated
by `message_delta`; a field a later event leaves out, or sends as `null`,
keeps its earlier value, and the same holds for each key inside
`cache_creation`.

The Vercel AI SDK provider package Reincarn8 was checked against does not
hand these details to the application in a documented field, so the AI SDK
integration records none of them ([AI_SDK.md](AI_SDK.md)). It does record
the cache write total, from `inputTokens.cacheWrite`.

A call served in a replay records no tokens, no cache counts and none of
these details: it spent nothing. The application still gets them back in
the served response's usage.

Cost estimates read the cache counts, their split, the service tier and
the speed: see [COSTS.md](COSTS.md#how-it-is-worked-out).

#### Other names, over OTLP

`POST /otlp/v1/traces` also reads names other instrumentations use for
some of these attributes. When a span does not have the attribute named
on the left, the first of the names on the right that it has is copied to
it. The original attribute stays, and the value is copied as it is, so a
malformed count still means no estimate. `POST /v1/spans` reads only the
names in the tables above.

| Copied to | From |
| --- | --- |
| `gen_ai.usage.cache_creation.input_tokens` | `gen_ai.usage.cache_write.input_tokens`, the OpenTelemetry GenAI conventions' newer name, which Anthropic's own spans use; else `ai.usage.inputTokenDetails.cacheWriteTokens`, from the Vercel AI SDK 6 and later |
| `gen_ai.usage.cache_read.input_tokens` | `ai.usage.inputTokenDetails.cacheReadTokens`, from the Vercel AI SDK 6 and later |
| `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_creation.input_tokens` | OpenInference's `llm.token_count.prompt_details.cache_read` and `llm.token_count.prompt_details.cache_write`, only when `inputTokens` is OpenInference's `llm.token_count.prompt` (see below) |
| `reincarn8.llm.service_tier` | `openai.response.service_tier`, "the service tier used for the response" in the [OpenTelemetry semantic conventions registry](https://opentelemetry.io/docs/specs/semconv/registry/attributes/openai/); else `gen_ai.openai.response.service_tier`, its deprecated name |

A cache count is copied only from instrumentations whose input count
includes the cache parts, as `inputTokens` must (the AI SDK's
`ai.usage.inputTokens` and the GenAI conventions'
`gen_ai.usage.input_tokens` do). Not copied:

- `ai.usage.cachedInputTokens`: Vercel AI SDK 5 sent it with an input
  count that, for Anthropic, left the cache parts out, and a span does not
  say which version sent it. Version 6 and later also send
  `ai.usage.inputTokenDetails.cacheReadTokens`.
- `openai.request.service_tier`: the tier asked for, not the one that
  served the call.
- `llm.token_count.prompt_details.cache_input`: OpenInference defines it
  only as "the number of input tokens in the prompt that were cached",
  which does not say whether they were read or written.

**OpenInference.** Its specification makes the cache counts sub-counts of
`llm.token_count.prompt` ("Sub-Counts Are Inclusive", `spec/spans/llm.md`),
and asks instrumentations whose provider leaves the cache out of its input
count, as Anthropic does, to add it back. The instrumentations checked do:
`openinference-instrumentation-anthropic` for Python (from 0.1.14, a
release before the first that reports cache counts) and for JavaScript
(from the release that added them), the Bedrock instrumentations for
Python and JavaScript, the LangChain instrumentation for Anthropic's
usage, and the LlamaIndex instrumentation.
So the prompt count is `inputTokens` as it is, and the cache counts are
copied. They are not copied when `inputTokens` comes from another
attribute: the `openinference-vercel` span processor puts the Vercel AI
SDK 5's `ai.usage.cachedInputTokens` in `cache_read`, next to the AI
SDK's own input count.

**OpenLLMetry's Anthropic instrumentation** reports Anthropic's own
`input_tokens`, which leave the cache reads and writes out, as
`gen_ai.usage.input_tokens`. Its cache counts use the names above. For
spans whose instrumentation scope is `@traceloop/instrumentation-anthropic`
at a version checked (0.23.0 to 0.27.0), `inputTokens` is
`gen_ai.usage.input_tokens` plus both cache counts, and
`gen_ai.usage.input_tokens` stays in the attributes as reported. Other
versions and other packages, OpenLLMetry's Python instrumentation
included, are taken as they are.

### Responses

**200 OK.** The batch was stored.

```json
{ "accepted": 3, "duplicates": 0 }
```

| Field | Meaning |
| --- | --- |
| `accepted` | Spans stored by this request |
| `duplicates` | Spans already stored by an earlier request. They are left unchanged: the first write wins |

**Retries are safe.** A span is identified by (project, `traceId`,
`spanId`), so sending the same batch again returns `accepted: 0` and
changes nothing. A span sent again with the same IDs but different content
is **not** updated.

**The write is atomic.** All new spans of the batch, and the summaries of
the traces they belong to, are stored in one transaction. Batches for the
same trace that arrive at the same time are serialized, so trace
summaries never miss a span.

**400 VALIDATION_ERROR.** At least one span is invalid, so nothing was
stored. `details` lists the problems, at most 100 of them; the message
counts all of them.

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Batch rejected, no spans were stored: 2 problem(s) in 2 span(s)",
    "details": [
      { "index": 0, "field": "kind", "message": "must be one of: agent, llm, tool, retrieval, function" },
      { "index": 2, "field": "error", "message": "is required when status is \"error\"" }
    ]
  }
}
```

- `index` is the span's position in `spans`.
- `field` is the field, or a path inside it.
- When the problem is the body itself, the response has a `message` and no
  `details`. For example: the body is not an object with a `spans` array,
  or the array has 0 or more than 1000 entries.

**Other responses:** `401`, `403`, `413`, `415`, `429` and `500` as in [Errors](#errors).

## GET /v1/traces

Lists the project's traces, newest first, optionally only those with a
given status, [score](#scores-of-a-trace) or name, from a given time, or with a text in one of their
spans.

### Query parameters

| Parameter | Rules |
| --- | --- |
| `limit` | Integer from 1 to 100. Default 20. Anything else, including a repeated parameter, is `400 VALIDATION_ERROR` |
| `cursor` | The `nextCursor` of the previous page, passed back unchanged. Omitted or empty means the first page. A cursor that does not decode is `400 VALIDATION_ERROR`; the server does not silently start over |
| `status` | `ok` or `error`: only traces with that [status](#trace-summary). Omitted or empty means any status. Anything else, including a repeated parameter, is `400 VALIDATION_ERROR` |
| `replayOf` | A trace ID: only the replays of that trace (see [`replayOf`](#trace-summary)). Omitted or empty means no filter. Anything else is `400 VALIDATION_ERROR` |
| `q` | Only traces whose `name` contains this text, ignoring case. Surrounding whitespace is ignored; omitted or blank means no filter. `%`, `_` and `\` are matched literally, not as wildcards. At most 200 characters. A repeated `q` or one containing U+0000 is `400 VALIDATION_ERROR` |
| `from`, `to` | Only traces whose `startTime` is `from` or later, and before `to`. [Timestamps](#timestamps) with an offset, as in a span (a `+` in a URL is written `%2B`). Omitted or empty means no limit on that side. Anything else is `400 VALIDATION_ERROR` |
| `score` | `good` or `bad`: only traces that are so by their [scores](#scores-of-a-trace). `none`: only those without a score. Omitted or empty means no filter. Anything else, including a repeated parameter, is `400 VALIDATION_ERROR` |
| `contains` | Only traces with this text in one of their spans: see [Searching the spans](#searching-the-spans). The rules are those of `q` |

**Filters:**

- `status` is the trace's status, which is the root span's. A run that
  recovered from a failed tool call is `ok`, so `status=error` does not
  list it; its `errorCount` still shows the failure.
- A trace whose root span has not arrived has no name yet, so `q` never
  matches it.
- A cursor belongs to the filters of the request that returned it. Send it
  with the same `status`, `q`, `replayOf`, `from`, `to`, `contains` and `score` (an equivalent `q`, differing only in
  surrounding whitespace, is the same); with any other filter it is
  `400 VALIDATION_ERROR`, because its position would skip or repeat
  traces in that list. Change filters by starting again without a cursor.
- Filters are checked while walking the newest-first index, so a filter
  that matches few traces of a large project reads more rows per page.

### Response

**200 OK.**

```json
{ "traces": [ <trace summary>, ... ], "nextCursor": "eyJ2IjoxLCJ0Ijoi..." }
```

- **Order:** `startTime` descending, then `traceId` descending.
- **Pagination** uses keysets, not offsets, so deep pages cost the same as
  the first. The cursor is opaque: do not build or parse it.
- **Last page:** `nextCursor` is `null`. A full last page also has a `null`
  `nextCursor`, so there is never an empty extra page.
- **Pages can shift.** A trace's `startTime` is the earliest start among
  the spans received so far.
  - If a late span starts earlier, the trace moves further down the list.
    A client paging through at that moment can see it twice or miss it.
  - Traces newer than the first page do not appear on later pages.

### Searching the spans

`contains` finds traces by what one of their spans says: its `name`,
`input`, `output`, `error`, `model` or `attributes`, ignoring case. JSON is
searched as text, as it is stored, with or without the backslashes in front
of quotes. Two things differ from the other filters:

- **Each trace has a `match`:** of the spans with the text, the one that
  ended first, which is where it came up. Of a span and its parent that
  ended in the same millisecond, that is the span.

  | Field | Type | Meaning |
  | --- | --- | --- |
  | `spanId`, `name`, `kind` | | The span |
  | `in` | string | `name`, `input`, `output`, `error`, `model` or `attributes` |
  | `text` | string | What it says around the text, on one line, cut to about 180 characters |

- **A page can come back early.** No index knows what the spans say, so the
  server reads them, newest trace first, for a second or two at most. If the
  page is not full by then, it answers with what it has, perhaps nothing,
  and `searchedBackTo` is the `startTime` of the last trace it read. Go on
  from there with `nextCursor`. The search is over when `nextCursor` is
  `null`. With `from` it ends sooner.

```json
{
  "traces": [
    {
      "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
      "...": "the rest of the trace summary",
      "match": {
        "spanId": "00f067aa0ba902b9",
        "name": "get_weather",
        "kind": "tool",
        "in": "error",
        "text": "{\"type\": \"TimeoutError\", \"message\": \"weather API timed out for Oslo\"}"
      }
    }
  ],
  "nextCursor": "eyJ2IjoyLCJ0Ijoi...",
  "searchedBackTo": "2026-01-01T09:30:00.000Z"
}
```

### Trace summary

Summaries are recomputed from all of the trace's stored spans whenever a
new span arrives, so they do not depend on arrival order. The three LLM
span counts are worked out from the spans when the trace is read, so
traces stored before them have them too.

| Field | Type | Meaning |
| --- | --- | --- |
| `traceId` | string | |
| `name` | string or null | The root span's `name`. `null` until a span without a parent arrives |
| `rootSpanId` | string or null | The root span's ID. If there are several roots, the first in span order wins (see [span nodes](#get-v1tracestraceid)), so it is also the first root of the tree |
| `status` | `"ok"` or `"error"` | The root span's `status`, so an agent that recovered from a failed tool call is `"ok"` and `errorCount` still shows the failure. Until a root arrives, `"error"` if any span received so far has status `"error"` |
| `startTime` | string | Earliest span `startTime` |
| `endTime` | string | Latest span `endTime`. This can be later than the root span's end |
| `durationMs` | integer | `endTime − startTime` |
| `spanCount` | integer | Spans stored |
| `errorCount` | integer | Spans with status `"error"` |
| `inputTokens` | number or null | Sum over the spans that [count](#usage-totals). `null` if none recorded it |
| `outputTokens` | number or null | Sum over the spans that [count](#usage-totals). `null` if none recorded it |
| `costUsd` | number or null | Sum over the spans that [count](#usage-totals). `null` if none recorded it |
| `costSource` | string or null | `"estimated"` if any counted span's cost is an estimate, else `"reported"` if any counted span has a cost, else `null` |
| `llmSpanCount` | integer | Spans of kind `"llm"` |
| `unpricedLlmSpanCount` | integer | LLM spans that `costUsd` leaves out: calls that were made (no `reincarn8.replay.mode`, or `"live"`) and report a token count, but have no cost. Those stored with estimation on have a [`costNote`](#cost-notes); this also counts those stored before cost notes or with estimation off. An LLM span with a span below it that reports tokens or a cost is not counted: its usage is a [total](#usage-totals) over the calls below it, whose own usage the totals count |
| `unpricedCostNote` | string or null | The [`costNote`](#cost-notes) most of those spans have, a tie going to the code that sorts first. `null` when none has one |
| `replayOf` | object or null | For a replay recorded by `r8.replay`: `{ "traceId", "spanId" }`, the trace it replays and the span it replays from, from its root span's [reserved attributes](#reserved-attributes). `spanId` is `null` for a full replay, which has no replay point and serves every recorded call. `null` otherwise, and until the root arrives |
| `score` | `"good"`, `"bad"` or null | What the trace's [scores](#scores-of-a-trace) come to. `null` without any |
| `updatedAt` | string | When a new span last arrived. Retries do not change it |

### Usage totals

Some sources report usage on an agent span as the sum of the model calls
under it as well as on each call: Microsoft Agent Framework's
`invoke_agent`, the AI SDK's `invoke_agent` (with `@ai-sdk/otel`) or
`ai.generateText` (its `ai.*` telemetry). Adding every span would count
each call twice. So a span's tokens count toward the totals unless a span
below it reports tokens, and its cost unless a span below it reports a
cost: the lowest usage on each path counts. Usage reported only on an
agent span, with nothing below it, still counts. Spans whose parent has
not arrived count by the same rule among the spans present, and the
totals come right once the rest of the trace arrives. Span nodes mark
usage left out this way with `tokensIncludeChildren` and
`costIncludesChildren`; the span keeps its own numbers.

## GET /v1/trends

How a project's runs went over a while: how many there were, how many
failed, what they cost and how long they took. **Trends** in the web UI
shows it.

| Query parameter | Meaning |
| --- | --- |
| `from` | Required. Counts the traces whose `startTime` is this or later. A [timestamp](#timestamps) with an offset (a `+` in a URL is written `%2B`) |
| `to` | And before this. Default: now |
| `by` | `day` (default), for at most 400 days, or `hour`, for at most 8 days |
| `timeZone` | Whose days and hours, such as `Asia/Kolkata`. Default: `UTC` |
| `name` | Only the traces with exactly this `name`. Omitted or empty means every trace |

Anything else in them is `400 VALIDATION_ERROR`.

**200 OK.**

```json
{
  "from": "2026-01-01T00:00:00.000Z",
  "to": "2026-01-08T00:00:00.000Z",
  "by": "day",
  "timeZone": "UTC",
  "name": null,
  "total": {
    "runs": 154,
    "failed": 15,
    "good": 61,
    "bad": 9,
    "costUsd": 2.84,
    "runsWithoutCost": 2,
    "inputTokens": 138600,
    "outputTokens": 12320,
    "medianMs": 5940,
    "p95Ms": 20100
  },
  "before": { "runs": 114, "...": "the same numbers" },
  "buckets": [{ "start": "2026-01-01T00:00:00.000Z", "runs": 22, "...": "the same numbers" }],
  "names": [{ "name": "support agent", "runs": 50, "...": "the same numbers" }],
  "nameCount": 4,
  "replays": 3
}
```

- **The numbers:** `failed` counts the traces whose `status` is `error`,
  which is the root span's. `good` and `bad` count those that are so by their
  [scores](#scores-of-a-trace); the rest have none. `costUsd` is `null` if none of the traces has a
  cost, and `runsWithoutCost` counts those with tokens and no cost, which it
  leaves out. Half the traces took `medianMs` or less, and 95 of 100 took
  `p95Ms` or less; both are `null` without traces.
- **`before`** is of the same length of time, right before `from`.
- **`buckets`** are the days or hours that have a trace, oldest first. The
  first can begin before `from`, which cuts it.
- **`names`** are the 20 names with the most traces, whatever `name` asks
  for, and `nameCount` is how many there are. A trace whose root span has
  not arrived has the name `null`.
- **`replays`** counts the replays in that time. No other number has them:
  they are tries at a fix, with most of their steps from a recording.

## Scores of a trace

Whether a run was good or bad, which its `status` does not say: an agent can
finish without an error and still give a wrong answer. A score comes from a
person, from a check in code, or from whoever used the agent. What they are for,
and how the SDKs send them: [SCORES.md](SCORES.md).

| Route | |
| --- | --- |
| `GET /v1/traces/{traceId}/scores` | The trace's scores |
| `POST /v1/traces/{traceId}/scores` | Gives it one, or changes the one it has of that name |
| `DELETE /v1/traces/{traceId}/scores/{name}` | Takes one back. One that the trace does not have is no error |

```json
{ "name": "right city", "good": false, "value": 0.2, "note": "It answered for Oslo, not Pune." }
```

| Field | Meaning |
| --- | --- |
| `name` | Required: what was looked at, in at most 80 characters, on one line. Use the same names for every trace |
| `good` | Required: `true` or `false` |
| `value` | A number behind it, on whatever scale you use. Left out or `null` for none |
| `note` | Why, in at most 2,000 characters. Left out or `null` for none |

Any other field is `400 VALIDATION_ERROR`. All three routes answer
**200 OK** with every score the trace has now:

```json
{
  "scores": [
    { "name": "review", "good": true, "value": null, "note": null, "by": "Asha", "at": "2026-01-15T09:31:00.120Z" },
    { "name": "right city", "good": false, "value": 0.2, "note": "It answered for Oslo, not Pune.", "by": null, "at": "2026-01-15T09:30:02.481Z" }
  ]
}
```

- **`by`** is the name of the person who gave it in the web UI. It is `null`
  for a score sent with an API key, and once that person's account is deleted.
- **What they come to** is the `score` of the [trace summary](#trace-summary).
  The score named `review`, which **Good** and **Bad** in the web UI give,
  decides. Without one, a single bad score makes the trace bad.
- **The trace has to be there.** A trace that the server does not have is
  `404 NOT_FOUND`, so send its spans first. Later spans leave the scores as
  they are.
- **A trace has at most 20 scores** besides its `review`. One more is
  `409 TOO_MANY_SCORES`.
- They count in what the workspace keeps, not as steps, and are deleted with
  their trace. A shared link to a run does not show them.

## POST /v1/test-runs

Records what a project's cassette tests came to when they ran, mostly in CI.
The [replay-tests action](TESTING.md#keep-the-results) sends it. **Tests** in
the web UI shows it.

```json
{
  "branch": "fix-refunds",
  "commit": "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
  "title": "Refund in pence (#12)",
  "url": "https://github.com/acme/agent/actions/runs/123456",
  "tests": [
    {
      "name": "refund",
      "status": "failed",
      "durationMs": 38,
      "calls": { "cached": 2, "live": 1, "blocked": 0 },
      "divergenceCount": 1,
      "failure": "input of refund: amount 10 became 12"
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `tests` | Required: 1 to 500 tests. Each needs a `name` and a `status`: `passed`, `failed` or `recorded` |
| `durationMs`, `calls`, `divergenceCount`, `failure` | Of each test, as in [its report](TESTING.md#reports-for-ci). Left out or `null` when not known |
| `branch`, `commit`, `title` | What the tests ran on |
| `url` | The CI job, an `http` or `https` address of at most 1,000 characters |

Any other field is ignored. Long texts are cut: names, branches and titles at
300 characters, a failure at 4,000, and all failures together at 60,000. The
body is at most 2 MB.

**201 Created**, with the new test run's id: `{ "id": "6f1c…" }`. A test run is
recorded each time it is sent: there is no retry key.

A workspace keeps about 5 MB of them, some 1,500 runs of 20 tests that pass.
After that the oldest go. They count towards no limit of the workspace. With `REINCARN8_RETENTION_DAYS`, they go with the
traces of their time.

## GET /v1/test-runs

The newest first.

| Query parameter | Meaning |
| --- | --- |
| `limit` | 1 to 100. Default: 20 |
| `before` | The id of a test run: only those older than it |

**200 OK.** `more` says whether there are older ones:

```json
{
  "testRuns": [
    {
      "id": "6f1c0d5e-8f0b-4c55-9d0e-2b7f3a1c9e11",
      "createdAt": "2026-01-15T09:30:00.120Z",
      "branch": "fix-refunds",
      "commit": "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
      "title": "Refund in pence (#12)",
      "url": "https://github.com/acme/agent/actions/runs/123456",
      "passed": 11,
      "failed": 1
    }
  ],
  "more": false
}
```

`GET /v1/test-runs/{id}` answers with one of them, with two more fields:
- **`tests`**, as they were sent, those that failed first;
- **`previous`**, the test run before it on the same branch, or else the last one before it in the project: its `id`,
  `createdAt`, `branch` and `commit`, and in `failed` the names of the tests that failed there. `null` for the first.

A test run of another project is `404 NOT_FOUND`, as one that does not exist.

## GET /v1/traces/{traceId}

Returns one trace with all of its spans, arranged as a tree.

**404 NOT_FOUND** in all of these cases, which all get the same response:

- `traceId` is malformed, which includes uppercase hex;
- the trace does not exist;
- the trace belongs to another project.

The API never confirms that a trace exists outside the caller's project.

### Response

**200 OK.**

```json
{ "trace": <trace summary>, "spans": [ <span node>, ... ], "orphans": [ <span node>, ... ], "signals": [ <signal>, ... ], "failureSpanId": <span id> | null, "recoveredSpanIds": [ <span id>, ... ] }
```

| Field | Meaning |
| --- | --- |
| `trace` | The [trace summary](#trace-summary) |
| `spans` | Root spans (no `parentSpanId`), each with its subtree |
| `orphans` | Spans whose parent has not arrived (yet), each with its subtree. Spans are never dropped: once the parent arrives, they move into the tree |
| `signals` | [Failure signals](#failure-signals): rule-based flags on the trace's spans, often empty. The same with and without `payloads=false` |
| `failureSpanId` | Where the run failed: its [failure point](#failure-point), past failed calls the run recovered from. `null` when no root span failed. The same with and without `payloads=false` |
| `recoveredSpanIds` | The failed spans the run recovered from (see [failure point](#failure-point)), in the order they started; often empty. The same with and without `payloads=false` |

**Span nodes:**

- A span node has every [span field](#span-fields) as stored. Optional
  fields come back as `null` when not set, except `input` and `output`,
  which are omitted when not recorded.
- It also has these fields:
  - `durationMs` (integer): `endTime − startTime`.
  - `costSource` (string or null): where `costUsd` came from.
    `"reported"`: the client sent it. `"estimated"`: the server worked
    it out from the model's list price when it stored the span (see
    [docs/COSTS.md](COSTS.md)). `null` when there is no cost. Set by the
    server only: a `costSource` in a request is ignored. Spans stored
    before cost estimates existed have none recorded, and a cost they have
    reads as `"reported"`.
  - `costNote` (string or null): why an LLM span that reports token
    counts has no cost, as one of the [cost notes](#cost-notes) below.
    `null` whenever the span has a cost, and for every span the server
    did not try to estimate: one that is not `"llm"`, reports a cost or
    no token counts, is a replay step that made no call
    (`reincarn8.replay.mode` `"cached"` or `"blocked"`), or arrived
    while estimation was off. Set by the server only, when it stores the
    span, like an estimate: a `costNote` in a request is ignored, and
    spans stored before cost notes existed have none.
  - `tokensIncludeChildren`, `costIncludesChildren` (booleans): the
    span reports tokens (a cost) and a span below it does too, so its
    numbers are a total over those spans and the trace's totals leave
    them out (see [usage totals](#usage-totals)). The span's own numbers
    are as recorded.
  - `children` (array of span nodes).
- Children, roots and orphans are each sorted by `startTime`, then
  `sequence` (spans without one come after those with one), then
  `spanId`.
- If a client sends parent links that form a cycle, the cycle is cut at
  its earliest span, which is listed under `orphans`.

**Size:** v1 returns the whole trace in one response, with no pagination
of spans inside a trace. Add `?payloads=false` for a response without
the prompts and responses, and fetch those one span at a time.

#### Failure signals

Cheap flags, computed by rules when the trace is read (no LLM, nothing
stored), that point at the spans worth reading first. Each is
`{ "kind": <string>, "spanIds": [ <span id>, ... ], "message": <string> }`:
`spanIds` lists the span to look at first first, and `message` is a
sentence for a person. The rules are conservative: a normal run, retries
included, raises none. Signals are ordered by when their first span
started.

| `kind` | When |
| --- | --- |
| `repeated_tool_call` | One tool called 3 or more times in a row under one parent with identical input, each call succeeding and starting after the one before it ended. A retry after a failure, and calls that overlap, do not count |
| `repeated_llm_call` | The same: an `llm` span's identical input sent 3 or more times in a row under one parent to the same model (a stuck loop). Calls with no model recorded compare by input alone; one input sent to different models in turn (an ensemble, a judge, a comparison) is not a loop |
| `provider_error` | `llm` spans that failed on the provider, not the agent: a rate limit (429), an overloaded provider (529), a 5xx, a timeout, a content filter or a refusal. Read from `error.type` (the provider SDKs' class names, such as `RateLimitError` and `OverloadedError`, module prefix ignored), else from `error.message`. Only failures the run did not recover from: a call followed by a later call under the same parent (a retry) is left out, as the [failure point](#failure-point) rule says. One signal per kind of failure, listing every such span; its message counts the recovered attempts of the same kind before them under the same parent ("…after 2 retries") |
| `turn_limit` | A run stopped by its framework's turn or step limit: `MaxTurnsExceeded` / `MaxTurnsExceededError` (OpenAI Agents SDK, "Max turns (N) exceeded"), `GraphRecursionError` (LangGraph, "Recursion limit of N reached"); a failed span whose `claude_agent.result_subtype` attribute is `error_max_turns` (a Claude Agent SDK run, as `traceClaudeAgent` / `trace_claude_agent` record it). The deepest span with the error comes first |
| `malformed_tool_arguments` | Tool-call arguments that should be JSON and are not: a text `arguments` in an `llm` span's output (OpenAI Chat, Responses, GenAI `tool_call` parts), or a `tool` span's text input that starts with `{` or `[`. Empty arguments, free-text tool input and truncated payloads are not flagged |

An input truncated by the SDK without the whole input's `sha256` is
never compared, since two different inputs could share a preview.

#### Failure point

Where a failed run failed, telling a failed call the run recovered from
(a retried 429, a tool error the model was shown) apart from one that
ended it. The SDKs' `findBreak` / `find_break` use the same rule, and
all three check the cases in `fixtures/contract/failure-point.json`.

- A failed span is **recovered** when a later span with the same parent
  (a higher `sequence`) started at or after it ended. When either span
  has no `sequence` (OTLP), the times alone decide. Otherwise it is
  **terminal**.
- From the failed root span that ended last (a span whose parent has not
  arrived counts as a root), go down through terminal failed children,
  taking the one that ended last (ties: the higher `sequence`). Where
  none remain, that span is the failure point: a call that ended the run,
  or the agent's own code when it failed after only recovered failures.

Times are compared in whole milliseconds, so a parallel call that started
in the millisecond a failed call ended, though before it ended, makes that
call read as recovered. A framework that catches an error, makes another
call, then raises the same error again makes the real failure read as
recovered too; the failure point is then its parent.

### Cost notes

Why an LLM span with token counts got no estimate. The server checks in
this order and gives the first that applies: what the span itself gets
wrong before what the price table lacks. A newer server may add codes:
read one you do not know as "no estimate". See [docs/COSTS.md](COSTS.md)
for the prices behind them.

| `costNote` | The span |
| --- | --- |
| `no_model` | Names no `model` |
| `no_token_count` | Has `inputTokens` or `outputTokens`, not both |
| `cache_count_invalid` | Has a `gen_ai.usage.cache_read.input_tokens` or `gen_ai.usage.cache_creation.input_tokens` that is not a whole number of tokens, 0 or more |
| `cache_exceeds_input` | Reports cache reads and writes that add up to more than `inputTokens`, which includes them |
| `unknown_model` | Names a model the price table has no entry for, with that provider. Also a model id two providers share, sent without a provider |
| `tier_invalid` | Has a `reincarn8.llm.service_tier` or `reincarn8.llm.speed` that is not text |
| `tier_unpriced` | Names a tier or speed the table has no prices for, for this model: for example Anthropic's Priority Tier, an unknown speed, or another tier at fast speed |
| `long_context_unpriced` | Has a prompt long enough for long-context prices the table does not have, for this model and tier |
| `cache_read_unpriced` | Read from the cache, and the table has no cache-read price for the model |
| `cache_write_unpriced` | Wrote to the cache, and the table has no cache-write price for the model |
| `too_large` | Would cost $1,000,000 or more, which `costUsd` cannot hold |

### payloads=false

| Parameter | Rules |
| --- | --- |
| `payloads` | `true` (the default) or `false`. Anything else, including an empty or repeated value, is `400 VALIDATION_ERROR` |

With `payloads=false`, the response has the same shape, summary, tree and
order, but every span node:

- leaves out `input`, `output` and `attributes`;
- keeps every other field, `error` included, so failures can be shown;
- adds these fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `hasInput` | boolean | `input` was recorded (possibly as `null`) |
| `hasOutput` | boolean | `output` was recorded (possibly as `null`) |
| `payloadBytes` | integer | Approximate size in bytes of the left-out `input`, `output` and `attributes` as JSON text. A hint, for example to warn before loading a huge payload; not an exact length |
| `replayMode` | string or null | The span's [`reincarn8.replay.mode`](#reserved-attributes) attribute, the one attribute kept, so a replay's served and blocked steps can be told from calls that were made: a string as is, any other value as its JSON text (a JSON `null` is `"null"`). `null` only without one |
| `unservable` | string or null | Why a replay could not serve this span's recorded result, as a clause: `it returned an iterator, whose values were not recorded`. `null` when it could. See below |

Outline nodes carry `tokensIncludeChildren` and `costIncludesChildren` too.

`unservable` is what the SDKs check before a replay: one that needs the
recorded result of a span with a reason is refused with `not_replayable`
([what can be replayed](REPLAY.md#what-can-be-replayed)). So a client can
say so beforehand, as the viewer's **Replay from here** does.

- Every kind of span can have a reason, but only the calls a replay has to
  serve get it refused: the `llm`, `tool` and `retrieval` spans before the
  replay point that are not inside another one it serves.
- A reason that names an SDK option names it as both SDKs spell it:
  `its output was cut by maxPayloadBytes / max_payload_bytes`. The other
  words are the SDKs' own. The text may change; do not parse it.
- The server does not read the outputs for it. A span whose output is a
  truncation marker gets its reason from `reincarn8.truncated_fields`, which
  both SDKs set. A client of your own that sends a marker must list
  `"output"` there too, or `unservable` is `null` and the SDK still refuses
  the replay.

The 404 rules are the same as without the parameter.

## GET /v1/traces/{traceId}/spans/{spanId}

Returns one span with every stored field, `input`, `output`, `error` and
`attributes` included. A viewer that loaded the trace with
`payloads=false` uses it for the span the user opens.

**404 NOT_FOUND** in all of these cases, which all get the same response:

- `traceId` or `spanId` is malformed, which includes uppercase hex;
- the trace has no span with that ID, even if another trace does;
- the span belongs to another project.

### Response

**200 OK.**

```json
{ "span": <span> }
```

The span has every [span field](#span-fields) as stored, plus
`durationMs`, with the same rules as a [span node](#get-v1tracestraceid):
`input` and `output` are omitted when not recorded. It has no
`children`.

A span whose `costSource` is `"estimated"` also has `costBreakdown`:
how the estimate was made, worked out from the prices the server has
when the span is read (see [COSTS.md](COSTS.md#in-the-api-and-the-viewer)).
Only this endpoint has it; every other span, and every other endpoint,
leaves it out.

| Field | Type | Meaning |
| --- | --- | --- |
| `costBreakdown` | object or null | `null` when the server's prices no longer give the stored `costUsd` exactly |
| `costBreakdownNote` | string | Only with `costBreakdown: null`: `"prices_changed"` |

The object:

| Field | Type | Meaning |
| --- | --- | --- |
| `costUsd` | number | The estimate, equal to the span's `costUsd` |
| `provider`, `model` | string | The price entry as matched, for example `"gemini"` for a span's `"gcp.gemini"` |
| `tier` | string or null | The tier or speed priced at (`"priority"`, `"fast"`); `null` for standard prices |
| `longContextFromInputTokens` | integer or null | The threshold of the long-context prices applied; `null` when they were not |
| `source` | string or null | The entry's `source`: a URL for the built-in prices, any text from a prices file. A client should link it only when it is an http(s) URL |
| `verifiedOn` | string or null | The entry's `verifiedOn`, `YYYY-MM-DD` |
| `lines` | array | One per part: `{ part, lifetime, tokens, usdPerMillion, usd }`. `part` is `"input"` (uncached), `"cache_read"`, `"cache_write"` or `"output"`; `lifetime` names a cache write's lifetime (`"5m"`, `"1h"`, `"30m"`, `"12h"`) when the estimate priced the writes apart, and is `null` otherwise. Input and output are always there, cache lines only with cache tokens. `usd` is `tokens × usdPerMillion / 1,000,000`, not rounded: the estimate is their exact sum rounded once to eight decimals |

## GET /v1/traces/{traceId}/cassette

The whole trace in the form the SDK replays from (`r8.replay`, see
[REPLAY.md](REPLAY.md)): every span with its payloads, in the order the spans
started. 404 in the same cases as [the trace](#get-v1tracestraceid).

### Response

**200 OK.**

```json
{
  "format": "reincarn8.cassette",
  "version": 1,
  "exportedAt": "2026-06-01T12:00:00.000Z",
  "trace": {
    "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
    "name": "weather-agent",
    "status": "ok",
    "startedAt": "2026-06-01T11:59:58.000Z",
    "endedAt": "2026-06-01T11:59:59.250Z",
    "durationMs": 1250,
    "spanCount": 5
  },
  "spans": [
    {
      "spanId": "00f067aa0ba902b7",
      "parentSpanId": null,
      "name": "weather-agent",
      "kind": "agent",
      "sequence": 0,
      "startTime": "2026-06-01T11:59:58.000Z",
      "endTime": "2026-06-01T11:59:59.250Z",
      "status": "ok",
      "input": { "question": "Do I need an umbrella in Oslo today?" },
      "output": { "answer": "..." },
      "attributes": {},
      "model": null,
      "provider": null,
      "usage": { "inputTokens": null, "outputTokens": null, "costUsd": null }
    }
  ]
}
```

- `spans` are ordered by `sequence`.
- `input` and `output` are omitted when not recorded, and `null` when
  recorded as null. `error` is present exactly when `status` is `error`.
- The cassette is read in one snapshot, with the same query as
  `GET /v1/traces/{traceId}`. Its size is bounded by what ingestion
  accepted; there is no separate limit.

**409** when the trace cannot be replayed:

| `code` | When |
| --- | --- |
| `trace_incomplete` | The root span has not arrived yet. Try again later |
| `not_replayable` | Some span has no `sequence` (sent by another client, or stored before sequences existed). `details` lists up to 20 of them as `{ "spanId": ... }` |

## GET /v1/diff

Compares two traces of the project span by span: `?base=<traceId>&head=<traceId>`,
both required. Usually the base is a recording and the head its replay, but
any two traces can be compared. Payloads are not returned; fetch the spans
of a row with [`GET /v1/traces/{traceId}/spans/{spanId}`](#get-v1tracestraceidspansspanid).

- **400** when `base` or `head` is missing or not a trace ID.
- **404 NOT_FOUND** when either trace is not in the key's project; the
  message names the first one missing.
- Both traces are read in one snapshot.

### Response

**200 OK.**

```json
{
  "relation": "replay",
  "base": <trace summary>,
  "head": <trace summary>,
  "summary": {
    "counts": { "same": 2, "changed": 1, "added": 0, "removed": 1, "cached": 1, "skipped": 0, "not_run": 0 },
    "totals": {
      "base":  { "durationMs": 141, "inputTokens": 166, "outputTokens": 39, "costUsd": 0.0000483, "costSource": "estimated" },
      "head":  { "durationMs": 89, "inputTokens": 104, "outputTokens": 21, "costUsd": 0.0000282, "costSource": "estimated" },
      "delta": { "durationMs": -52, "inputTokens": -62, "outputTokens": -18, "costUsd": -0.0000201, "costSource": "estimated" }
    },
    "saved": { "durationMs": 34, "inputTokens": 62, "outputTokens": 18, "costUsd": 0.0000201, "costSource": "estimated" },
    "firstDivergence": "e3fd5599e86b8596:4233595bd6bbeef6",
    "divergences": { "status": 1, "path": 1, "arguments": 0, "wording": 1 },
    "firstNonWordingDivergence": "e3fd5599e86b8596:4233595bd6bbeef6"
  },
  "rows": [ <row>, ... ]
}
```

**`relation`** is `"replay"` when the head's [`replayOf`](#trace-summary)
names the base, and `"unrelated"` otherwise. It decides how spans are
paired:

- **replay:** each head span with the recorded span it replayed
  (`reincarn8.replay.source_span_id`), the first claim winning;
- **unrelated:** by place in the tree: kind, name, and how many siblings of
  that kind and name came before it.

**`rows`** are in tree order (depth first, siblings by start). A head-only
row sits under its head parent; base-only rows sit among their siblings in
base order. Each row:

| Field | Meaning |
| --- | --- |
| `key` | `"<base span id>:<head span id>"`, with `-` for a missing side. Unique in the diff |
| `depth` | 0 for a root |
| `base`, `head` | The span on each side, or `null`: IDs, name, kind, status, times, `durationMs`, sequence, `error` (`{ type, message }` or null), model, provider, tokens, cost and `costSource`, `hasInput`, `hasOutput` and `replayMode` (`reincarn8.replay.mode`, or null) |
| `state` | See below |
| `changes` | For `changed`: which of `name`, `status`, `error`, `input`, `output`, `model` differ |
| `divergence` | For `changed`, `added` and `removed`: how much the difference matters, one of the [divergence classes](#divergence-classes). `null` for the other states |
| `deltas` | head − base of `durationMs`, `inputTokens`, `outputTokens` and `costUsd`; `null` where a side is missing or did not record it. `costSource` is `"estimated"` when either cost is an estimate |

| `state` | Meaning |
| --- | --- |
| `same` | Both sides, nothing in `changes` |
| `changed` | Both sides, something in `changes` |
| `cached` | The head span was served from the recording (`replayMode` `"cached"`). Not compared: it holds the recorded output |
| `added` | Only in the head |
| `removed` | Only in the base |
| `skipped` | Only in the base, under a `cached` row: never reached, because its parent was served |
| `not_run` | In a replay only: the run stopped before it. Only in the base and after the last row that has a head span (in row order), when the head's run ended in an error (its root arrived and failed: a replay stop or the agent's own crash; a run that succeeded with fewer calls took another path, and those rows stay `removed`); or a call the replay blocked (`replayMode` `"blocked"`, `ReplayDivergenceError` or `ReplayBlockedError`) with the recorded input. Not counted in `removed` and has no divergence class. Unmatched base spans between matched ones stay `removed` |

Input and output are compared by their JSON value (key order does not
count), and only when both sides recorded them; a model only when both
sides have one.

#### Divergence classes

Replays of LLM agents almost never match word for word, so each differing
row gets one class. When several apply, the first in this table wins.

| `divergence` | Meaning |
| --- | --- |
| `status` | One side `ok`, the other `error`; or both `error` with another `error.type`. A different message alone is `wording`: messages often hold ids and timestamps. In a replay, a call the replay blocked with another input is `arguments`, not `status`: the input is why it stopped. Its ancestors that failed with the same error type and message only carried that error up: still `changed`, with no class |
| `path` | The run went another way: a row only on one side (`added`, `removed`), another name or kind, or an `llm` span that now calls other tools, more or fewer of them, or none |
| `arguments` | The same step made with other parameters: a `tool` or `retrieval` span's input, the arguments of an `llm` span's tool calls, or another model |
| `wording` | The same step with other text: an `llm` span with the same model and tool calls (or none on both sides), a `tool` span with the same input and another output, both sides failing with another message, or an `agent` or `function` span whose payloads differ (its children say how) |

An `llm` span's tool calls are read from its output in the shapes the
viewer's transcript reads: OpenAI Chat `tool_calls` and `function_call`,
Anthropic `tool_use` blocks, OpenAI Responses `function_call` items and
OpenTelemetry GenAI `tool_call` parts. Their arguments are compared as
parsed JSON, so key order and whitespace do not count, and the calls as a
set, so parallel calls returned in another order are the same. A
truncated or unrecorded output has unknown calls: such a row is
`wording`, and a different path still shows in the tool rows under it.
The calls are read on the server only: a diff never carries payloads.

**`summary`:**

- `counts`: rows per state.
- `totals`: the two traces' durations and usage, and head − base. Each
  has a `costSource`, `"estimated"` when the cost counts an estimate.
  How many LLM calls each cost leaves out is in the `base` and `head`
  summaries' `unpricedLlmSpanCount`.
- `saved`: for a replay, what serving steps saved: the recorded duration of
  `cached` rows, and the recorded tokens and cost of `cached` and
  `skipped` rows, each `null` when none of them recorded it (a model with
  no price has tokens but no cost), with a `costSource` like the totals'.
  A recorded span's usage that is a total over the spans below it is left
  out, as in the totals. Each side's span in a row carries
  `tokensIncludeChildren` and `costIncludesChildren`.
  `null` for unrelated traces. A served
  span records no usage itself, so the head's totals are what the replay
  spent.
- `firstDivergence`: the key of the first row in tree order that is
  `changed`, `added` or `removed` with no such row below it, where the two
  runs first went apart; `null` when none is.
- `divergences`: rows per [divergence class](#divergence-classes).
- `firstNonWordingDivergence`: as `firstDivergence`, counting only rows
  whose class is not `wording`: where the runs first take another path,
  call a tool differently or fail differently. `null` when only wording
  differs.

## GET /v1/pricing

Says whether the server estimates costs, and from which prices. The
viewer shows the dates next to estimated costs.

**200 OK.**

```json
{ "estimating": true, "tableDate": "2026-12-23", "overridesTableDate": null }
```

| Field | Meaning |
| --- | --- |
| `estimating` | `false` when `REINCARN8_ESTIMATE_COSTS=false` |
| `tableDate` | When the built-in list prices were last checked (the latest entry's date), YYYY-MM-DD |
| `overridesTableDate` | The `tableDate` of the server's own prices file (`REINCARN8_PRICES_FILE`), or `null` |

See [docs/COSTS.md](COSTS.md).

## Example

The repository has a 3-span trace in
[`examples/trace.json`](../examples/trace.json): an agent span, its LLM
call, and a tool call made from that LLM call, which timed out.

```bash
curl -s -X POST http://127.0.0.1:4000/v1/spans \
  -H "Authorization: Bearer $REINCARN8_API_KEY" \
  -H "Content-Type: application/json" \
  --data-binary @examples/trace.json
```

```json
{"accepted":3,"duplicates":0}
```

Running the same command again returns `{"accepted":0,"duplicates":3}`.

```bash
curl -s http://127.0.0.1:4000/v1/traces/4bf92f3577b34da6a3ce929d0e0e4736 \
  -H "Authorization: Bearer $REINCARN8_API_KEY"
```

```json
{
  "trace": {
    "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
    "name": "weather-agent",
    "rootSpanId": "00f067aa0ba902b7",
    "status": "ok",
    "startTime": "2026-01-15T09:30:00.000Z",
    "endTime": "2026-01-15T09:30:07.250Z",
    "durationMs": 7250,
    "spanCount": 3,
    "errorCount": 1,
    "inputTokens": 412,
    "outputTokens": 38,
    "costUsd": 0.001806,
    "costSource": "reported",
    "llmSpanCount": 1,
    "unpricedLlmSpanCount": 0,
    "unpricedCostNote": null,
    "updatedAt": "2026-01-15T09:30:08.000Z",
    "replayOf": null
  },
  "spans": [
    {
      "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
      "spanId": "00f067aa0ba902b7",
      "parentSpanId": null,
      "name": "weather-agent",
      "kind": "agent",
      "status": "ok",
      "startTime": "2026-01-15T09:30:00.000Z",
      "endTime": "2026-01-15T09:30:07.250Z",
      "sequence": null,
      "error": null,
      "model": null,
      "provider": null,
      "inputTokens": null,
      "outputTokens": null,
      "costUsd": null,
      "costSource": null,
      "costNote": null,
      "attributes": {},
      "input": { "question": "Do I need an umbrella in Oslo today?" },
      "output": { "answer": "I couldn't reach the weather service, so I can't say for sure." },
      "tokensIncludeChildren": false,
      "costIncludesChildren": false,
      "durationMs": 7250,
      "children": [
        {
          "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
          "spanId": "00f067aa0ba902b8",
          "parentSpanId": "00f067aa0ba902b7",
          "name": "chat",
          "kind": "llm",
          "status": "ok",
          "startTime": "2026-01-15T09:30:00.120Z",
          "endTime": "2026-01-15T09:30:07.100Z",
          "sequence": null,
          "error": null,
          "model": "claude-sonnet-5-5",
          "provider": "anthropic",
          "inputTokens": 412,
          "outputTokens": 38,
          "costUsd": 0.001806,
          "costSource": "reported",
          "costNote": null,
          "attributes": { "gen_ai.request.temperature": 0.2 },
          "input": [{ "role": "user", "content": "Do I need an umbrella in Oslo today?" }],
          "output": [{ "role": "assistant", "content": "I couldn't reach the weather service, so I can't say for sure." }],
          "tokensIncludeChildren": false,
          "costIncludesChildren": false,
          "durationMs": 6980,
          "children": [
            {
              "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
              "spanId": "00f067aa0ba902b9",
              "parentSpanId": "00f067aa0ba902b8",
              "name": "get_weather",
              "kind": "tool",
              "status": "error",
              "startTime": "2026-01-15T09:30:01.000Z",
              "endTime": "2026-01-15T09:30:06.000Z",
              "sequence": null,
              "error": { "type": "TimeoutError", "message": "weather API timed out after 5000 ms" },
              "model": null,
              "provider": null,
              "inputTokens": null,
              "outputTokens": null,
              "costUsd": null,
              "costSource": null,
              "costNote": null,
              "attributes": {},
              "input": { "city": "Oslo" },
              "tokensIncludeChildren": false,
              "costIncludesChildren": false,
              "durationMs": 5000,
              "children": []
            }
          ]
        }
      ]
    }
  ],
  "orphans": [],
  "signals": [],
  "failureSpanId": null,
  "recoveredSpanIds": []
}
```

`updatedAt` is when the server last stored a span of the trace, so yours
shows the time you sent it. `sequence` is `null` because `examples/trace.json`
numbers no spans; the SDKs number every span they send.

The tool span has no `output` key because none was recorded. If the tool
had returned `null`, the span would have `"output": null`.
