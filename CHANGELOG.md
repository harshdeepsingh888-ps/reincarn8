# Changelog

User-visible changes to every part of this repository: the server, the web UI, the TypeScript SDK (with
`@reincarn8/cli` and the `replay-tests` GitHub Action), the Python SDK, and the examples and docs.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Nothing has been published
yet, so everything is under Unreleased; a release moves its entries into a section of its own (see
[docs/RELEASING.md](docs/RELEASING.md) and [python/RELEASING.md](python/RELEASING.md)).

## [Unreleased]

### Renamed from AgentTrace

The project was called AgentTrace and is now **Reincarn8**. Nothing had been published, so the old names are gone,
with no aliases. Every entry below uses the new names. (#33, #38)

| What | Before | Now |
| --- | --- | --- |
| npm packages | `@agenttrace/sdk`, `@agenttrace/cli` | `@reincarn8/sdk`, `@reincarn8/cli` |
| Python package and module | `agenttrace` | `reincarn8` |
| Commands | `agenttrace`, `python -m agenttrace` | `reincarn8`, `python -m reincarn8` |
| TypeScript names | `createAgentTrace`, `agentTraceMiddleware`, `AgentTrace*` types | `createReincarn8`, `reincarn8Middleware`, `Reincarn8*` types |
| Python names | `AgentTrace`, `agent_trace=`, `at=` (cassette tests), `agenttrace_cassette` | `Reincarn8`, `reincarn8=`, `reincarn8=`, `reincarn8_cassette` |
| Environment variables | `AGENTTRACE_*` | `REINCARN8_*` |
| Span attributes | `agenttrace.*` | `reincarn8.*` |
| Cassettes | format `agenttrace.cassette`, in `.agenttrace/` | format `reincarn8.cassette`, in `.reincarn8/` |
| Docker image, Compose project, volumes and databases | `agenttrace…` | `reincarn8…` |

API keys (`at_…`) and the `/v1` and `/otlp` paths are unchanged. The GitHub repository is now
`harshdeepsingh888-ps/reincarn8`; links to the old address redirect. (#39)

> **Note:** For a short time, unreleased builds used the name Obsyra. If you ran one, follow the same steps with that
> name: `OBSYRA_*` variables, `obsyra…` Docker volumes and databases, and `.obsyra/` cassettes are no longer used.
> Migration 010 renames the keys in stored spans.

If you ran it before the rename:

- **Settings:** rename the variables in your `.env` and your agents' environment. The old names are ignored.
- **Your own PostgreSQL keeps working,** with `DATABASE_URL` as it is. Migrations 009 and 010 rename the keys in
  stored spans, so recorded runs can still be replayed and compared. Each reads every span once, so the first start takes
  longer on a large database: 009 alone took 55 seconds for 200,000 spans (848 MB) when we measured it. Allow about
  twice that for both.
- **Docker Compose starts with an empty database,** because its volume has a new name. To keep the traces of a
  self-hosted server:
  1. Before you update, back up the old database and stop it:

     ```bash
     docker compose -f docker-compose.full.yml exec postgres pg_dump -U postgres -d agenttrace -Fc -f /tmp/reincarn8.dump
     docker compose -f docker-compose.full.yml cp postgres:/tmp/reincarn8.dump ./reincarn8.dump
     docker compose -f docker-compose.full.yml down
     ```

  2. Update, start the new version and restore the file ("Backups" in `docs/SELF_HOSTING.md`).
  3. Run `docker compose -f docker-compose.full.yml restart server`, which applies migrations 009 and 010.
- **The development database** (`docker-compose.yml`) also starts empty, and is now called `reincarn8`: change the end
  of `DATABASE_URL` to match.
- **The old volumes stay on disk** until you delete them, with everything in them:
  `docker volume rm agenttrace-selfhost_agenttrace-data` for self-hosting, and
  `docker volume rm agenttrace_agenttrace-pgdata` for development (it starts with the name of your clone's folder).
- **Cassette files** recorded before the rename have to be pulled or recorded again.
- **The web UI** asks for your key once more.

### Server

#### Added

- Per-project API keys, created with `npm run keys:create`. Every `/v1` route takes `Authorization: Bearer <key>`. (#1)
- `POST /v1/spans`: idempotent ingestion of 1–1000 spans per batch, all or nothing. (#1)
- `GET /v1/traces/:traceId`, both forms: `failureSpanId`, where the run failed, past failed calls it recovered from (null when it did not fail), and `recoveredSpanIds`, the failed spans it recovered from. The rule is the SDKs' failure point, checked against the same `fixtures/contract/failure-point.json`; spans with no `sequence` (OTLP) are ordered by time. See docs/INGESTION_API.md, "Failure point". (#85)
  - A 400 lists `{index, field, message}` for every problem; a retried batch returns `{accepted: 0, duplicates: n}`.
  - `INGEST_MAX_BODY_BYTES` (default 5 MiB, measured after decompression) limits the body; over it is a 413.
- `GET /v1/traces`, with keyset pagination and opaque cursors, and `GET /v1/traces/:traceId`, which returns the span tree plus orphans. Queries are scoped to the key's project: another project's trace and a malformed ID both get the same 404. (#1)
- A per-trace span `sequence` (migration 003). Spans are ordered by `(startTime, sequence, spanId)`, so siblings that start in the same millisecond come back in the order they started. (#2)
- `GET /v1/traces/:traceId?payloads=false` leaves out input, output and attributes and adds `hasInput`, `hasOutput` and `payloadBytes`; `GET /v1/traces/:traceId/spans/:spanId` returns one span in full. (#4)
- `GET /v1/traces` filters: `?status=ok|error` and `?q=` (case-insensitive "name contains"). A cursor used with a different filter is a 400. (#4)
- The server serves the built web UI at its root (`npm run build && npm start`, http://localhost:4000), and every response carries CSP `default-src 'self'`, `nosniff`, `Referrer-Policy: no-referrer` and `X-Frame-Options: DENY`. (#4)
- `GET /v1/traces/:traceId/cassette` returns a trace in the form the SDKs replay from, or 409 `trace_incomplete` / `not_replayable`. (#5)
- Replay lineage: a replay's trace summary has `replayOf`, and `GET /v1/traces?replayOf=<traceId>` lists the replays of a trace. (#5)
- `GET /v1/diff?base=&head=` aligns two traces span by span. Each row has a state (`same`, `changed`, `added`, `removed`, `cached`, `skipped`); the response also has totals, what a replay saved, and the first divergence. (#5)
- `GET /healthz`, a readiness check that pings PostgreSQL and answers 200 or 503. `/health` stays a liveness check that never touches the database; neither needs a key. (#8)
- Self-hosting: a Dockerfile (runs as the non-root user `node`), `docker-compose.full.yml` (publishes the server on 127.0.0.1 only) and `MIGRATE_ON_START`. `npm run keys:create` works inside the container. (#8, #9)
- `POST /otlp/v1/traces`: OTLP/HTTP JSON ingestion with Bearer auth, GenAI semantic conventions and Vercel AI SDK attribute mapping. (#8, #12)
  - Each span is validated on its own; rejected spans are reported in `partialSuccess` and the rest are stored. A full success answers `{}`.
  - Errors (400/401/413/415) are `google.rpc.Status`. OTLP traces cannot be replayed: their cassette request is a 409 `not_replayable`.
- `POST /otlp/v1/traces` also accepts protobuf (`http/protobuf`), which the official Python exporter and most other exporters send by default. The answers are then in protobuf too. (#36)
- Estimated costs: an `llm` span with a model and both token counts but no `costUsd` gets a cost from the built-in list-price table when it is stored, on `/v1/spans` and OTLP. (#17)
  - A reported cost always wins, `0` included. Served and blocked replay steps get no estimate.
  - Cache reads and writes are priced from `gen_ai.usage.cache_read.input_tokens` and `gen_ai.usage.cache_creation.input_tokens`; an unknown model or provider gives no estimate.
- `costSource` (`"reported"` or `"estimated"`) on spans, trace summaries, diff rows, totals, deltas and `saved` (migration 007). There is no backfill: existing rows with a cost read as `"reported"`. (#17)
- `GET /v1/pricing` returns `{ estimating, tableDate, overridesTableDate }`. (#17)
- `REINCARN8_PRICES_FILE` merges a prices file over the built-in table; `REINCARN8_ESTIMATE_COSTS=false` (or `0`) turns estimation off. See `docs/COSTS.md`. (#17)
- Cache writes are priced by lifetime when the span reports the split (Anthropic 5m/1h, OpenAI 30m/12h); otherwise every write pays the longest-lived write price. Prices files accept `cacheWriteShort`. (#20)
- Service tier and speed pricing from `reincarn8.llm.service_tier` and `reincarn8.llm.speed`: OpenAI `priority`/`fast`, `ultrafast` and `flex`, and Anthropic fast mode. A tier or speed with no price gives no estimate. Prices files accept `tiers`. (#20)
- Cache writes on OpenAI models before GPT-5.6 (gpt-5.5, gpt-5.4, gpt-4o and others) are priced at the input rate of the tier the call ran on, as OpenAI bills them. (#20)
- `costNote` on spans (migration 008): why an LLM span that reports token counts got no estimate, one of 11 codes (`no_model`, `no_token_count`, `cache_count_invalid`, `cache_exceeds_input`, `unknown_model`, `tier_invalid`, `tier_unpriced`, `long_context_unpriced`, `cache_read_unpriced`, `cache_write_unpriced`, `too_large`), checked in that order. Set by the server only; null when the span has a cost, for spans not estimated, and when estimation is off. No backfill. See [docs/INGESTION_API.md](docs/INGESTION_API.md#cost-notes). (#22)
- Trace summaries count the LLM calls their cost leaves out: `llmSpanCount`, `unpricedLlmSpanCount` (calls that were made, with token counts and no cost, including those stored before cost notes or with estimation off) and `unpricedCostNote`, the most common reason. Worked out when the trace is read, so older traces have them too, with no schema change. (#24)
- Span outlines (`?payloads=false`) carry `replayMode`, the span's `reincarn8.replay.mode` attribute, so a client can tell a replay's served step from a call that was made. (#26)
- `REINCARN8_RETENTION_DAYS` deletes traces, with their spans, that started more than that many days ago: a minute after the server starts and then hourly. Unset or `0` keeps everything; a bad value stops the server at startup. See `docs/SELF_HOSTING.md`. (#31)
- `npm run traces:prune -- --older-than <days> [--project <id>] [--dry-run]` deletes old traces once, or says what it would delete. (#31)
- `npm run keys:revoke -- --prefix at_XXXXXXXX` revokes an API key, given its first 11 characters. (#45)
- `HOST`: the address the server listens on. (#45)
- OTLP ingest maps OpenInference attributes, so spans from OpenInference instrumentations (LangChain and LangGraph, LlamaIndex, CrewAI, DSPy, the OpenAI and Anthropic SDKs and others) get their kind, model, provider, token counts, input and output with no Reincarn8 code. `gen_ai.*` and the AI SDK's `ai.*` attributes still come first; OpenInference is the last fallback. An LLM span's flattened `llm.input_messages` / `llm.output_messages` become a messages array the viewer shows as a transcript, and its cache counts are copied to the names cost estimation reads. See [docs/OTLP.md](docs/OTLP.md#openinference-instrumentations). (#52)
- OTLP ingest follows the OpenTelemetry GenAI semantic conventions v0.1.0. New `gen_ai.operation.name` values map to kinds (`realtime_inference` → `llm`, `invoke_workflow` → `agent`, `retrieval` and `search_memory` → `retrieval`; the rest → `function`). `gen_ai.system_instructions` becomes the first message of an input from `gen_ai.input.messages`. Messages, system instructions and tool definitions are read as structured values and as the JSON text sent before v0.1.0. The viewer shows GenAI `{ role, parts }` messages as a transcript, and an OTLP `llm` span that recorded no prompt or response links to the new [Capturing prompts and responses](docs/OTLP.md#capturing-prompts-and-responses) section. (#54)
- Failure signals: `GET /v1/traces/:traceId` returns `signals`, rule-based flags computed when the trace is read (no LLM, nothing stored): a tool or LLM call repeated in a loop, provider failures (rate limits, overload, 5xx, timeouts, content filters, refusals), a framework turn or recursion limit, and tool-call arguments that are not JSON. The trace page shows them as a Signals strip above the span tree; a chip selects its span. For a trace whose spans have no sequence numbers (an OTLP trace, or one from an older SDK or another client), the replay button now says plainly that it cannot be replayed and that recording with the Reincarn8 SDK makes replay possible. See [docs/INGESTION_API.md](docs/INGESTION_API.md#failure-signals). (#55)
- A noise-aware diff: `GET /v1/diff` classes each differing row as `status`, `path`, `arguments` or `wording`, compares an LLM call's tool calls as parsed JSON, and adds `summary.divergences` (rows per class) and `summary.firstNonWordingDivergence`; `firstDivergence` is unchanged. The diff page badges each row's class and has **Hide wording-only changes**, on by default and remembered, which mutes reworded rows and makes **Jump to first divergence** go to the first one that is not wording. See [docs/INGESTION_API.md](docs/INGESTION_API.md#divergence-classes). (#57)
- A first run without the terminal: when the database has never had an API key (not even a revoked one), the server makes one for the project `default` once it listens and prints it once, with a link (`/connect#key=…`) that opens the UI already connected. Servers starting at once make one key between them; restarts print nothing; `REINCARN8_FIRST_KEY=off` turns it off. The web UI saves a `#key=` link's key as the Connect form does and removes it from the address bar. `basic-agent` now prints the trace's viewer link before the command that fetches the JSON, and the Python examples print theirs before the replay command. `npm run keys:create` still makes more keys. (#53)
- The `turn_limit` signal also flags a Claude Agent SDK run that stopped at its turn limit: a failed span whose `claude_agent.result_subtype` attribute (set by `traceClaudeAgent` and `trace_claude_agent`) is `error_max_turns`, read from the attribute rather than the error's text, in the trace and in its outline. (#64)
- Cost estimates for Gemini: list prices for the Gemini API (`gemini`) and Vertex AI (`vertex_ai`) text models, from Google's own pricing pages, with the 200K-token long-context prices on every token of a longer request. OpenTelemetry's `gcp.gemini` and `gcp.vertex_ai` provider names match them. The price table's `tableDate` is now the latest check of any entry. See docs/COSTS.md. (#98, #100)
- `GET /v1/traces/{traceId}/spans/{spanId}` explains an estimated cost: `costBreakdown` gives the price entry matched, the tier, the long-context threshold applied, the entry's `source` and `verifiedOn`, and one line per part of the usage (`tokens × usdPerMillion`). It is worked out when the span is read, from the same prices the server estimates with, and sent only when they give exactly the stored `costUsd`; otherwise `costBreakdown` is `null` with `costBreakdownNote: "prices_changed"`. Only that endpoint has it. Also documented in COSTS.md's Limits: OTLP from Google's google-genai instrumentation leaves thinking tokens out of output, so a thinking model's estimate is low. (#102)

#### Changed

- A trace's `status` is its root span's status, so an agent that recovered from a failed tool call is `ok`, while `errorCount` still shows the failure. Until the root arrives, the status is `error` if any span received so far failed. (#1)
- **The server listens on `127.0.0.1` by default** when run from source. It used to accept connections from the whole network. Set `HOST=0.0.0.0` to get that back. The Docker image sets it already. (#45)
- Every `/v1` and `/otlp` response has `Cache-Control: no-store`, so browsers and proxies keep no copy of your traces. (#45)
- The legacy DAG executor and the `/runs` API are removed. `/runs` now answers with a JSON 404. (#5)
- Span payloads are stored as `json`, not `jsonb` (migration 006), so a value served in a replay keeps its key order. Rows stored before keep JSONB's order. (#5)
- OTLP: a `tool` span whose name does not contain its tool's name (`gen_ai.tool.name`, else the AI SDK's `ai.toolCall.name`) gets it appended, so tool calls can be told apart: CrewAI's `call tool` is stored as `call tool get_weather`, the AI SDK's `ai.toolCall` as `ai.toolCall weather`. The name it was sent with is kept in `reincarn8.otlp.span_name`. Names that have the tool's name already (Mastra's and Pydantic AI's `execute_tool get_weather`) and other kinds are unchanged. Stored spans are not migrated, so a diff between a trace ingested before and one ingested after shows those tool rows as changed. (#79)
- OTLP: a `tool` span's tool name (see #79) also comes from OpenInference's and OpenLLMetry's `tool.name`, after `gen_ai.tool.name` and `ai.toolCall.name`, so smolagents' `SimpleTool` spans are stored as `SimpleTool get_weather`. (#83)
  - The migration rewrites the `spans` table under an exclusive lock: on a large existing table, plan for downtime.
- Span input, output and attributes may nest at most 128 levels, and a span may have at most 256 attributes; past either limit `/v1/spans` answers 400 naming the field, and OTLP rejects only that span. (#9, #12)
- Every setting (`REINCARN8_PRICES_FILE`, `REINCARN8_ESTIMATE_COSTS`, `PORT`, `INGEST_MAX_BODY_BYTES`) is checked before `MIGRATE_ON_START` runs. A bad value prints one line, `Reincarn8 did not start: …`, and exits 1. (#17)
- OTLP spans from `@traceloop/instrumentation-anthropic` 0.23.0–0.27.0 get `inputTokens` = `gen_ai.usage.input_tokens` + cache read + cache write, since that package reports Anthropic's count without the cache. (#20)
- The server turns PostgreSQL's JIT off for its own connections. Its queries are short, and compiling the trace list's query took 350-400 ms per request for large traces. (#123)

#### Fixed

- Deeply nested JSON in a span (for example 100,000 nested arrays) caused a 500 on `/v1/spans` and OTLP; it is now a 400. (#9)
- OTLP spans that name their cache counts or served tier differently were priced as if every prompt token were uncached input. OTLP ingest now copies these to the canonical names when the canonical one is absent (`/v1/spans` stays canonical-only): (#20)
- `provider_error` flagged every failed LLM call, so a run that retried a 429 and succeeded was told "a provider failure", against the signals' own rule that a normal run, retries included, raises nothing. It now counts only calls the run did not recover from (no later call under the same parent started after it ended), and says how many recovered attempts of the same kind came before them ("…after 2 retries"). (#85)
  - `gen_ai.usage.cache_write.input_tokens` and `ai.usage.inputTokenDetails.cacheWriteTokens` → `gen_ai.usage.cache_creation.input_tokens`;
  - `ai.usage.inputTokenDetails.cacheReadTokens` → `gen_ai.usage.cache_read.input_tokens`;
  - `openai.response.service_tier` and `gen_ai.openai.response.service_tier` → `reincarn8.llm.service_tier`.
- The server keeps running when PostgreSQL restarts. It used to exit as soon as a connection closed; now it logs the lost connection and opens a new one, and only requests in progress fail. (#32)
- A corrupt or cut-short compressed body caused a 500 on `/v1/spans` and OTLP; it is now a 400. (#37)
- An OTLP export with far more than 1000 spans held up the whole server for seconds before its 400. The spans are now counted before they are converted. (#37)
- When its port was already in use, the server said it was listening and then exited with code 0. It now says that the port is in use and exits with code 1. (#40)
- **Security:** a client with a valid API key could crash the server with one malformed gzip body on `/v1/spans` or `/otlp/v1/traces`. `body-parser` is updated to 2.4.0 ([GHSA-27r3-jxmh-p828](https://github.com/advisories/GHSA-27r3-jxmh-p828)). (#44)
- Invalid percent-encoding in a path, such as `/v1/traces/%ff`, caused a 500; it is now a 400. (#44)
- A browser that opens the server before the web UI is built gets a page saying so ("Run `npm run build` in the repository, then restart the server."), not a JSON 404; the startup hint says to restart too. The first-key hint names the real migration script, `npm run db:migrate`. (#108)
- Trace token and cost totals count each model call once when a source also reports, on an agent span, the sum of the calls under it (Microsoft Agent Framework's and the AI SDK's `invoke_agent`, the AI SDK's `ai.generateText`), which counted them twice. A span's tokens count unless a span below it reports tokens, and its cost unless one below reports a cost; usage reported only on an agent span still counts. Replay savings in the diff follow the same rule, and span nodes and diff rows carry `tokensIncludeChildren` and `costIncludesChildren`. (#118)
- A trace's count of unpriced LLM calls leaves out an LLM span whose usage is a total over the calls below it, such as an agent's invoke span with a model the price table does not know. (#123)

### Web UI

#### Added

- The trace viewer (`packages/web`): a Connect page that checks the API key and explains a 401, an unreachable server or a URL that is not Reincarn8, and a trace list with status and name filters in the URL, Load more, and a Live toggle that polls every 3 s. (#4)
- Trace detail: "Jump to first error", a virtualized span tree and waterfall (an ARIA tree with keyboard navigation and an orphans section), and a span panel with the error and stack, attributes, input and output. (#4)
- LLM inputs and outputs read as transcripts for OpenAI Chat Completions, Anthropic Messages and OpenAI Responses, with Raw JSON a click away. Payloads are always rendered as text. (#4)
- The API key is kept in `localStorage` and sent only in the `Authorization` header; Disconnect or any 401 removes it. (#4)
- **Replay from here** on every span: a dialog with a ready-to-run `r8.replay` snippet and how many steps would be served. A replay shows a banner linking to its source, and a source lists its replays. (#5)
- A `/diff` page comparing two traces: an aligned span tree, a side-by-side payload diff, and **Jump to first divergence**. (#5)
- Estimated costs are marked `≈` in the trace list, trace stats, span panel, diff totals, diff row panel, the diff's saved sentence and the replay dialog, with a tooltip giving the price date. (#17)
- The span panel says why a span has no estimate ("no list price for the priority tier"), and next to an estimate the tier or speed it was priced at ("≈$0.012 · fast") and the cache writes by lifetime ("writes: 600 × 5m, 400 × 1h"). (#22)
- The trace header says how many LLM calls its cost leaves out ("≈$0.55 · 3 of 27 LLM calls unpriced") and the trace list shows "· 3 unpriced", both with the most common reason on hover. (#24)
- The span tree marks each LLM call the trace's cost leaves out with a muted "no $", its reason on hover and in the row's accessible name, and clicking the header's "· 3 of 27 LLM calls unpriced" selects the first of them in tree order. (#26)
- On the diff page, each side's cost total says how many LLM calls it leaves out ("≈$0.42 · 2 unpriced", the reason on hover), and a replay's saving adds "The totals leave out 3 LLM calls with no price (2 in base, 1 in head)." (#28)
- **Make this a test** on the trace page and on the diff page's head trace: a panel with the `pull` command that writes the trace into your repository as a cassette, and a test file for TypeScript (`cassetteTest`) and Python (the pytest fixture) that replays it offline and checks its outcome. The command writes the cassette where the test reads it. For a failed run the panel explains the loop instead: fix, replay from the failed step, make the test from that replay. Traces the server can't give as a cassette (OTLP, or no root yet) get the button disabled, with the reason as its tooltip. The testing helpers gain outcome checks for this: `expect` with `outputEquals`, `outputMatches`, `toolCalled`, `toolNotCalled` and `satisfies` in TypeScript, and the same in Python (`expect=` with `output_equals` and the rest). With `expect`, the exact output check is off; divergences still fail. See [docs/TESTING.md](docs/TESTING.md#turn-a-failed-run-into-a-test). (#56)
- **How this was estimated** under an estimated cost in the span panel: one line per part of the usage (tokens × the price table's own rate = dollars: uncached input, cache reads, cache writes by lifetime, output), the total as stored, the price entry the span matched, the prices applied (standard, a tier or speed, long-context prices and their threshold), and the entry's source, linked only when it is an http(s) URL, with the date it was checked. When the server's prices no longer give the stored estimate, the panel says the prices have changed instead. See docs/COSTS.md. (#102)

#### Changed

- Costs are shown down to $0.00000001 (the floor was $0.000001). (#17)
- A replay whose source trace is gone says that it may have been deleted. (#31)
- Trace detail: on a run that finished with failed spans along the way (all recovered), the jump button is neutral, not red, and reads **Jump to first failed span**; it selects the earliest failed span by start time, then sequence. A failed run keeps **Jump to failure**, and a trace with no failed span shows no jump. The span panel of a failed span the run recovered from shows the tree's amber **↻ recovered** marker beside its Error pill. (#90)
- Usage that is a total over the spans below (an agent span summing its model calls) is marked Σ in the span panel and the diff, and the replay dialog counts it once. (#118)
- The trace detail and diff pages load on first visit, in their own chunks: the first page loads about 396 kB of JavaScript instead of 515 kB. A page that can no longer be loaded, because the server was upgraded while the tab was open, asks for a reload instead of showing an error. (#120)

#### Fixed

- **Replay from here** gave TypeScript code that did not parse as pasted (`() => /* call your agent's entry point */,`). It now calls `runAgent()` under a TODO line, as the Python code and the cassette test do. (#116)
- **Make this a test** makes tests that pass. Its output check now applies only to text the run returned: `outputMatches` of the first line, and never `outputEquals` of a whole value, which can hold a trace id that changes every run. A run whose output was set with `setOutput` gets `compareOutput: true` in TypeScript and a `satisfies` stub instead. The Python test makes a `Reincarn8(enabled=False)` and passes it to the fixture: before, pytest failed with "cassette_test needs a Reincarn8". The pull command runs the CLI from a clone of Reincarn8 (`node <reincarn8>/packages/cli/bin/reincarn8.js pull`), and the dialog says how to get the CLI and the Python package while they are not on npm or PyPI. (#104)
- Connect no longer blames CORS when the served viewer is pointed at another server; it says the CSP blocks it. (#4)
- The replay dialog no longer shows "$0" when a served step recorded no cost. (#6)
- The replay dialog's code snippet fits without a horizontal scroll. (#6)
- The diff page's span-pair panel wraps text at word boundaries: an identifier such as `WeatherTimeoutError:` moves to the next line whole, or splits only at its own boundaries, instead of mid-word. (#18)
- On the trace list, a status clicked right after a search no longer drops the search. (#34)
- Trace detail: in a failed run, **Jump to failure** goes to the server's failure point instead of the first failed span, which could be a call the run recovered from (a retried 429, a tool error the model was shown). A run that finished keeps **Jump to first error**. A failed span the run recovered from is amber with a visible **↻ recovered** label and a "Failed, then the run continued" tooltip, not red. (#85)
- The empty trace list suggested `REINCARN8_BASE_URL=http://localhost:4000` when the viewer was opened at localhost; it now gives `127.0.0.1`, as Python on Windows tries `::1` first. (#105)
- The SDK snippet on the empty trace list runs in an `async main()`: its top-level `await` failed in a `.ts` file of a default CommonJS project. (#108)

### TypeScript SDK, CLI and GitHub Action

#### Added

- `@reincarn8/sdk`: `createReincarn8`, `r8.trace`, `r8.span`, `r8.wrap`, span handles (`setAttributes`, `setModel`, `setUsage`, `setOutput`) and `flush` / `shutdown` / `stats`, with background export (batched, gzip, retries) configured from `REINCARN8_API_KEY` and `REINCARN8_BASE_URL`. (#2)
- `wrapOpenAI` and `wrapAnthropic` trace `chat.completions.create` and `messages.create`, streams included; an abandoned stream is marked `reincarn8.stream.incomplete`. (#2)
- `wrapOpenAI` also traces `responses.create`, and `wrapAnthropic` traces `beta.messages.create`, `messages.stream()`, `beta.messages.stream()` and the beta tool runner without `stream: true`. (#3)
- `r8.replay` from a span: recorded `llm`, `tool` and `retrieval` calls before the replay point are served from the recording (OpenAI Chat Completions, Responses and Anthropic Messages, streaming included). (#5)
  - Inputs are matched by a canonical hash and every divergence is reported; after the point, a tool with a new input is blocked unless listed in `liveTools`.
  - Replay mode can throw `ReplaySetupError`, `ReplayDivergenceError` and `ReplayBlockedError`.
- Full replay: `r8.replay` without `fromSpanId`. (#6)
- `r8.record(fn)` returns a run as a cassette, in memory and with no API key. (#6)
- `reincarn8Middleware()` and `traceTools()` for the Vercel AI SDK (ai 7). See [docs/AI_SDK.md](docs/AI_SDK.md). (#6)
- `@reincarn8/sdk/testing`: `cassetteTest`, `loadCassette`, `saveCassette` and `CassetteTestError`, which turn traces into tests. See [docs/TESTING.md](docs/TESTING.md). (#6)
- Every `ReplayDivergence` has a `region`: `"before"`, `"point"` or `"after"`. (#6)
- `@reincarn8/cli`, a new package with the bin `reincarn8` and no dependencies: (#6)
  - `reincarn8 pull <traceId>` downloads a cassette;
  - `reincarn8 inspect <file>` prints its span tree.
- `actions/replay-tests`, a GitHub Action that runs cassette tests with `REINCARN8_RECORD=none`, writes a job summary and uploads the reports. (#6)
- `@reincarn8/sdk` and `@reincarn8/cli` are MIT licensed. (#6)
- OpenAI cached prompt tokens are recorded as `gen_ai.usage.cache_read.input_tokens` (Chat Completions, streamed or not, and the Responses API), and the AI SDK integration records `gen_ai.usage.cache_read.input_tokens` and `gen_ai.usage.cache_creation.input_tokens`. A served call returns the recorded counts to the application. (#16)
- The OpenAI and Anthropic wrappers record how a call was served: (#19)
  - `gen_ai.usage.cache_creation.input_tokens`, now also for OpenAI;
  - `openai.usage.cache_creation.ttl_30m_input_tokens` / `ttl_12h_input_tokens` and `anthropic.usage.cache_creation.ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens`;
  - `reincarn8.llm.service_tier` (the tier the response reports, never `"auto"`) and `reincarn8.llm.speed` (Anthropic).
- `r8.findBreak({ sourceTraceId, run, ... })` finds where a failed run broke: it replays the trace with the fixed agent from the latest step before the failure back toward the start (or by bisecting) and reports the latest step from which the run succeeds and passes `expect`, with each attempt's status, blocked tools, and tokens and cost, and the successful replay's trace. Tools run live only when `liveTools` allows them; at most `maxAttempts` replays (default 8). See [docs/REPLAY.md](docs/REPLAY.md#find-where-it-broke). (#58)
- The Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`): `traceClaudeAgent(messages, { name, input, reincarn8 })` records a run from the messages `query()` streams, passing each through unchanged: an `agent` span with the SDK's cost, turns and session as `claude_agent.*` attributes, an `llm` span per model message with tokens and cache counts, a `tool` span per tool call (its output what the model was shown), and subagents under the `Agent` tool span that started them. Recording only, with no dependency on the SDK; inside `r8.replay` or `cassetteTest` it throws `ClaudeAgentReplayError`. The Python SDK's `trace_claude_agent` (#61) is the same. (#62)
- The OpenAI Agents SDK (`@openai/agents`): `traceToolExecute(name, execute, { reincarn8 })` records a tool's `execute` as a `tool` span with only its first argument, the parsed input, as the span's input; the run context and call details pass through unrecorded, so replays match. In a replay a tool before the replay point is served, and after it runs only if it is in `liveTools`. It fits any framework that calls `execute(input, ...context)`, and the AI SDK's `traceTools` now shares its implementation. With `wrapOpenAI` on the client the Agents SDK uses, its model calls record and replay; a test makes `OpenAIResponsesModel` 0.25.0's exact calls, streamed and not, on a wrapped client. The SDK README's new "OpenAI Agents SDK" section covers setup, what does not replay (the WebSocket transport, Realtime and voice, hosted tools), and that the Agents SDK's `Runner` itself has not yet been run against it. (#65)
- The SDK README has a new "LangChain.js and LangGraph.js" section: `ChatAnthropic` with `createClient: (options) => wrapAnthropic(new Anthropic(options), { reincarn8: r8 })`, tools built as `tool(traceToolExecute(name, fn), fields)` so only the parsed input is recorded, `ToolNode`'s default `handleToolErrors: true` (a refused tool goes back to the model as a tool message; `false` fails the run), replaying with a `MemorySaver` or a fresh `thread_id`, interrupts, the same-input rule, and that `ChatOpenAI` is not supported yet. Checked end to end against `@langchain/core` 1.5.7, `@langchain/anthropic` 1.6.12 and `@langchain/langgraph` 1.8.2. (#69)
- Mastra agents record and replay: `reincarn8Middleware()` leaves Mastra's `providerOptions.mastra` metadata (a timestamp that changes on every run) out of the input it records and compares, so a Mastra model call replays; the model still receives it. Replay errors also carry `isRetryable: false` (non-enumerable), so Mastra's model-call retries, and anything else that reads that flag, do not retry them and run the call live. See [docs/MASTRA.md](docs/MASTRA.md), which also covers sending Mastra's traces over OTLP with no code. (#73)

#### Changed

- The SDK and the CLI use the server at `http://127.0.0.1:4000` by default, not `http://localhost:4000`, like the Python SDK. `localhost` can resolve to `::1` first, and the server listens on IPv4 only by default. (#47)
- `ReplayOptions.fromSpanId` is optional. Leaving it out replays the whole run. (#6)
  - **Type change:** `ReplayResult.fromSpanId` is now `string | null`, and `ReplayResult.reachedReplayPoint` is `boolean | null`. Both are `null` for a full replay.
  - Code that reads either field as a non-null value needs a check.
- A wrapped LLM call's span ends when the caller reads the result (`await` or `.withResponse()`), not when the response arrives; a call whose result is never read sends no span. (#3)
- An error span whose error has the inherited `name` `"Error"` records the error's class name instead. (#3)
- A payload over `maxPayloadBytes` records a `sha256` of the whole value in its truncation marker (for values up to 8 × `maxPayloadBytes`), and a span whose output was set with `span.setOutput()` records `reincarn8.output.source: "set_output"`. (#5)
- A streamed Anthropic tool call's input JSON is replayed as the exact text the model sent. (#6)
- When the span queue is full, the oldest queued span is dropped to make room for the new one (it was the new one). (#9)
- A full queue is reported as `queue_full` once each time it fills, to every logger, and again only after a flush leaves it below `maxQueueSize`. A custom `logger` got a call for every dropped span: 49,800 calls when 30,000 traces met a server that was down. `stats().droppedSpans` still counts each one. (#12)
- At exit, with the server unreachable, the process no longer waits for every batch's retries: the `beforeExit` flush tries once, then drops and counts the queued spans, with one warning. A process with 2,000 spans queued took 27 s to exit; it now exits within a few seconds. (#9)
- A span exports at most 224 of its own attributes, the first ones set. It records how many it left out in `reincarn8.dropped_attributes`, since the server takes 256 keys per span. (#9)
- Binary data is recorded as `"[Binary N bytes sha256:<64 hex>]"`, with the SHA-256 of its bytes, in both the TypeScript and the Python SDK. Before, two different binaries of the same length were recorded alike (`"[Binary N bytes]"`), so their inputs hashed equal and a replay could serve the wrong call. (#10)
  - Recordings with the old marker still replay without `input_mismatch`: their binaries are compared by length only. See [docs/REPLAY.md](docs/REPLAY.md).
  - Inputs with binary data now hash differently, so a span's input hash differs from one recorded before.
- A replayed openai or anthropic call that failed live rejects with the wrapped client's own error class (by the recorded type name, else `APIError.generate` for the recorded status), with the recorded message, stack and status, so `instanceof RateLimitError` and framework fallbacks take the path they took live. `instanceof OpenAI.APIError` / `Anthropic.APIError` now match a served error. `isReplayedError(error)` is new: true for any error a replay raised again. Without a class to rebuild, the replay throws the plain `Error` as before. (#93)
- `npm test` checks that every workspace whose test script names its test files names all of them (`scripts/test-wiring.test.mjs`, run by `test:actions`), so a new test file left out of a script fails CI instead of never running. It replaces the SDK-only check. (#95)

#### Fixed

- A CommonJS project that loads the SDK from both an ESM script (`.mts`) and its CommonJS code no longer records and replays nothing. The two builds now share one recorder (on `globalThis`), so a replay started from one serves the calls a client wrapped by the other made; before, they were neither recorded nor served, with no warning. Two different SDK versions in one process print one warning. (#106)
- `cassetteTest` no longer hides an error the run threw. When the replay also diverged, the test said only what the run did not call and to record the cassette again. Now the failure starts with `the run threw TypeError: client is undefined` (also the report's `failure`), the error is the `CassetteTestError`'s `cause`, the divergences it led to follow, and there is no advice to record again. A divergence the replay raised is reported as before. (#103)
- A wrapped client broke `.asResponse()` followed by `response.json()`, and OpenAI's `chat.completions.parse()` and `responses.parse()` (`Body is unusable`); `responses.stream()` sent no span. (#3)
- An OpenAI stream split with `tee()` lost its span. (#3)
- In a streamed Anthropic response, a `message_delta` that carried `input_tokens` erased the earlier cache-creation count when it sent `cache_creation_input_tokens` as `null`. (#19)
- `npx reincarn8` failed in a clone, even after `npm run build`, because npm does not link a command whose file is missing at install. The command is now a committed file that loads the built CLI. (#30)
- Error messages from `r8.replay` and `r8.record` called them `at.replay` and `at.record`, the name before the rename. (#43)
- LangChain.js retried replay errors: its default `AsyncCaller`, which every `ChatAnthropic` call goes through, retries an error with no non-retryable status six times with backoff, so a replay diverging at a model call took minutes and, each retry meeting the next recorded call, ended with the wrong error. `ReplayDivergenceError`, `ReplayBlockedError` and `ReplaySetupError` now carry LangChain's `Symbol.for("langchain.errors.retryable")` set to `false`, non-enumerable, which `@langchain/core` 1.3.0 and newer honour by rethrowing at once. (#69)
- `r8.findBreak` missed every step when the agent's own code threw in a span that had made calls, such as the root: it cut the candidates off at the failed span's start, before its own calls, and replayed from it with every call live. The steps inside the failed span are now candidates, and the failed span itself is replayed in full (`fullReplay`), every recorded call served and only the fixed code live. See [docs/REPLAY.md](docs/REPLAY.md#find-where-it-broke). (#71)
- A served failed call lost its HTTP status: the recorded error kept only its type, message and stack, so a retry policy that reads the status (LangChain.js's, a client's) retried a served 400 it never retried live, and the replay diverged. A failed call's integer `status` (100 to 599, as openai's and anthropic's `APIError` carry it) is now recorded on the span's `error`, kept by the server and the cassette, and set again on the replayed error; older cassettes behave as before. Spans ingested over OTLP carry no status. The Python SDK records `status_code` (or `status`) and sets both on the `RecordedCallError`. (#72)
- A copy of a wrapped client, from `withOptions()` (TypeScript) or `with_options()` / `copy()` (Python), was not wrapped: a copy builds its resources afresh, so its calls were neither recorded nor served, and a full replay called the API live. Pydantic AI sends every request through such a copy when its model settings set `max_retries`, so those runs recorded no `llm` span. `wrapOpenAI` / `wrapAnthropic` and `wrap_openai` / `wrap_anthropic` now wrap the copies, and their copies, with the same options. (#75)
- After a replay throws a `ReplayDivergenceError`, every later model, tool or retrieval call in it throws one too, with the first divergence and a message that says the call was not run; the call is not run, served or matched, and its span is `blocked` with `reincarn8.replay.blocked_reason` `after_divergence`. Before, a retry of the diverged call (CrewAI's task retry, or the user's) was matched to the next recorded call, could start the replay point and run live from there, and the replay reported success. `agent` and `function` spans still run; a `ReplayBlockedError` is not sticky. (#76)
- `findBreak`: the run failed at its failure point, not at the first failed span. A failed call the run recovered from (a retried 429, a tool error the model was shown, Pydantic AI's Anthropic client-side refusal followed by a stream) no longer counts: before, every candidate after it was left out, so the search could not reach the real break. A failed span is recovered when a later span with the same parent started at or after it ended; the failure point is found by going down from the failed root through the failed children that were not. `failurePoint(spans)` is exported. Both SDKs check the cases in `fixtures/contract/failure-point.json`. (#82)
- `cassetteTest`: a replay that raises before it has a result (an unreadable cassette, or a `ReplaySetupError`) writes a `failed` report before the error is thrown, so the test still shows in the `replay-tests` Action's summary. (#87)
- A call served in a replay: `.withResponse()` gave `response: null`, so code that read the response (its status, headers or body) failed, and `.asResponse()` rejected. Both now give a stand-in response with status 200, a `content-type` header, no `url`, and the recorded reply as the API's JSON body (for the OpenAI Responses API, without the client's `output_text`); `request_id` stays null. A served stream's `withResponse()` response has a body that cannot be read, and its `asResponse()` still rejects: read the stream with `for await`. (#92)
- AI SDK replays: a served `APICallError` was thrown as a plain error, so the AI SDK never retried it. A replay of a call that failed with a 429, then succeeded, failed at the 429 with the later attempts unused; three recorded failures threw that plain error instead of the AI SDK's `RetryError`. A recorded `APICallError` is now served as one the AI SDK recognises (`APICallError.isInstance`), with its recorded `statusCode` and `isRetryable` (newly recorded, as `reincarn8.ai_sdk.error.retryable`), so the AI SDK retries it as it did live and each retry is served from the next recorded attempt. Its `responseHeaders` hold `retry-after-ms: 0`, so a replay skips the 2 s and 4 s waits; the retry count, order and final error are unchanged. Replay errors keep `isRetryable: false`. (#97)
- A recorded error that carries its HTTP status only as `statusCode` (the AI SDK's `APICallError`) now records it as the span error's `status`, so signals and the trace viewer show it. (#97)
- When spans could not be sent because nothing answered, the message asks "Is the server running? Is REINCARN8_BASE_URL right?". (#108)
- An AI SDK tool traced by one SDK build now joins the trace of the model call the other build streamed. The two builds share their tool call contexts, as they share their recorder since #106; before, such a tool started a trace of its own. (#110)
- `reincarn8 pull` reads `REINCARN8_API_KEY` and `REINCARN8_BASE_URL` from the `.env` in the current folder when the shell does not set them, and defaults to `http://127.0.0.1:$PORT` when that `.env` sets `PORT`. A `missing_call` divergence says which of the recorded calls has no counterpart ("The recording's 2nd tool \"get_weather\" call (its retry, …) has no counterpart in the replay"), not that a tool which ran live "was not called". With `enabled: false`, the `disabled` message now comes at the first traced call outside `r8.record` and `r8.replay`, so a cassette test no longer prints it. (#111)
- A span's input is serialized when the call starts, and a `setOutput` value when it is set: a function that mutates its arguments (a state object, a messages list it appends to, a messages list the caller appends to before reading a stream) records them as it was called with them, and its replay matches instead of reporting `input_mismatch`. Inputs over `maxPayloadBytes` are cut at the call and compared by the same hash. (#115)

### Python SDK

#### Added

- `trace_llama_index_tools`, `trace_adk_tools` and `trace_agent_framework_tools` take `rerun=["name", ...]`: those tools, named as the model sees them, are still recorded (without the framework's context in their input) but run again in every replay, before the replay point too, so a tool that changes the workflow `Context`, ADK's `tool_context.state` or other in-process state does so in a replay. A name that matches no tool, names a tool the helper leaves as it is, or a function traced already without `replay="rerun"` raises `ValueError` before anything is traced. The docs say to keep outside calls out of such a tool. (#119)
- A Python SDK in `python/` (package `reincarn8`, Python 3.10+, no runtime dependencies) with the TypeScript SDK's wire format, reserved attributes, truncation marker and replay semantics: `Reincarn8`, and `trace` / `span` / `wrap` as context managers and decorators, sync and async. (#7)
- `wrap_openai` (chat.completions, responses) and `wrap_anthropic` (messages), sync and async, streaming included. (#7)
- `r8.replay`, `r8.areplay` and `r8.record`; `r8.record(fn)` works with no server and returns `RecordResult(cassette, trace_id, outcome)`. (#7)
- `reincarn8.testing`: `cassette_test`, `acassette_test` and the `reincarn8_cassette` pytest fixture, controlled by `REINCARN8_RECORD` (`none`, the default, `missing` or `all`) and `REINCARN8_REPORT_DIR`. (#7)
- Package metadata for PyPI: MIT license, classifiers, project URLs, and a typed wheel (`py.typed`). (#11)
- OpenAI cached prompt tokens are recorded as `gen_ai.usage.cache_read.input_tokens`, and a served call returns them to the application. (#16)
- The same served-call attributes as the TypeScript SDK: cache-write totals and TTL split, `reincarn8.llm.service_tier` and `reincarn8.llm.speed`. (#19)
- The OpenAI Agents SDK (`openai-agents`): a run over a `wrap_openai`-wrapped `AsyncOpenAI` records an `llm` span per model call, with `Runner.run` and `Runner.run_streamed`, and function tools under `@r8.wrap` record `tool` spans; `r8.replay`, `r8.record` and `acassette_test` work on the run. See the "OpenAI Agents SDK" section of `python/README.md`. (#25)
- `python -m reincarn8 pull <traceId> [-o <file>]` and `python -m reincarn8 inspect <file>`: the TypeScript CLI's commands, with the same flags, messages, exit codes and output (a pulled cassette is byte for byte the file `@reincarn8/cli` writes), and no dependencies. See the "Command line" section of `python/README.md`. (#27)
- The Claude Agent SDK (`claude-agent-sdk`): `trace_claude_agent(messages, name=..., reincarn8=r8)` records a run from the messages `query()` streams, passing each through unchanged: an `agent` span with the SDK's cost, turns and session as `claude_agent.*` attributes, an `llm` span per model message with tokens and cache counts, a `tool` span per tool call, and subagents under the `Agent` tool span that started them. Recording only, with no dependency on the SDK; inside a replay or cassette test it raises `ClaudeAgentReplayError`. (#61)
- LangChain and LangGraph: `trace_langchain_tools(tools, reincarn8=r8)` returns copies of StructuredTools (what `@tool` makes), sync and async, whose calls are `tool` spans recording only the arguments the model gave: values LangChain or LangGraph injects (`InjectedState`, `InjectedStore`, `ToolRuntime`, `InjectedToolCallId`, config, callbacks) reach the function unrecorded, so replays match. Served before the replay point; after it, new arguments run only if the tool is in `live_tools`. No dependency on LangChain. The README's new "LangChain and LangGraph" section covers `ChatAnthropic(client=, async_client=)` and `ChatOpenAI`'s four client fields with wrapped clients, `ToolNode(handle_tool_errors=True)` (by default a refused tool fails the graph run), replaying with an `InMemorySaver` or a fresh `thread_id` (checkpointers are not recorded), interrupts, and what is not recorded. (#68)
- `r8.find_break(run, ...)` and `await r8.afind_break(run, ...)`, the Python side of `r8.findBreak`: the same candidates, search order (linear or bisect), guards (`live_tools`, `max_attempts`) and statuses, with `expect` taking `reincarn8.testing`'s outcome matchers, and a `FindBreakResult` in snake case. See [docs/REPLAY.md](docs/REPLAY.md#find-where-it-broke). (#70)
- CrewAI: `wrap_crewai_llm(llm)` records and replays the model calls of a native CrewAI LLM (OpenAI or Anthropic) by wrapping the SDK clients CrewAI built for it, and `trace_crewai_tools(tools)` records each tool call with the arguments the model gave, after CrewAI validated them. CrewAI is not a dependency. See [docs/CREWAI.md](docs/CREWAI.md), which also covers exporting CrewAI's own traces over OTLP. (#77)
- Agno: `agno_tool_hook()` is an Agno tool hook that records each tool call as a `tool` span named after the function, served in a replay; Agno's models take clients wrapped with `wrap_openai` or `wrap_anthropic` through their `client=` and `async_client=` fields. `raise_agno_error(run)` raises `AgnoRunError` for a run Agno returned with `RunStatus.error` (or a `RunError` event), since Agno catches model errors and returns normally. See `docs/AGNO.md`. (#84)
- Pydantic AI: `trace_pydantic_ai_tools(reincarn8=None, on_blocked="raise")` is a Pydantic AI capability that records each function tool call as a `tool` span with the arguments the model gave, after Pydantic AI validated them, served in a replay without running the tool. A tool that raised `ToolFailed` or `ModelRetry` raises it again when served, so the model sees the same failed result; `on_blocked="tell_model"` hands a refused call to the model as a `ToolFailed` instead of failing the run. Models take clients wrapped with `wrap_openai` or `wrap_anthropic` through `OpenAIProvider(openai_client=)` and `AnthropicProvider(anthropic_client=)`. Pydantic AI is not a dependency. See `docs/PYDANTIC_AI.md`, which also covers exporting over OTLP with `Agent.instrument_all()`. (#88)
- Microsoft Agent Framework: `trace_agent_framework_tools(tools_or_agent)` records each call of an Agent Framework function tool as a `tool` span named after the tool, with the model's arguments (without the `FunctionInvocationContext`, or a method's instance) as its input, served in a replay. It traces the function, not the tool, so Agent Framework validates the arguments and builds the tool result itself, and a tool error gives the model the same result; it traces plain functions, `FunctionTool`s in place, and an `Agent`'s tools in place, and never `HandoffBuilder`'s handoff tools. `OpenAIChatClient`, `OpenAIChatCompletionClient` (OpenAI or Azure OpenAI) and `AnthropicClient` take clients wrapped with `wrap_openai` or `wrap_anthropic`. Agent Framework is not a dependency. See `docs/AGENT_FRAMEWORK.md`. (#114)
- LlamaIndex: `trace_llama_index_tools(tools_or_agent)` records each call of a LlamaIndex function tool as a `tool` span named after the tool, with the model's arguments (without the workflow `Context`) as its input, served in a replay. It traces the function, not the tool, so LlamaIndex builds the `ToolOutput` itself, and a tool error is served as the same error; it traces plain functions, `FunctionTool`s in place, and an agent's or `AgentWorkflow`'s tools in place, and never the workflow's `handoff` tool. `llama_index.llms.openai`'s `OpenAI` and `OpenAIResponses` take clients wrapped with `wrap_openai`; `trace_llama_index_llm(llm)` wraps the clients an Anthropic (or OpenAI) LLM builds itself, in place. LlamaIndex is not a dependency. See `docs/LLAMA_INDEX.md`. (#112)
- Google ADK: `trace_adk_tools(tools)` records each call of an ADK function tool as a `tool` span named after the function, with the model's arguments (without ADK's `tool_context`) as its input, served in a replay; ADK's `OpenAILlm` and `AnthropicLlm` take clients wrapped with `wrap_openai` or `wrap_anthropic`. See `docs/ADK.md`. (#89)
- `is_replayed_error(error)`, exported from `reincarn8`: whether an exception is one a replay raised again because the recorded call failed (a `RecordedCallError`, or the provider SDK class rebuilt for a served openai or anthropic call), as the TypeScript SDK's `isReplayedError`. False for the replay's own errors, other exceptions and non-exceptions; an object whose attribute lookup raises gives False. (#101)
- A served `with_streaming_response` (and anthropic 2.x `with_raw_response`) response has the live response's `iter_bytes(chunk_size)`, `iter_text(chunk_size)` and `iter_lines()`, async generators from an async client, reading the served JSON body. A served stream's raise the same `TypeError` as `read()`. (#101)

#### Changed

- Binary data is recorded as `"[Binary N bytes sha256:<64 hex>]"`, as in the TypeScript SDK; recordings with the old marker still replay. (#10)
- A span exports at most 224 of its own attributes and records how many it left out in `reincarn8.dropped_attributes`. Before, a span with more than 256 attributes made the server reject its whole batch. (#13)
- When the queue is full, the oldest queued span is dropped (it was the new one), and `queue_full` is reported once per episode, until the queue has emptied again. (#13)
- At interpreter exit, each pending batch is tried once; when one cannot be sent, the rest of the queue is dropped with one `export_failed` report. A plain `shutdown()` keeps its retries. (#13)
- The sdist no longer ships `tests/` or `examples/`. (#11, #14)
- Transport options (`extra_headers`, `extra_query`, `timeout`) are no longer part of a call's recorded input, matching the TypeScript SDK, so a header such as the OpenAI Agents SDK's versioned `User-Agent` no longer changes the input hash. `extra_body` is still recorded. Recordings made with `extra_headers` before this replay with `input_mismatch`. (#25)
- The default server URL is `http://127.0.0.1:4000`; it was `http://localhost:4000`. On Windows, each request to a server in Docker through `localhost` took about 2 seconds longer. `REINCARN8_BASE_URL` is still used as given. (#30)
- A replayed openai or anthropic call that failed live raises the SDK's own error class (by the recorded type name, else by the recorded HTTP status, as the SDK maps it), which is also a `RecordedCallError`, with the recorded name, message and status, so `except openai.RateLimitError`, Pydantic AI's `ModelHTTPError` and Agno's retries take the path they took live. `except openai.APIError` / `anthropic.APIError` now catch a served error. Without the SDK, or a class to rebuild, the replay raises a `RecordedCallError` as before. (#91)

#### Fixed

- A function traced as a tool with `r8.wrap(kind="tool")` or `@r8.span(kind="tool")` is no longer traced again by the framework tool helpers (`trace_adk_tools`, `trace_langchain_tools`, `trace_llama_index_tools` and the others): a call was two `tool` spans, and in a replay the outer one served a `replay="rerun"` tool instead of running it. (#112)
- A call made through `with_raw_response` or `with_streaming_response` recorded the raw HTTP response as its output, with no tokens, and a replay handed back the served value where a raw response was expected. The span now reads the value `parse()` returns, and a served call returns a stand-in whose `parse()` gives the served value. (#25)
- `wrap_openai` missed OpenAI's structured-output helpers: `chat.completions.parse`, `beta.chat.completions.parse` and `responses.parse` post directly rather than calling `create`, so they sent no span and went live in a replay, and the whole `beta.chat.completions` resource (with its `stream()`) was unwrapped. They are now recorded as `create` is, with the request body sent (the `response_format` or `text_format` class as its JSON schema) as the input, and served as the `ParsedChatCompletion` or `ParsedResponse` the SDK's own parser makes from the recorded reply. A served stream's `response` is now a stand-in that closes it rather than `None`, so the `stream()` helpers, which call `create`, also work when served. A parse call the parser refuses keeps its token usage. (#66)
- A traced function returning a pydantic value pydantic warns about while dumping it, such as openai's `ParsedChatCompletion` (whose `parsed` field is typed as a TypeVar), made the SDK emit `PydanticSerializationUnexpectedValue`; under `-W error` the warning raised and the output was recorded as `[Unserializable]`. Values are now dumped with pydantic's warnings off. A value that cannot be dumped still records as `[Unserializable]`. (#67)
- `r8.find_break`, the same fix as `r8.findBreak`: the steps inside a failed agent or function span are candidates, and the span itself is replayed in full (`full_replay`). (#71)
- In a replay, a served raw response now has the served body (the API's JSON), read as the live response of its mode reads it: the `text` and `content` properties of `with_raw_response`'s legacy response (openai, anthropic before 2.x), and the `read()`, `text()` and `json()` methods of anthropic 2.x's `with_raw_response` and of `with_streaming_response`, awaitable from an async client. It is serialized only when read. CrewAI reads `raw.text` before `parse()`, so every CrewAI OpenAI replay failed with an AttributeError. (#74)
- `r8.replay` / `areplay`: the same as the TypeScript SDK: after a `ReplayDivergenceError`, every later model, tool or retrieval call of the replay raises one too and does not run, so a retry cannot start the replay point and run live. (#76)
- Anthropic: a served `beta.messages.create` reply was built as `Message` and `RawMessageStreamEvent`, not the `BetaMessage` and `BetaRawMessageStreamEvent` live calls return, so an `isinstance` check failed in a replay (every served Pydantic AI Anthropic stream failed its `BetaRawMessageStartEvent` assertion). `messages.stream()` and `beta.messages.stream()`, sync and async, which send their request without `create`, were neither recorded nor served; they now are, through the SDK's own stream manager, so `text_stream` and `get_final_message()` work in a replay. A replayed error whose recorded type is a built-in exception (`ValueError`, `KeyError`, `ConnectionError`) was not an instance of it, so `except ValueError` missed it (Pydantic AI catches the Anthropic SDK's client-side `ValueError` to switch to streaming); it now also inherits the built-in. (#78)
- `r8.find_break`: the same as the TypeScript SDK: the run failed at its failure point, so a failed call the run recovered from (a retried 429, a tool error the model was shown, Pydantic AI's Anthropic client-side refusal followed by a stream) no longer cuts the candidates short. (#82)
- `cassette_test` reports carry `status` (`passed`, `failed` or `recorded`), `calls`, `divergences` and `failure`, as `cassetteTest`'s do: the `replay-tests` Action listed every Python report as unreadable. A replay with no cassette writes a failed report too. (#86)
- `cassette_test` reports carry `durationMs`, so the `replay-tests` Action's summary shows their duration; and a replay that raises before it has a result (an unreadable cassette, or a `ReplaySetupError`) writes a `failed` report before the error is raised. (#87)
- A span error also takes its HTTP status from an error's `code` (an int from 100 to 599) when `status_code` and `status` hold none, as google-genai's `APIError` and urllib's `HTTPError` keep it, so their replayed errors carry the status a retry policy reads. (#96)
- `cassette_test`, `acassette_test` and the `reincarn8_cassette` fixture: when the run raised its own error and the replay diverged, the `CassetteMismatch` listed only the divergences, with no cause, so the real error (such as a `TypeError` in the agent) never showed. The message now starts with `the run threw <Type>: <message>`, then `replaying <file>, it led to:` and the divergences, with no re-record advice; it is raised `from` the error, and the report's `failure` is that first line. As in TypeScript. (#107)
- The `missing_call` divergence has the TypeScript SDK's wording, byte for byte: which of the recorded calls has no counterpart, and "its retry" when the call before it failed. With `enabled=False`, the `disabled` message now comes at the first traced call outside `r8.record` and `r8.replay`, so `cassette_test` no longer prints it. (#111)
- Replay messages (divergences, the "was not run" error, and the setup errors that name a span) quote names as JSON, `llm "chat"`, instead of `llm 'chat'`: byte for byte the TypeScript SDK's text. Both SDKs check theirs against one shared fixture, `fixtures/contract/replay-messages.json`. (#113)
- A span's input is serialized when the call starts, and a `set_output` value when it is set: a function that mutates its arguments records them as it was called with them, and its replay matches instead of reporting `input_mismatch`. (#115)

### Examples and docs

#### Added

- `packages/sdk/README.md` documents every name `@reincarn8/sdk` exports: an `r8.findBreak(options)` section (its option, result, step, attempt and status types, and `failurePoint`), `isReplayedError`, `SDK_VERSION`, the replay types (`ReplayOptions`, `ReplayResult`, `ReplayStep`, `ReplayDivergence` and their unions, `ReplaySetupErrorCode`, `RecordResult`, `Cassette`), the option and value types of the configuration, spans and wrappers, and the structural `*Like` types of each integration. A new test, `test/readme-exports.test.ts`, reads `src/index.ts` with the TypeScript parser and fails when an exported name is missing from the README. (#122)
- `python/README.md` documents every name `reincarn8` exports: a "Find where it broke" subsection (`r8.find_break` and its result types), an "Other frameworks" section (Google ADK, CrewAI, Pydantic AI and Agno, each linked to its doc, and `docs/INTEGRATIONS.md`), the fields of `ReplayStep`, `Divergence` and `Stats`, `SpanHandle`'s methods, the `Problem` a `logger` is given, and `__version__` / `SDK_VERSION`. `test_readme.py` runs the new example and fails when an exported name is missing from the README. (#121)
- `docs/REPLAY.md` opens with a "Which replay do I want?" table: a full replay, a replay from a span, a cassette test and `findBreak`, each linked to its section. It and the README say that **Replay from here** gives code to run, not a replay run from the browser; the example's README says what npm's `Lifecycle script` lines after a failed `npm run replay` are, and that `-s` leaves them out. (#116)
- `docs/VISION.md`, `docs/INGESTION_API.md`, `examples/trace.json`, a README quickstart and a `docker-compose.yml` running PostgreSQL 16. (#1)
- `examples/basic-agent` (`npm run example`), a traced weather agent. (#2)
- `npm run replay -w examples/basic-agent -- <traceId> [spanId]` replays the example agent with a fixed weather API, and `docs/REPLAY.md` documents replay. (#5)
- In the repository, not published: (#6)
  - `examples/study-agent`, an AI SDK agent;
  - CI on Ubuntu and Windows.
- `docs/SELF_HOSTING.md` (with reverse-proxy and backup instructions), `docs/OTLP.md`, a 60-second quickstart against the Docker stack, and a CI badge in the README. (#8)
- Release automation: `.github/workflows/release.yml` publishes `@reincarn8/sdk` and `@reincarn8/cli` from a `v*` tag by trusted publishing, after a required reviewer approves in the `npm` environment; one-time steps are in `docs/RELEASING.md`. (#9, #12)
- `.github/workflows/release-python.yml` publishes the Python SDK from a `python-v*` tag to TestPyPI, then PyPI, by trusted publishing; steps are in `python/RELEASING.md`. (#11)
- `examples/python-weather-agent`, the Python twin of `examples/basic-agent`, with `main.py`, `replay.py` and an offline cassette test. (#14)
- A `## Python` section in the root README and an Install section in `python/README.md`, which install it from this repository. (#14)
- `npm run demo:capture` regenerates the README screenshots and a new hero GIF (`docs/screenshots/demo.gif`). `REINCARN8_CAPTURE_CHROMIUM` points it at another Chromium build. (#15, #18)
- `docs/COSTS.md`: how costs are estimated, the price sources and date, overrides, service tiers and the limits. (#17, #20)
- `examples/python-openai-agents`, an OpenAI Agents SDK weather agent: `main.py` records a run in which the tool times out once, `replay.py <trace_id>` replays it from the failed tool call with the tool fixed and prints the diff link, and a committed cassette test replays it offline. It runs on a scripted fake model, with no network and no OpenAI key, and pins `openai-agents` 0.27.0 and `openai` 3.69.0. (#29)
- `npm run claude-agent -w examples/basic-agent`: a recorded Claude Agent SDK run (the CLI's JSON, in `src/claude-agent-run.json`) streamed through `traceClaudeAgent` to the server, so a Claude Agent SDK trace can be viewed with no CLI, no SDK install and no Claude API key: a plan, a `Read`, a subagent whose `Grep` fails, and the answer. (#63)
- `docs/INTEGRATIONS.md`: one table of every integration in both languages (how it connects, whether it records and replays or is inspect-only, its main limit, its guide and the versions checked), with "Which should I use?" and "Not supported yet". The README's per-framework paragraphs are shortened to a link to it. (#94)
- `actions/replay-tests/README.md`: the action's inputs, complete TypeScript and Python workflows that install the SDK from the repository (it is not published yet), and what the job summary shows. `examples/basic-agent/README.md`: its files, and `start` (`npm run example`), `replay`, `test:replay` and `record`, with their output. (#109)

#### Changed

- The examples and docs call the API at `http://127.0.0.1:4000`, not `localhost`, which costs Python about 2 seconds a request on Windows. Links to the web UI still say `localhost`, because a browser keeps the API key for each address separately. (#46)
- The Node.js floor is `^20.19.0 || >=22.12.0`, which the web tooling needs. (#4)
- `docs/CREWAI.md`: Anthropic streaming (`messages.stream()`) is recorded and served since #78, so its caveat is gone; `messages.count_tokens` still runs live, streaming or not; over OTLP, a CrewAI tool span is stored as `call tool <name>` since #79. (#80)
- `docs/REPLAY.md` and `docs/TESTING.md` brought up to date with this week's changes: what a served recorded failure throws in each SDK (the default `Error`, the provider client's class, the AI SDK's `APICallError`, Python's `RecordedCallError`) and what `isReplayedError` tells apart; that replay errors have `isRetryable: false`; the failure point's exact rule and where the server and viewer show it; that calls after a divergence don't run, in tests too; and every field of the test reports, which Python writes too. (#99)
- The first hour, from a new user's run through the README: one numbered quickstart (PostgreSQL from Docker or your own, `.env`, install, build, migrate, start, the example, the viewer, replay, the diff, a cassette test), with the 60-second Docker path as the alternative; running without Docker, in the README and `docs/SELF_HOSTING.md` (`MIGRATE_ON_START=1 npm start`); the not-on-npm/PyPI notes before every install command, with the folder installs that work today; the SDK quickstart in an async `main()`, so it runs as `.ts` in a CommonJS project; `--wait` on every `up`; the Python quick start prints its trace's link; the root package description. (#105)
- `docs/OTLP.md`: the Python and JavaScript exporter snippets set up a provider but made no span and never shut it down, so pasted as they were they sent nothing. Each is now a complete example that sends a GenAI `chat` span, shuts the provider down and prints the trace's link; a curl example sends the same span as OTLP/JSON. (#109)

#### Fixed

- `docs/OTLP.md`'s Vercel AI SDK telemetry section said the per-call `experimental_telemetry: { isEnabled: true }` was enough, which exports nothing on AI SDK 7. It now registers `@ai-sdk/otel`'s integration with `registerTelemetry`, says the per-call option (`telemetry` in AI SDK 7) now only opts a call out or leaves its content out, and lists AI SDK 7's GenAI-convention spans (`invoke_agent`, `step N`, `chat`, `execute_tool`), keeping the `ai.*` spans as AI SDK 5 and 6's. The README and INTEGRATIONS.md point to it. (#117)
- `docs/RELEASING.md` did not say to allow `npm publish` for the trusted publisher, which npm now leaves off by default. The npm release can be re-run when only one of the two packages was published, and the Python release runs the tests first. (#49)
- Two Python blocks in `python/README.md` did not run: "LLM wrappers" did not import `OpenAI` and `Anthropic`, and "Replay" passed placeholder IDs that `r8.replay` rejects. (#14)
- `main.py` in the Python example printed `python replay.py <id>`; it now prints the interpreter that ran it, so the hint uses the venv's Python. (#21)
- The replay scripts in both examples printed a fixed "served from recording (0 ms, $0)"; they now print the served step's real duration. (#21)
- The command `npm run example` prints to fetch its trace failed in PowerShell; on Windows it is now `curl.exe` with `$env:REINCARN8_API_KEY`. (#30)
- The README has PowerShell forms of the `POSTGRES_PORT` and `TEST_DATABASE_URL` commands, and says that `npx reincarn8` needs a build in a clone. (#30)
- The docs say that `@reincarn8/sdk` and `@reincarn8/cli` are not published to npm yet. (#30)
- `npm install` no longer changes `package-lock.json` in a fresh clone. (#35)
- `npm run build` with `REINCARN8_API_KEY` set sent three traces named `smoke` to the server. It now sends nothing. (#42)
- The docs say that `reincarn8 pull` reads `REINCARN8_API_KEY` from the shell, not from `.env`. (#35)
- The Python examples' install steps say to run them from the repository root. (#35)
- The README says to stop the Docker server and clear its API key before running from source. Otherwise the two servers share a port, and the old key is used instead of the one in `.env`. (#40)
- The quick start in `python/README.md` says what it needs: a server and its key, the `openai` package and an OpenAI key. (#40)
- The TypeScript and Python examples say "Nothing reached the server at <url>. Is it running (npm run dev)? Is REINCARN8_BASE_URL right?" when no span was sent, instead of a link to a trace that does not exist. Without `REINCARN8_BASE_URL` they use the `PORT` from the repository's `.env`. The README quickstart builds the web UI in step 3. (#108)
