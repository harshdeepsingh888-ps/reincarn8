# Reincarn8

[![CI](https://github.com/harshdeepsingh888-ps/reincarn8/actions/workflows/ci.yml/badge.svg)](https://github.com/harshdeepsingh888-ps/reincarn8/actions/workflows/ci.yml)

Reincarn8 is a **replay-first debugger for AI agents**, in TypeScript and Python. It records OpenAI,
Anthropic and Gemini calls and your tools, directly or through LangGraph, the Vercel AI SDK, the OpenAI Agents SDK,
CrewAI, Mastra, Pydantic AI and more ([the list](docs/INTEGRATIONS.md)); traces from any OpenTelemetry
exporter can be viewed.

> Reproduce any agent failure from the exact step it broke, without paying again
> for the steps before it.

![An 11-second demo: the trace list shows three runs of the example agent and a replay. One run is opened and its failed get_weather call selected, showing WeatherTimeoutError. Its replay is compared with it, and the Compare page opens on the first divergence: get_weather, changed from error to ok.](docs/screenshots/demo.gif)

- **Record:** an SDK captures every agent step, LLM call and tool call as
  spans.
- **Replay from step N:** steps 1..N-1 return their recorded outputs, step N
  onward runs live, and the two runs are compared.
- **Traces as tests:** recorded traces become regression tests in CI.

See [docs/VISION.md](docs/VISION.md) for the principles and the roadmap.

## Try it

<!-- demo-link: pages -->
- **In your browser, nothing to install:** [the demo](https://harshdeepsingh888-ps.github.io/reincarn8/traces), recorded runs, read-only.
- **Offline in two minutes, no server and no key:** [Python](python/README.md#try-it-offline) or [TypeScript](packages/sdk/README.md#try-it-offline).
- **With Docker, in about a minute:** [one command, then the example, the replay and the diff](#or-the-60-second-path-with-docker).
- **The full stack in 10 minutes:** [the quickstart](#quickstart-the-first-10-minutes).

| Traces | A failed tool call, and why | A replay compared with its recording |
| --- | --- | --- |
| ![The trace list: three runs of the example agent, each OK with one failed span](docs/screenshots/trace-list.png) | ![A trace's span tree and timeline, with the failed get_weather span selected and its WeatherTimeoutError shown](docs/screenshots/trace-detail.png) | ![The diff page: the first LLM call served from the recording, get_weather changed from error to ok and marked as the first divergence](docs/screenshots/diff.png) |

**In this repository:**

- **Record:** the TypeScript SDK, [`@reincarn8/sdk`](packages/sdk/README.md), and the
  [Python SDK](python/README.md) record spans from your code. OpenAI, Anthropic, Gemini and
  Vercel AI SDK calls are traced automatically. Spans can also come over plain HTTP ([docs/INGESTION_API.md](docs/INGESTION_API.md))
  or OpenTelemetry ([docs/OTLP.md](docs/OTLP.md)). The trace viewer shows where a run failed, why, and what
  it cost.
- **Replay:** re-run a recorded trace from any step, with the steps before it served from the recording,
  and compare the two runs in the viewer: see [docs/REPLAY.md](docs/REPLAY.md).
- **Test:** replay a recorded run offline as a regression test, in CI too, with
  [`@reincarn8/sdk/testing`](docs/TESTING.md), the [`reincarn8` CLI](packages/cli/README.md) and a
  [GitHub Action](actions/replay-tests/action.yml).
- **Say what was wrong:** a run can end without an error and still be a bad one. Mark it in the viewer, or score it from your
  code, and find the bad ones again: see [docs/SCORES.md](docs/SCORES.md).
- **Ask your coding agent:** the [MCP server](packages/mcp/README.md) lets it find a failed or bad run, read the failed step, get the replay script, compare the replay and turn it into a test.

## Quickstart: the first 10 minutes

Have Docker? The [60-second path](#or-the-60-second-path-with-docker) replaces steps 1 to 4: it runs the server and
the viewer in Docker, then goes on from step 5.

You need:
- a clone of this repository;
- Node.js 20.19 or later on the 20 line, or 22.12 or later (`^20.19.0 || >=22.12.0`);
- PostgreSQL 16: Docker can run it, or use your own.

> **Windows PowerShell:** if `npm` stops with "npm.ps1 cannot be loaded because running scripts is disabled on this
> system", PowerShell's default execution policy is blocking npm's PowerShell wrapper. Either run
> `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once (it changes a Windows setting for your user, letting local
> scripts run), or run the commands in cmd, or type `npm.cmd` instead of `npm`. The same policy blocks a virtual
> environment's `Activate.ps1`, which is why the Python examples call `.venv\Scripts\python.exe` directly.

The example agent uses a scripted model, so no model API key is needed. Clone the repository, then run
every command from its root:

```bash
git clone https://github.com/harshdeepsingh888-ps/reincarn8.git
cd reincarn8
```

1. **Start PostgreSQL.** With Docker:

   ```bash
   docker compose up -d --wait
   ```

   It listens on `127.0.0.1:5432`. If something else already uses that port, run
   `POSTGRES_PORT=55432 docker compose up -d --wait` instead, and change the port in `DATABASE_URL` in
   step 2 to match. In PowerShell:

   ```powershell
   $env:POSTGRES_PORT = "55432"
   docker compose up -d --wait
   ```

   Already running PostgreSQL 16? Create an empty database with `createdb -U postgres reincarn8` (or use any
   empty database) and skip Docker. On Windows, `createdb` is in PostgreSQL's `bin` folder, which is usually not on
   your `PATH`: run it from there, or create the database with psql or pgAdmin.

2. **Create your `.env`** (on Windows: `copy .env.example .env`):

   ```bash
   cp .env.example .env
   ```

   Its `DATABASE_URL` fits the Docker database. With your own PostgreSQL, change it to your user,
   password, host, port and database.

3. **Install, build, and create the tables:**

   ```bash
   npm install
   npm run build
   npm run db:migrate
   ```

   (Or skip `npm run db:migrate` and start the server in step 4 with `MIGRATE_ON_START=1`, which applies
   the migrations as it starts.)

   `npm install` may end with a low-severity audit notice. It is about a build tool's development server, which
   Reincarn8's build never starts, so there is no need to run `npm audit fix` (it would rewrite
   `package-lock.json`).

4. **Start the server** on port 4000:

   ```bash
   npm start
   ```

   On its first start it prints an API key **once**, on the line
   `Reincarn8: your first API key (shown once, save it now): at_...`, and after it a link to create your
   account in the viewer. Without the build from step 3, `npm start` stops with
   `Reincarn8 is not built yet: run npm run build in the repository root, then npm start.` With the
   server built but not the viewer, it starts, serves only the API, and says to run `npm run build`
   and restart it. Only the key's hash is stored, so copy the key now. Then add this line to `.env`:

   ```text
   REINCARN8_API_KEY=at_...
   ```

   Leave the server running, and run the next steps in a second terminal. `npm run keys:create -- --project "my-agent"`
   makes more keys. To work on the server, `npm run dev` runs it in watch mode instead.

5. **Run the example agent:**

   ```bash
   npm run example
   ```

   It prints the agent's answer, the trace ID and a link to the trace. Its `get_weather` call times out
   once and is retried. What it records is in [Trace an agent with the SDK](#trace-an-agent-with-the-sdk).

   Python instead? Run [`examples/python-weather-agent`](examples/python-weather-agent/README.md), steps 1
   to 4, against this server: its README gives each command for PowerShell and bash.

6. **Open the viewer.** Open the link the server printed after `Create your account on this server`, and
   choose a name, an email and a password. They stay in your own database. Then open the run, and select
   its first `get_weather` span: it failed with `WeatherTimeoutError`, and is marked **↻ recovered**,
   because the retry succeeded. More in [Open the trace viewer](#open-the-trace-viewer).

7. **Replay the run** from the failed call, with the weather API fixed:

   ```bash
   npm run replay -w examples/basic-agent -- <traceId>
   ```

   The model call before `get_weather` is served from the recording: no network, no tokens.
   `get_weather` and everything after it run live. Its output is explained in
   [Replay a run from any step](#replay-a-run-from-any-step).

8. **Compare the two runs.** Open the link the replay prints. The diff page shows the two runs side by
   side and opens on the first divergence, `get_weather`: the first span that differs between the two
   runs (it failed in the recording and succeeds in the replay). That is not a replay divergence:
   the replay printed "No divergences", because every call before the replay point matched. From
   another span, **Jump to first divergence** goes back to it.

9. **Make it a test.** The example's cassette test replays a recorded run offline, with no server and
   no model:

   ```bash
   npm run test:replay -w examples/basic-agent
   ```

   To turn a run of your own into a test, press **Make this a test** in the viewer: see
   [Traces as tests](#traces-as-tests).

A `REINCARN8_API_KEY` set in your shell is used instead of the one in `.env`.

### Or: the 60-second path with Docker

This runs the server and the viewer in Docker, with nothing to build or set up but Docker itself. You
still need Node.js, as above, to run the example agent.

Only want the server? [Run the published image](docs/SELF_HOSTING.md#without-a-clone-the-published-image), without a clone.

1. Start Reincarn8, then read its first API key and the link to create your account:

   ```bash
   docker compose -f docker-compose.full.yml up -d --build --wait
   docker compose -f docker-compose.full.yml logs server
   ```

   The first image build takes a few minutes. The database password defaults to `reincarn8`: to choose
   your own, set `POSTGRES_PASSWORD` before the first start, as in
   [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md#quick-start). The database keeps the password it
   started with.

   On its first start the server prints an API key once, on the line
   `Reincarn8: your first API key (shown once, save it now): at_...`. Copy the key from that line. Then
   open the link after `Create your account on this server`, and choose a name, an email and a password.

2. Set the key, then install:

   ```bash
   export REINCARN8_API_KEY=<the at_... key>
   npm install
   ```

   In PowerShell, set the key with `$env:REINCARN8_API_KEY = "<the at_... key>"` instead.

3. Run the example agent, then replay it, as in steps 5 to 8 above:

   ```bash
   npm run example
   npm run replay -w examples/basic-agent -- <traceId>
   ```

4. Open http://localhost:4000, or the diff link the replay printed.

To switch to the source path later, stop this server, which uses the same port, and clear the key from
your shell:

```bash
docker compose -f docker-compose.full.yml stop
unset REINCARN8_API_KEY
```

In PowerShell, clear the key with `Remove-Item Env:REINCARN8_API_KEY`.

## Trace an agent with the SDK

[`examples/basic-agent`](examples/basic-agent/src/agent.ts) is a small
weather agent traced with [`@reincarn8/sdk`](packages/sdk/README.md). Its
OpenAI-compatible client is a fake, so it needs no OpenAI key. It runs:

- an agent span, `weather-agent`;
- an LLM call that asks for the weather tool;
- the `get_weather` tool, which times out once and is retried;
- an LLM call that writes the answer.

Step 5 of the quickstart runs it with `npm run example`. The example reads
`REINCARN8_API_KEY` from `.env` itself. It prints:

```text
Answer: It's 14°C with light rain in Oslo, so yes, take an umbrella.
Trace ID: e1d55672316a44ac0881f7b9636d65bb (5 spans sent, 0 dropped)

Open it in the web UI:
  http://localhost:4000/traces/e1d55672316a44ac0881f7b9636d65bb

Or fetch the JSON:
  curl -H "Authorization: Bearer $REINCARN8_API_KEY" http://127.0.0.1:4000/v1/traces/e1d55672316a44ac0881f7b9636d65bb
```

The curl command reads the key from your shell, so export it first
(`export REINCARN8_API_KEY=at_...`). On Windows the example prints the
PowerShell form instead, `curl.exe` with `$env:REINCARN8_API_KEY`; set the
key with `$env:REINCARN8_API_KEY = "at_..."`.

The trace has status `ok`, 5 spans and 1 error. The first `get_weather`
call failed, but the retry succeeded and the agent answered. Its 4 steps
come back as children of `weather-agent`, in the order they ran, with the
token counts of both LLM calls.

### Frameworks

The Vercel AI SDK, the OpenAI Agents SDK, LangChain.js and Mastra are
recorded and replayed through a wrapped client or a model middleware,
plus a helper for their tools. The Claude Agent SDK is traced but can't be replayed. Which helper
each one takes, its limits and the versions checked are in
[docs/INTEGRATIONS.md](docs/INTEGRATIONS.md).

## Open the trace viewer

The server from step 4 of the quickstart serves the viewer and the API on
the same port. Open http://localhost:4000 and connect with the key from
step 4. The server URL defaults to the page's own address.

- **Traces** lists runs, newest first: status, duration, spans, errors,
  tokens and cost. Filter by status or name; both stay in the URL, so a
  filtered list can be shared. **Live** polls for new runs every 3
  seconds while the tab is visible.
- **Good** and **Bad** on a run's page say how it went, which its status does not. The list shows the mark and filters
  by it, and **Trends** counts them: see [docs/SCORES.md](docs/SCORES.md).
- **Costs** a call does not report are estimated from OpenAI's and Anthropic's list prices and shown with `≈`: see [docs/COSTS.md](docs/COSTS.md).
- **A trace** shows its span tree next to a timeline. Failed spans are
  red. A failed call the run recovered from (retried, or followed by more
  work) is amber and labelled **↻ recovered**. On a replay, a step that came
  from the recording is labelled **served**. In a failed run, **Jump to
  failure** goes to where it failed, past the calls it recovered from; in a
  run that finished, **Jump to first failed span** goes to the earliest failed
  span. A **Signals**
  strip above the tree flags what is worth a look, with no LLM: a tool or
  model call repeated in a loop, provider failures the run did not recover
  from (rate limits, outages, content filters), a turn limit hit, tool
  arguments that are not JSON.
  Click one to select its span. Select a span (or
  use the arrow keys and Enter) to see its error and stack, its input and
  output, and its attributes. LLM calls read as a transcript (OpenAI Chat
  Completions, Anthropic Messages, OpenAI Responses), with the raw JSON a
  click away.

If `packages/web/dist` is missing (`npm run build` makes it), `npm start` serves only the API and says
so once at startup.

To work on the viewer, run the server and Vite side by side:

```bash
npm run dev        # API on :4000
npm run dev:web    # viewer on http://localhost:5173, proxying /api and /v1 to :4000
```

### Signing in

You sign in with an email and a password that your own server keeps: there is no Reincarn8 account
elsewhere. The first account, from the link in the server's log, is the owner's. The owner invites others
under **People**. Everyone makes and revokes API keys under **API keys**, and changes their own password in
their account. What members can do, and what to do about a forgotten password, is in
[docs/SELF_HOSTING.md](docs/SELF_HOSTING.md#accounts). For a server that several teams share, people can
[sign in with GitHub or Google](docs/SELF_HOSTING.md#signing-in-with-github-or-google) instead, each with a workspace of
their own.

A session lasts 30 days and is kept in a cookie that no script can read. An API key opens the viewer too,
without an account, and shows its own project. The viewer then keeps the key in this browser's
`localStorage` until you press **Disconnect** or the server refuses it, and sends it only in the
`Authorization` header, never in a URL.

Anything running in the page can read `localStorage`, and could act as the person signed in, so the
viewer treats agent payloads as untrusted: every input, output, error and attribute is
rendered as text. It never renders HTML or Markdown from them, so
`<img src=x onerror=alert(1)>` shows up as those characters. The server's
Content-Security-Policy allows scripts, styles and connections only from
its own origin, so injected markup could neither run nor send the key
elsewhere. More in [packages/web/README.md](packages/web/README.md).

## Replay a run from any step

With the example's trace recorded, replay it from the `get_weather` call that
failed, this time with the weather API fixed:

```bash
npm run replay -w examples/basic-agent -- <traceId>
```

```text
Replaying trace e38b03f481a90be7afca1039d1a27b8a from span 98c0f8d81ebc5d34, with the weather API fixed.

  agent weather-agent     ran live (95 ms)
    llm chat gpt-4o-mini  served from recording (4 ms, $0)
    tool get_weather      ran live (25 ms)
    llm chat gpt-4o-mini  ran live (37 ms)

Answer: It's 14°C with light rain in Oslo, so yes, take an umbrella.

No divergences: up to the replay point, every call matched the recording.

Changed after the replay point (1):
  missing_call: The recording's 2nd tool "get_weather" call (its retry, f0acff8f87a6b1cc) has no counterpart in the replay

Replay trace ID: ba1c8f92a7eecd60517810488c3f3aaa (4 spans sent, 0 dropped)
Compare it with the recording in the web UI:
  http://localhost:4000/diff?base=e38b03f481a90be7afca1039d1a27b8a&head=ba1c8f92a7eecd60517810488c3f3aaa
```

The first LLM call was served from the recording: no network, no tokens.
`get_weather` and everything after it ran live. The tool succeeded this
time, so the retry the recording has never happened. The diff page marks
`get_weather` as the first divergence: the first span where the two runs
differ, which here is the fix, not a divergence of the replay. Open the printed link
(the server from [Open the trace viewer](#open-the-trace-viewer) serves it)
to compare the two runs:

![The diff page: the replay's first LLM call served from the recording, get_weather changed from error to ok and marked as the first divergence, the retry only in the recording](docs/screenshots/diff.png)

In your own code, wrap the agent's entry point in `r8.replay`. Every span in
the viewer has **Replay from here**, which gives you this snippet with the
IDs filled in (the viewer doesn't run it: paste it into your code, with your
entry point in place of `runAgent()`), or copy a span's ID from
`npx reincarn8 inspect <file>`. It awaits, so run it as a `.mts` file, or
put the part after the import inside an async function:

```ts
// Your agent's entry point, and the r8 it is traced with.
import { r8, runAgent } from "./agent";

const result = await r8.replay(
  {
    sourceTraceId: "<trace id>",
    fromSpanId: "<span id>",
  },
  () => runAgent(), // called as the recorded run was
);
await r8.flush();

console.log(result.traceId, result.divergences);
```

Replay with the same `r8` your agent is traced with: a replay only serves
the spans its own client opens.

Wrap anything with side effects (email, payments, writes) as kind `"tool"`:
tools are served before the replay point, and after it a tool call with a
new input is blocked unless you allow it with `liveTools`. What can be
replayed, the limitations and the whole API are in
[docs/REPLAY.md](docs/REPLAY.md).

## Traces as tests

Record a run once, commit the cassette, and replay it offline in every test run:

```ts
import assert from "node:assert/strict";
import test from "node:test";

import { createReincarn8 } from "@reincarn8/sdk";
import { cassetteTest } from "@reincarn8/sdk/testing";

import { runAgent } from "../src/agent"; // your agent, traced with the r8 it is given

test("the weather agent", async () => {
  const r8 = createReincarn8({ enabled: false }); // no key, nothing sent
  const { value } = await cassetteTest({
    reincarn8: r8,
    cassette: "test/cassettes/weather.cassette.json",
    run: () => runAgent(r8, "Do I need an umbrella in Oslo?"),
  });
  assert.match(value.answer, /umbrella/);
});
```

The test fails when the agent makes another call, with another input, or
ends another way. No model is called. Record or re-record the cassette with
`REINCARN8_RECORD=missing` or `all`. Both examples do this:
- [`examples/basic-agent/test/weather.cassette.test.ts`](examples/basic-agent/test/weather.cassette.test.ts);
- [`examples/study-agent`](examples/study-agent/README.md).

To turn a trace from the viewer into a test, pull it with the CLI.
Install it in your project first; `npx reincarn8` then runs that copy. (In
a folder without it, `npx reincarn8` runs `reincarn8`, a placeholder
package that only points to `@reincarn8/cli`.) In a clone of this
repository, run `npm install` and `npm run build` instead.

```bash
npm install --save-dev @reincarn8/cli
npx reincarn8 pull <traceId>        # .reincarn8/cassettes/<name>-<id>.cassette.json
npx reincarn8 inspect <file>        # the span tree, in the terminal
```

`pull` reads `REINCARN8_API_KEY` and `REINCARN8_BASE_URL` from your shell
(or from a `.env` file in the folder you run it from: in the clone, the one
from the quickstart). Without `REINCARN8_BASE_URL` it calls
`http://127.0.0.1` on the `PORT` that `.env` sets, else port 4000.

In GitHub Actions, the [replay-tests action](actions/replay-tests/action.yml) does four things:
- runs the tests with `REINCARN8_RECORD=none`;
- writes a summary of every replay to the job summary;
- uploads the reports;
- sends the results to your server, if you give it one, so that its **Tests** page shows what failed and since when
  ([how](docs/TESTING.md#keep-the-results)).

```yaml
- uses: harshdeepsingh888-ps/reincarn8/actions/replay-tests@v0.6.0
  with:
    command: npm test
```

`@v0.6.0` is the release the npm packages came from; `@master` follows unreleased changes.

### Turn a failed run into a test

1. **Open the failed run in the viewer.** Its **Make this a test** button
   shows what to do:
   - fix the bug;
   - replay from the failed step with the code it gives you;
   - open that replay.
2. **Press Make this a test on the replay,** or on the comparison's head
   trace. You get two things, for TypeScript and Python:
   - the command that pulls the trace into your repository as a cassette;
   - a test file that replays it offline.
3. **Point the test at your agent and commit both.** The test checks
   which tools ran (`toolCalled`, `tool_called` in Python). When the run
   returned text, it also checks that text's first line (`outputMatches`,
   `output_matches`). Otherwise the test compares the run's recorded
   output with the replay's (`compareOutput: true`, `compare_output=True` in
   Python), and you add
   your own check of what it returns with `satisfies`. In CI, the action
   above runs it.

Traces sent over OTLP have no sequence numbers, so they can't be replayed:
the button is disabled for them.

The full workflow is in [docs/TESTING.md](docs/TESTING.md).

## Python

The [Python SDK](python/README.md) records the same spans as the TypeScript SDK, wraps OpenAI, Anthropic and
Gemini clients, and replays runs and cassette tests the same way. It needs Python 3.10 or later and has no runtime
dependencies.

To start without a server or an API key, [Try it offline](python/README.md#try-it-offline) records a small agent and
replays it as a pytest test in two minutes.

The server and the viewer are Node.js, so a Python agent that sends traces still needs them running: from source, as in the
[quickstart](#quickstart-the-first-10-minutes) (Node.js and PostgreSQL), or with
[Docker](#or-the-60-second-path-with-docker).

Install it from PyPI: see [Use the SDK in your own project](#use-the-sdk-in-your-own-project).

[`examples/python-weather-agent`](examples/python-weather-agent/README.md) is the Python twin of
`examples/basic-agent`:
- `main.py` records a run in which the weather API times out once;
- `replay.py <trace_id>` replays it from the failed call with the API fixed, and prints the diff link;
- its pytest cassette test replays offline.

[`examples/python-openai-agents`](examples/python-openai-agents/README.md) does the same with an
[OpenAI Agents SDK](https://openai.github.io/openai-agents-python/) agent: `Runner.run` over a wrapped `AsyncOpenAI`,
with its function tool traced.

LangChain and LangGraph, CrewAI, Agno, Pydantic AI, Google ADK, LlamaIndex, Microsoft Agent
Framework and the Claude Agent SDK have Python helpers too. Which helper each one takes, its limits and the versions checked are in
[docs/INTEGRATIONS.md](docs/INTEGRATIONS.md).

Each example's README gives the commands for PowerShell and bash.

## Use the SDK in your own project

TypeScript (Node.js 20 or later): the SDK, and the CLI if you want it:

```bash
npm install @reincarn8/sdk
npm install --save-dev @reincarn8/cli
```

Python 3.10 or later, in your project's environment:

```bash
pip install reincarn8
```

To try changes that aren't released yet, install from a clone instead: build the packages
(`npm install`, then `npm run build -w @reincarn8/sdk -w @reincarn8/cli`) and install the folders
(`npm install /path/to/reincarn8/packages/sdk`), or `pip install /path/to/reincarn8/python`.

Then follow the [SDK's quickstart](packages/sdk/README.md#quickstart) or the
[Python quick start](python/README.md#quick-start).

To start without a server or an API key, the TypeScript SDK's [Try it offline](packages/sdk/README.md#try-it-offline)
records a small agent and replays it as a `node:test` test in two minutes, as
[Python's](python/README.md#try-it-offline) does with pytest.

## Self-hosting

One container serves the API and the UI, beside PostgreSQL 16:

```bash
docker compose -f docker-compose.full.yml up -d --build --wait
docker compose -f docker-compose.full.yml logs server
```

The server applies its migrations on start. On the first start it prints an API key once, and a link to create your account; you make more keys in the viewer, under **API keys**. `GET /healthz` checks the database.

Without Docker, run it from a clone against your own PostgreSQL 16: set `DATABASE_URL` (in `.env` or
the environment), then run `npm install`, `npm run build` and `MIGRATE_ON_START=1 npm start` (in
PowerShell, `$env:MIGRATE_ON_START = "1"` first, then `npm start`), or run `npm run db:migrate` and then
`npm start`. It listens on `127.0.0.1` unless you set `HOST`. See [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md#without-docker).

[docs/SELF_HOSTING.md](docs/SELF_HOSTING.md) covers:
- accounts, inviting others, and signing in with GitHub or Google;
- the environment variables;
- backups with `pg_dump`;
- upgrading;
- running behind a reverse proxy;
- notes for Render, Railway and Fly.io.

## OpenTelemetry

Any OpenTelemetry exporter can send traces to `POST /otlp/v1/traces`. This includes the Vercel AI SDK's telemetry (on AI SDK 7, register `@ai-sdk/otel`'s integration first: see [docs/OTLP.md](docs/OTLP.md#vercel-ai-sdk-telemetry)). Configure the exporter with:

```bash
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4000/otlp/v1/traces
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf   # or http/json
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<your API key>
```

The GenAI semantic conventions map onto spans:
- the operation becomes the kind;
- model, provider, tokens, messages and tool arguments fill their own fields.

These traces show in the viewer, but they cannot be replayed. See [docs/OTLP.md](docs/OTLP.md).

## Send and fetch a trace with HTTP

[`examples/trace.json`](examples/trace.json) holds a 3-span trace:

- an agent span,
- the agent's LLM call,
- a weather tool call made from that LLM call, which timed out.

Run these commands in a second terminal, from the repository root.

```bash
export REINCARN8_API_KEY="at_..."   # the key from step 4

# Ingest the trace
curl -s -X POST http://127.0.0.1:4000/v1/spans \
  -H "Authorization: Bearer $REINCARN8_API_KEY" \
  -H "Content-Type: application/json" \
  --data-binary @examples/trace.json
# {"accepted":3,"duplicates":0}

# List traces, newest first
curl -s "http://127.0.0.1:4000/v1/traces?limit=10" \
  -H "Authorization: Bearer $REINCARN8_API_KEY"

# Fetch the trace with its span tree
curl -s http://127.0.0.1:4000/v1/traces/4bf92f3577b34da6a3ce929d0e0e4736 \
  -H "Authorization: Bearer $REINCARN8_API_KEY"
```

Sending the same batch again is safe: it returns
`{"accepted":0,"duplicates":3}` and changes nothing.

The list shows one trace with status `ok`, 3 spans and 1 error. The tool
call failed but the agent still answered, and a trace takes its status from
its root span. The detail response nests `get_weather` under `chat` under
`weather-agent`. The full response is in
[docs/INGESTION_API.md](docs/INGESTION_API.md#example).

In PowerShell, use `curl.exe` and quote the `@` argument:

```powershell
$env:REINCARN8_API_KEY = "at_..."
curl.exe -s -X POST http://127.0.0.1:4000/v1/spans -H "Authorization: Bearer $env:REINCARN8_API_KEY" -H "Content-Type: application/json" --data-binary "@examples/trace.json"
curl.exe -s http://127.0.0.1:4000/v1/traces/4bf92f3577b34da6a3ce929d0e0e4736 -H "Authorization: Bearer $env:REINCARN8_API_KEY"
```

## API

| Route | Auth | Purpose |
| --- | --- | --- |
| `POST /v1/spans` | API key | Ingest 1–1000 spans. Idempotent and all-or-nothing |
| `GET /v1/traces?limit=&cursor=&status=&score=&q=&replayOf=` | API key | List traces, newest first, with keyset pagination. Filter by status, by score, by name, and to the replays of a trace |
| `GET /v1/traces/:traceId?payloads=false` | API key | One trace: summary, span tree, orphans and [failure signals](docs/INGESTION_API.md#failure-signals). `payloads=false` leaves out inputs, outputs and attributes |
| `GET /v1/traces/:traceId/spans/:spanId` | API key | One span with its input, output, error and attributes |
| `GET /v1/traces/:traceId/cassette` | API key | The trace in the form the SDK replays from, spans by sequence. 409 when it cannot be replayed |
| `GET`, `POST /v1/traces/:traceId/scores` | API key | Whether the run was [good or bad](docs/INGESTION_API.md#scores-of-a-trace), as a person or a check in code says it |
| `GET /v1/diff?base=&head=` | API key | Two traces aligned span by span: each pair's state and what changed, totals, what a replay saved, and the first divergence |
| `GET /v1/pricing` | API key | The prices costs are estimated from |
| `GET /health` | none | Liveness check |
| `GET /healthz` | none | Readiness check: whether the server reaches its database |
| `GET /`, `/traces/...`, `/diff`, `/settings/...` | none (the page asks you to sign in) | The trace viewer, when `packages/web/dist` is built |

Every field, limit and status code is in
[docs/INGESTION_API.md](docs/INGESTION_API.md).

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | (required) | PostgreSQL connection string |
| `PORT` | `4000` | HTTP port |
| `HOST` | `127.0.0.1`; in the Docker image, `0.0.0.0` | The address the server listens on. The default is this machine only. **`0.0.0.0` exposes the server to your network**, over plain HTTP: see [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md#behind-a-reverse-proxy) |
| `INGEST_MAX_BODY_BYTES` | `5242880` (5 MiB) | Largest `POST /v1/spans` body, measured after decompression |
| `REINCARN8_ESTIMATE_COSTS` | `true` | `false` stops estimating the cost of LLM calls that report none. See [docs/COSTS.md](docs/COSTS.md) |
| `REINCARN8_PRICES_FILE` | unset | A JSON file of your own prices, laid over the built-in list prices. Checked at startup. See [docs/COSTS.md](docs/COSTS.md#your-own-prices) |
| `REINCARN8_FIRST_KEY` | `on` | `off` stops the server making and printing a first API key when the database has none. See [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md#quick-start) |
| `REINCARN8_RETENTION_DAYS` | unset (keep forever) | Delete traces, with their spans, that started more than this many days ago. Checked hourly; `0` or unset keeps everything. `npm run traces:prune` deletes once. See [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md#retention) |
| `REINCARN8_RATE_LIMIT` | `on` | `off` turns every rate limit off. See [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md#rate-limits) |
| `REINCARN8_INGEST_RATE_LIMIT` | `1200` | Span exports a minute per API key, `POST /v1/spans` and `POST /otlp/v1/traces` together |
| `REINCARN8_TRUST_PROXY` | `off` | The number of reverse proxies in front of the server. Behind a proxy without it, every client shares one address. See [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md#behind-a-reverse-proxy) |
| `REINCARN8_CORS_ORIGINS` | unset (no other origin) | Other origins whose pages may call the API from a browser, comma-separated, or `*` |
| `TEST_DATABASE_URL` | unset | Database for the integration and end-to-end tests. They are skipped when this is unset |
| `REINCARN8_PERF` | unset | With `1`, the timing tests also hold their absolute bounds: the server's 2,000-span diff a 300 ms median instead of 2,000 ms, and the linear-time checks of the SDK and the server their time limits as well as their growth ratio. It also runs the server test that lists 50 traces of 2,000 spans in under 300 ms, skipped otherwise. Use it on a quiet machine |
| `REINCARN8_API_KEY` | unset | The API key. Read by the SDKs, the CLI and the examples' scripts |
| `REINCARN8_BASE_URL` | `http://127.0.0.1:4000` | The server the SDK sends spans to |
| `REINCARN8_UI_DIR` | `packages/web/dist` | The built viewer the server serves |
| `REINCARN8_DEV_API_URL` | `http://127.0.0.1:4000` | Where `npm run dev:web` proxies `/api` and `/v1` |

## How Reincarn8 compares

Reincarn8 sits next to tools that each solve part of this. The Reincarn8
column points at code in this repository. The other columns describe each
project's documented focus as of December 2026. They are not a feature
audit; check each project's docs.

| | Reincarn8 | Laminar | LangGraph time travel | Temporal |
| --- | --- | --- | --- | --- |
| What it is | Tracing, replay from a step, and traces as tests, for agents in any framework | Open-source observability for LLM apps: OpenTelemetry-based tracing, and evals that can run in CI | Replaying and forking a LangGraph run from a saved checkpoint | Durable execution: workflows survive crashes by replaying their event history |
| What you change in your code | Wrap the model clients and tools (`wrapOpenAI`, `wrapAnthropic`, `wrapGenAI`, `reincarn8Middleware`, `traceTools`, `r8.wrap`; in Python, `wrap_openai`, `wrap_anthropic`, `wrap_genai`, `r8.wrap`) | Add its SDK and instrumentation | Build the agent as a LangGraph graph, with a checkpointer | Write the agent as deterministic workflows and activities |
| What a replay starts from | Recorded spans: each LLM and tool call's input and output ([cassette](packages/server/src/modules/tracing/cassette.ts)) | n/a | The graph state saved at each step | The workflow's event history |
| Earlier steps on replay | Served from the recording, matched by input; a changed input is a divergence ([session.ts](packages/sdk/src/replay/session.ts)) | n/a | Not re-run: execution resumes from the checkpoint's state | Activity results come from history; workflow code re-runs deterministically |
| Recorded runs as offline tests | `cassetteTest` ([testing.ts](packages/sdk/src/testing.ts)); in Python, `cassette_test` and a pytest fixture ([python/README.md](python/README.md#record-and-cassette-tests)) | Evals over datasets (a different idea: scores outputs, does not replay calls) | No | No |
| Self-hosted | Yes: Node.js and PostgreSQL | Yes | Yes (the library) | Yes |

Where Reincarn8 is behind:
- It has SDKs for TypeScript and Python only.
- It has no evals over datasets, and runs no model as a judge. It keeps the [scores](docs/SCORES.md) that you, or your own checks, give to recorded runs.
- Its replay relies on your code: code that runs again must be deterministic, and a served call's side effects do not happen (see [docs/REPLAY.md](docs/REPLAY.md#limitations)).
- It does not offer durable execution.

## Tests

```bash
npm run typecheck
npm test
npm run build
```

Each runs in every package. `npm test` needs no database. The tests that
need PostgreSQL are skipped, with a message saying so, unless
`TEST_DATABASE_URL` points at a disposable database. When it is set, the
tests apply the migrations to that database first. Two suites need it:

- the server's integration tests;
- the end-to-end tests in `examples/basic-agent`. They run the example agent
  against the server app, started in the test process, send the spans over
  HTTP, and check the trace they read back. The replay tests record a run,
  replay it (from the failed tool with the API fixed, from the last LLM call,
  with a tool blocked and then allowed), and check the replay's steps, its
  divergences and `GET /v1/diff`. Another records inputs that PostgreSQL
  stores differently from how they were sent (key order, unicode, NUL, lone
  surrogates, floats such as `1.0` and `1e21`, a value cut by
  `maxPayloadBytes`) and checks that the replay still matches every one.

The viewer's tests (Vitest and Testing Library, in `packages/web`) cover the
waterfall maths, tree flattening, the transcript parsers, the API client's
errors, and the pages, including that a payload of HTML is rendered as
text.

A contract test in the server package checks that whatever an application
hands the SDK (circular objects, BigInt, NUL characters, 5 MB strings),
the spans it sends pass the server's validation, in request bodies under
the server's size limit.

With the compose database:

```bash
docker compose exec postgres createdb -U postgres reincarn8_test
TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/reincarn8_test npm test
```

In PowerShell:

```powershell
docker compose exec postgres createdb -U postgres reincarn8_test
$env:TEST_DATABASE_URL = "postgresql://postgres:postgres@127.0.0.1:5432/reincarn8_test"
npm test
```

### Browser tests

Playwright tests drive the real viewer. They build the UI, migrate the test
database, create a project and key, start the server on port 4100, and run
the example agent three times. In a second project they record the example
once more and replay it with `npm run replay`'s script.

- The smoke test connects in Chromium, opens a trace, checks its 5 spans,
  selects the failed `get_weather` span and finds its `WeatherTimeoutError`,
  then checks that **Jump to first failed span** moves keyboard focus to the tree.
- The diff test, in light and in dark mode, opens the replay, follows
  **Compare with source**, checks the summary, and checks that **Jump to
  first divergence** moves focus to the failed `get_weather` call, which
  changed from error to ok.

They fail on any console error or CSP violation. Their screenshots go to
`packages/web/test-results/`, so a run leaves the working tree unchanged.

```bash
npx playwright install chromium    # once
TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/reincarn8_test npm run test:e2e
```

In PowerShell, set the variable first:

```powershell
$env:TEST_DATABASE_URL = "postgresql://postgres:postgres@127.0.0.1:5432/reincarn8_test"
npm run test:e2e
```

They are skipped unless `TEST_DATABASE_URL` is set. (`npm run test:e2e` sets
`E2E=1` itself, through a small node launcher; a bare `npx playwright test`
skips the tests unless `E2E=1` is set too.)

The README's screenshots and demo GIF in `docs/screenshots/` are made by
`npm run demo:capture`, which needs Docker and Playwright's Chromium (or set
`REINCARN8_CAPTURE_CHROMIUM` to another Chromium or Chrome). Two captures
give identical files: see
[Regenerating the visuals](docs/launch/demo-script.md#regenerating-the-visuals).
The older `npm run screenshots -w packages/web` writes the same three PNGs
at 1× from these tests, with real times and IDs.

## Layout

The repository is an npm workspace. Run every command above from the root:
it delegates to the right package.

| Path | Contents |
| --- | --- |
| `packages/server/` | The API server, `@reincarn8/server` |
| `packages/sdk/` | The TypeScript SDK, `@reincarn8/sdk` |
| `packages/web/` | The trace viewer, `@reincarn8/web` (React, Vite) |
| `packages/cli/` | The `reincarn8` command line, `@reincarn8/cli` |
| `packages/mcp/` | The MCP server that lets a coding agent read traces, `@reincarn8/mcp` |
| `python/` | The Python SDK, with its pytest plugin for cassette tests |
| `examples/basic-agent/` | An example agent traced with the SDK, a script that replays it, and its cassette test; also a recorded Claude Agent SDK run to view with no CLI or key (`npm run claude-agent -w examples/basic-agent`) |
| `examples/study-agent/` | A Vercel AI SDK agent on a local model, with cassette and replay tests |
| `examples/python-weather-agent/` | The weather agent in Python: record, replay from the failed call, and a cassette test |
| `examples/python-openai-agents/` | The weather agent on the OpenAI Agents SDK: record, replay from the failed tool call, and a cassette test |
| `actions/replay-tests/` | The GitHub Action that runs cassette tests and summarizes them |
| `scripts/` | `with-env.mjs` (set variables portably in npm scripts), `pack-test.mjs`, `self-host-smoke.mjs` (`npm run self-host:smoke`), `capture-demo.mjs` (`npm run demo:capture`, the README's screenshots and GIF) and `test-wiring.test.mjs` (every test file is run by its workspace's test script) |
| `docs/` | The vision, the ingestion contract, replay, testing, the integrations and their guides, releasing, and screenshots |

The server source is under `packages/server/src/`.

| Path | Contents |
| --- | --- |
| `modules/tracing/` | Span validation, ingestion, trace queries, tree building, cursors, cassettes, the trace diff |
| `modules/accounts/` | Accounts, sessions, workspaces, invites and reset links, and the viewer's own routes under `/api` |
| `modules/auth/` | API keys, the first key, and the middleware that checks a key or a session |
| `modules/otlp/` | `POST /otlp/v1/traces`: OTLP JSON and protobuf, converted to spans |
| `modules/pricing/` | The price table, your own prices file, and cost estimates |
| `modules/retention/` | Deleting traces older than `REINCARN8_RETENTION_DAYS` |
| `modules/usage/` | Counting what each project records and keeps, and a workspace's limits |
| `middleware/` | The shared JSON error handler |
| `shared/` | Errors, JSON types and request validators used by every module |
| `config/` | Database pool, migration runner, limits, and loading the root `.env` |
| `web/` | Serving the built viewer, and the security headers |
| `scripts/` | The admin commands: `npm run keys:create`, `keys:revoke`, `users:reset` and `traces:prune` |

Migrations live in `packages/server/migrations/`. `002_create_tracing_tables.sql` maps
every span column to its OpenTelemetry GenAI attribute.

## Contributing

Bug reports, questions and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. See [LICENSE](LICENSE).
