# Changelog

User-visible changes to every part of this repository: the server, the web UI, the TypeScript SDK (with
`@reincarn8/cli`, `@reincarn8/mcp` and the `replay-tests` GitHub Action), the Python SDK, and the examples and docs.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). A release moves its entries out of
Unreleased into a section of its own (see [docs/RELEASING.md](docs/RELEASING.md) and
[python/RELEASING.md](python/RELEASING.md)):
- `[<version>]` is a release of the npm packages, with the server, the web UI, the examples and the docs as they were then;
- `[python-v<version>]` is a release of the Python SDK.

## [Unreleased]

### Server

#### Added

- Scores: whether a run was good or bad, which its status does not say. `GET` and `POST /v1/traces/:traceId/scores` read and give them, `GET /v1/traces` takes `score=good`, `bad` or `none`, and `GET /v1/trends` counts both. See [docs/SCORES.md](docs/SCORES.md).
- An alert can wait for runs that are scored bad. See [Alerts](docs/SELF_HOSTING.md#alerts).
- **Download the runs** has the scores of each run, and `import` gives them to the runs on another server.
- Signing in with Google, beside GitHub or alone, for a server that several teams share. Set `REINCARN8_GOOGLE_CLIENT_ID` and `REINCARN8_GOOGLE_CLIENT_SECRET`. See [Signing in with GitHub or Google](docs/SELF_HOSTING.md#signing-in-with-github-or-google).

#### Changed

- The server's own address, posted in a chat, has a preview. It answered a chat that looked for one with a 404.

### Web UI

#### Added

- **Good** and **Bad** on a run's page, with a note. The list shows which runs are marked and filters by it, and **Trends** says how many were good. Scores sent from code are shown too.
- **Alerts** has a new choice, **Runs are scored bad**.
- **Continue with Google**, on a server that has it set up. **Your account** connects the other of GitHub and Google to the same account, and disconnects it.
- **Load sample runs**, on the page of the first run, in an empty list and under a list of up to five runs, for someone with an account and no agent at hand: a run that failed, its replay with the fix, one that went in circles and one with many model calls. A note over the list says where to start, and deletes them again. They count towards a workspace's limits as any run does, and set off no alert.
- **Set up an agent**, above the list of runs and on the page of API keys: the key and the lines to add for the next agent. The page with them was only there until the first run, and then sent its reader away.
- A new API key is shown with the server's address, which the SDK needs as well.

#### Fixed

- The list that the first run leads to could still say for some seconds that there are none.
- On a laptop's screen the menu beside the page had a scroll bar for a few pixels. It now gets denser a little earlier, and the bars inside a page have its colours.
- The menu of one's account broke an email address of usual length in two.

### TypeScript SDK

#### Added

- `r8.score(traceId, { name, good, value, note })` says from your code whether a recorded run was good.
- The Vercel AI SDK integration is tested with `ai` 6 as well as 7, and its types fit both. With `ai` 6, TypeScript refused `reincarn8Middleware()`.
- `reincarn8 import` gives the runs their scores, but for those they have.

#### Fixed

- A replay of an AI SDK run whose model wrote drafts before its structured answer failed with `NoObjectGeneratedError`, because it parsed the drafts as well. OpenAI's newer models do that. The run has to be recorded again with this version.

### MCP server

#### Added

- `list_traces` says which runs are scored good or bad, and lists only those with `score`. `get_trace` shows each score of a run, and why.
- `compare_traces` shows where two runs go apart, and each step that differs. `list_traces` finds a run's replays with `replayOf`.
- `test_snippet` gives the test that replays a run offline, as **Make this a test** does in the viewer.

### Python SDK

#### Added

- `r8.score(trace_id, name, good, value=None, note=None)` says from your code whether a recorded run was good.
- `python -m reincarn8 import` gives the runs their scores, but for those they have.

## [0.6.0] - 2026-12-30

### Server

#### Added

- Removing someone can revoke the API keys they made, in the same step: the question before it says how many of them work, and has a box for it. Unless it is ticked, those keys go on working, as before.
- Signing in with GitHub, for a server that several teams share. Set `REINCARN8_PUBLIC_URL`, `REINCARN8_GITHUB_CLIENT_ID` and `REINCARN8_GITHUB_CLIENT_SECRET`, and people sign in with GitHub in place of a password. Everyone who signs up gets a workspace of their own, or joins the one they were invited to; `REINCARN8_SIGN_UP=invited` lets in only those with an invite. Without these settings a server signs people in with a password, as before. See [Signing in with GitHub](docs/SELF_HOSTING.md#signing-in-with-github-or-google).
- With GitHub, people make more workspaces, rename, leave and delete them, and delete their account with everything they own.
- `REINCARN8_TERMS_URL` and `REINCARN8_PRIVACY_URL` link your terms and privacy policy where people sign up with GitHub.
- Limits for each workspace, on a server that several teams share: `REINCARN8_WORKSPACE_STEPS_PER_MONTH`, `REINCARN8_WORKSPACE_STORAGE_MB` and `REINCARN8_WORKSPACES_PER_PERSON`. A workspace at a limit gets `403` with the reason, and its agents go on. Without these settings there are no limits, as before. See [Limits for a workspace](docs/SELF_HOSTING.md#limits-for-a-workspace).
- `REINCARN8_STORAGE_MB` limits what all workspaces keep together.
- The owner of a workspace can delete runs: one, or a project's by their age.
- A paid plan, for a server that several teams share: whoever owns a workspace pays at [Polar](https://polar.sh), and their workspaces get the limits in `REINCARN8_PAID_STEPS_PER_MONTH` and `REINCARN8_PAID_STORAGE_MB`, and keep their traces for `REINCARN8_PAID_RETENTION_DAYS`. A server without `REINCARN8_POLAR_ACCESS_TOKEN` and the settings beside it sells nothing. See [Selling a paid plan](docs/SELF_HOSTING.md#selling-a-paid-plan).
- `GET /v1/traces` takes `from` and `to`, for the runs of a time, and `contains`, for the runs with a text in one of their steps: in a prompt, an answer, a tool's result or an error. Each run then says in which step, and what is there. See [Searching the spans](docs/INGESTION_API.md#searching-the-spans).
- `GET /v1/trends`: how many runs of a project there were in a time, how many failed, what they cost and how long they took, by the hour or the day and by name. See [GET /v1/trends](docs/INGESTION_API.md#get-v1trends).
- `POST /v1/test-runs` keeps what cassette tests came to in CI, and `GET /v1/test-runs` lists it, with what failed and why. See [POST /v1/test-runs](docs/INGESTION_API.md#post-v1test-runs).
- Alerts: a message in Slack or Discord when a project's runs fail or cost too much, with a link to one of them. `REINCARN8_ALERT_ORIGINS` adds other servers that take Slack's format. See [Alerts](docs/SELF_HOSTING.md#alerts).
- Everyone in a workspace can share a run: a link that shows it to anyone who has it, without an account, until someone stops it or the run is deleted. See [Sharing a run](docs/SELF_HOSTING.md#sharing-a-run).
- Everyone in a workspace can download its runs in one file, and [record them on another server](docs/SELF_HOSTING.md#moving-runs-to-another-server).

#### Changed

- Without `DATABASE_URL` the server says so and does not start. It started before, looked healthy and failed every request. `PGHOST`, `PGDATABASE` or `PGUSER` in its place still work.
- The warning about a reverse proxy says how many addresses `X-Forwarded-For` had, which is the number for `REINCARN8_TRUST_PROXY`.
- The server counts what each project records and keeps. The first start of an upgraded server reads every span once to count what is there.
- A workspace can have 200 projects, and a project 100 working API keys. `npm run keys:create` is not limited.
- Projects, API keys, people and invites belong to a workspace, and a person sees only the workspaces they are in. An upgraded server has one workspace with everything in it, and works as before.

#### Fixed

- When nobody answers at the database's address, the server's messages say which addresses it tried. They were empty.

### Web UI

#### Added

- **Trends**: a project's runs over the last day, week, month or three, or between two days: how many there were and failed, what they cost and how long they took, against the time before, for every agent or for one.
- **Tests**: every run of a project's cassette tests in CI, and for each which tests failed and why, and what is new or fixed since the run before.
- The list of runs can be searched by what any step says, with **Every step** beside the search box: each run found shows the step and the words, and opens at that step. It can also be narrowed to when the runs started.
- **Usage**: what each project recorded this month and what it keeps, against the workspace's limits if the server has some, a way for the owner to delete a project's older runs, and **Download the runs**.
- It also shows the plan of a workspace, on a server that sells one, with the way for its owner to pay for it at Polar, and to change or cancel it.
- **Alerts**: adds an alert, lists them with what became of the last message, and deletes them.
- **Share** on a run's page, and **Shared runs**, with every link of the workspace.
- **Delete** on a run's page, for the owner.
- A notice over the list of runs while a workspace is at its limit.
- The website has **Sign in**, for people with an account on the hosted Reincarn8. From the viewer, **Docs** and **Reincarn8 website** lead back.

#### Changed

- One menu for the whole viewer, at the left: a project's traces, trends, tests and API keys, then what belongs to the workspace, then your account. It takes the place of the links in the header and of the second menu in Settings. On a narrow window only its icons show, and on a phone it opens with **Menu**.
- Every page starts at the same edge, with its title, what it is for and its button in one row.
- Where the SDKs' own default address is not the server's, **Record your first run** gives the server's address and the key together, to copy in one go.
- A new API key is hidden until you press **Show**, so that it is not in a screenshot or on a shared screen. **Copy** takes all of it either way.

#### Fixed

- The page that compares two runs no longer scrolls past its own end, and at narrower widths its details keep room for whole words.

### TypeScript SDK

#### Added

- `mask`: hides secrets and personal data in inputs, outputs, attributes and error messages before they are recorded. `createMask()` hides API keys, tokens, passwords, private keys and card numbers, and on request email addresses, the values of property names you give and every match of your own patterns; or pass a function. The agent, its tools and the model get the values as they are, and a replay with the same mask matches.
- `wrapChatOpenAI(model)`: records and replays LangChain.js's `ChatOpenAI` and `AzureChatOpenAI`, which take no client of yours, and the models `bindTools`, `withConfig` and `withStructuredOutput` make from them.
- `list_traces`, in `@reincarn8/mcp`, takes `contains`, `from` and `to`, so a coding agent can find the run with a customer's id or an error in it.
- The `replay-tests` action takes `server` and `api-key`, and then sends the results to your server, which keeps their history. See [Keep the results](docs/TESTING.md#keep-the-results).
- `reincarn8 import <file>`, in `@reincarn8/cli`: records the runs of a file from **Download the runs** in the project of your API key.

#### Fixed

- A run is no longer lost when the server is still starting: a free host that sleeps when nobody uses it, a restart, a deploy. After a `502`, `503` or `504`, a batch is kept and tried for a minute. The SDK gave up after 3 tries in about 3 seconds. A new problem type, `server_unavailable`, says that sending goes on.
- When a server answers `502`, `503` or `504` without a reason of its own, a replay, `reincarn8 pull`, `reincarn8 import`, `reincarn8 doctor`, the MCP server and the viewer say that it may still be starting, and to try again in a minute. `doctor` asked whether it was a Reincarn8 server.
- `r8.shutdown()` waits for the server also when it is called while a retry is waiting. The process could end during that wait.
- A replay serves the OpenAI client's `chat.completions.parse()` and `responses.parse()`, and the turns of Anthropic's `beta.messages.toolRunner()` and `beta.messages.thread()`. They were recorded, but a replay of them stopped with "`_thenUnwrap` is not a function" or "`_responseProps` is not a function".

## [python-v0.3.0] - 2026-12-30

### Python SDK

#### Added

- `mask`: hides secrets and personal data in inputs, outputs, attributes and error messages before they are recorded. `create_mask()` hides API keys, tokens, passwords, private keys and card numbers, and on request email addresses, the values of names you give and every match of your own patterns; or pass a function. It hides the same texts as the TypeScript SDK's.
- `python -m reincarn8 import <file>`: records the runs of a file from **Download the runs** in the project of your API key, as the TypeScript command line does.

#### Fixed

- A run is no longer lost when the server is still starting: a free host that sleeps when nobody uses it, a restart, a deploy. After a `502`, `503` or `504`, a batch is kept and tried for a minute. The SDK gave up after 3 tries in about 3 seconds. A new problem type, `server_unavailable`, says that sending goes on.
- A program that ends without `r8.shutdown()` now says how many spans it could not send when the server has not answered within 5 seconds. They were dropped without a word.
- When a server answers `502`, `503` or `504` without a reason of its own, a replay, `pull`, `import` and `doctor` say that it may still be starting, and to try again in a minute. `doctor` asked whether it was a Reincarn8 server.

## [0.5.1] - 2026-12-27

### TypeScript SDK

#### Fixed

- Streamed `chat.completions` calls made with `openai` 7.80.0 or later are recorded again. That release reads a chat stream in a way `wrapOpenAI` did not see, so such a call left no span and no warning, and a replay of it stopped with "has no recorded counterpart". The calls themselves were not affected. (#243)

## [0.5.0] - 2026-12-27

### Server

#### Added

- Accounts. While nobody has one, each start of the server prints a link that makes the owner's, once, for 7 days; after that a person signs in with an email and a password, and reads every project on the server without an API key. Passwords are stored as scrypt hashes, a session's cookie lasts 30 days, wrong passwords are limited to 10 a minute per address and per account, and only the server's own pages can use the new `/api` routes. `npm run users:reset -- --email <address>` prints a link that sets a new password. SDKs, the CLI and the MCP server keep using API keys. (#238, #240)
- API keys with a name, who made them and when they were last used, made and revoked without a terminal; and people, who join with an invite link that works once, for 7 days. The owner of a server adds and removes people and revokes any key; a member makes and revokes their own. `npm run keys:create` takes `--name`. (#239, #241)

#### Fixed

- Both compose files pass the server's optional settings on: `REINCARN8_CORS_ORIGINS`, `REINCARN8_ESTIMATE_COSTS`, `REINCARN8_INGEST_RATE_LIMIT`, `REINCARN8_RATE_LIMIT`, `REINCARN8_RETENTION_DAYS` and `REINCARN8_TRUST_PROXY`, set in the shell or in an `.env` file beside the compose file. Before, the container never saw them. If your `.env` already sets one, it takes effect the next time you run `docker compose up` with the new file. Check `REINCARN8_RETENTION_DAYS` first: it deletes older traces for good. (#234)

### Web UI

#### Added

- Signing in, with an email and a password and no API key: pages that create the owner's account, sign in, join with an invite, and choose a new password from a reset link. A signed-in person changes project in the header and makes new ones there, and a link to a run opens whichever project it is in. A new server or project opens on "Record your first run": its API key, the lines to add in Python or TypeScript, and the wait for the run, which then shows by itself. (#240)
- Settings, for a signed-in person: a project's API keys, with who made each and when it was last used, made and revoked on the page; the people on the server, whom its owner invites, sends a link for a new password, and removes; and your account, with its name, email and password, and a way to sign out everywhere. The header has links to the runs and to Settings. (#241)
- The demo site has a setup page: start a server with Docker, open the viewer and record a first run, with the commands for Windows, macOS and Linux, in Python and TypeScript. The site's setup links go there, no longer to GitHub. (#235)
- The demo site's viewer has a Home button, which goes back to the first page. (#236)
- The demo site has the docs, as pages of its own: how replay works, runs as tests, costs, self-hosting, the packages, every integration and the HTTP API. The site and the demo's viewer link there, no longer to GitHub. (#237)

#### Changed

- Without an API key saved in the browser, the viewer opens on creating an account, or on signing in, no longer on Connect. API keys still work there: Connect is linked under both forms, a key saved before keeps working, and so does a `/connect#key=` link. (#240)

## [0.4.0] - 2026-12-26

### Server

#### Added

- Rate limits, in the server's own memory: 30 requests a minute with a wrong or missing API key per address, refused before the database lookup; and per API key, 1,200 span exports a minute (`POST /v1/spans` and `POST /otlp/v1/traces` together, `REINCARN8_INGEST_RATE_LIMIT`), 120 diffs, cassettes and whole traces with payloads, and 600 other reads. A request over a limit gets `429` with `Retry-After`, which both SDKs' exporters wait out, so a burst loses no spans. `REINCARN8_RATE_LIMIT=off` turns them off. Behind a reverse proxy, `REINCARN8_TRUST_PROXY` takes a client's address from `X-Forwarded-For`, which otherwise counts for nothing. (#227)
- `GET /healthz` callers share one database check a second. (#227)

#### Changed

- CORS allows no other origin by default: only the UI the server serves can call the API from a browser. `REINCARN8_CORS_ORIGINS` lists other origins, or `*` allows any, as before. (#227)
- A query waits at most 10 seconds for a database connection, then the request fails with a 500, instead of waiting forever. (#227)
- Runtime packages: express 5.3.0 and pg 8.23.1, minor and patch updates. (#230)

### Web UI

#### Changed

- The demo site opens on a landing page: what Reincarn8 does, shown on one example run, how to add it to an agent, and what it is not for. A button on its first screen opens the recorded runs, which are at `/traces`; links to a run, a comparison or the connect page work as before. (#225, #226)
- The viewer has the landing page's look: its colours, fonts and buttons, and a timeline that is dark in both themes. The ways back to the list are buttons too. A button in the header switches between the light and the dark theme; until you use it, the viewer follows the system's setting. On the demo site the choice holds on the landing page too. (#226, #231)

### TypeScript SDK, CLI and GitHub Action

#### Fixed

- The GitHub Action passes the report folder to its summary step through the environment, not written into the step's shell script, so a folder name with a quote or `$( )` in it cannot run as a command. (#228)

### Examples and docs

#### Changed

- The release guides, [docs/RELEASING.md](docs/RELEASING.md) and [python/RELEASING.md](python/RELEASING.md), hold for any version and list every place a release changes. `node scripts/version-pins.mjs`, run in CI and before publishing, fails when one of them still names another version. (#224)
- The README's screenshots and its demo GIF show the viewer's new look. (#229)

## [python-v0.2.0] - 2026-12-25

### Python SDK

#### Added

- A replay run by another client than the one the agent is traced with says so. A warning is logged at the first span another Reincarn8 client opens during a replay; and when the replay diverges (`missing_call` or `replay_point_not_reached`), a new `other_client` divergence comes first, telling you to replay with the agent's own `r8`. A replay that matched stays clean, so two clients can still be used on purpose. A cassette test that records nothing says the same before failing, and writes no cassette. The TypeScript SDK does the same from 0.3.0; the messages are contract fixture cases. (#215)

## [0.3.0] - 2026-12-25

### Web UI

#### Changed

- On a comparison, the status, path, arguments and wording counts say what they mean, and "Hide wording-only changes" shows only when there are any. (#218)
- After a link to another page, the keyboard's focus is on that page. The arrow keys switch between TypeScript and Python in the code dialogs. (#218)

#### Fixed

- A replay's page no longer moves when the name of the run it replays arrives, by 48 px on a phone. (#217)

### TypeScript SDK, CLI and GitHub Action

#### Added

- `@reincarn8/mcp`, an MCP server with which a coding agent finds a failed run, reads the step it failed at and gets the script that replays it from there. It only reads. Setup is in [its README](packages/mcp/README.md). (#216)
- `r8.replay`, `r8.findBreak` and `cassetteTest` say when the agent's calls went through another Reincarn8 client than the replaying one: an `other_client` problem reported to the replaying client's logger at the first such span, and, when the replay diverges, an `other_client` divergence first (a new `ReplayDivergenceKind`). A replay that matched stays clean. A cassette test that fails this way no longer suggests recording again, and an empty recording's error gives the same hint. (#215)

### Examples and docs

#### Changed

- The README's comparison and trace screenshots and its demo GIF show the current interface: the comparison's counts with their meaning, and the line that says a failed call was recovered. (#222)

## [0.2.0] - 2026-12-25

The first release on npm.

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

- The server and the viewer are published as a Docker image, `ghcr.io/harshdeepsingh888-ps/reincarn8-server`, for x86-64 and ARM: `edge` from `master`, and each release's version and `latest`. `docker-compose.image.yml` runs it with its database, without a clone (docs/SELF_HOSTING.md). (#213)
- `GET /v1/traces/:traceId?payloads=false`: each span's `unservable`, why a replay could not serve its recorded result (null when it could), so a client can say beforehand that the SDK would refuse a replay. The rule is the SDKs', checked against the shared `fixtures/contract/unservable.json`; outputs are still not read. (#191)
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

- `GET /v1/diff` of a replay that stopped says where and why. A call the replay blocked (`ReplayDivergenceError` or `ReplayBlockedError`) is an `arguments` divergence when its input differs, and its ancestors that failed with the same error are no longer counted as `status` divergences. When the replay's run ended in an error, the recorded spans it never reached are the new state `not_run` (counted in `counts.not_run`), not `removed` path divergences; a blocked call with the recorded input is `not_run` too. (#143)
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
- A trace's outline and the diff read no payloads but the ones they return: what they need of each span's payloads (its size, the MD5 of its input and output, and a few facts about their shape) is stored with the span, as generated columns (migration 011). The outline of a 10,000-span trace with 20 KB model payloads went from about 1 s to about 20 ms in the database, and the diff's span query likewise. (#130)

  > **Upgrade:** migration 011 rewrites the `spans` table once, holding a lock. Ingest waits meanwhile, so an SDK's batch can time out and be dropped if the migration takes longer than its retries. Measured: about a minute per 1.5 GB of `spans` table. It needs free disk about the size of that table. On a large database, stop your agents while the server upgrades, or accept the gap.

- A trace with thousands of failed calls opens in a fraction of the time: the failure point and the provider-error signal no longer compare every failed call with every other span under its parent. A flat trace of 12,000 spans went from about 3 s to under 0.4 s in the server. Same results, checked against the previous code on random traces. (#131)

- Large `/v1` answers go gzipped to clients that accept it: a body of 16 KiB or more, at level 1 on the thread pool. A 10,000-span trace outline of 5.4 MB is about 0.36 MB on the wire, for about 30 ms of compression. Clients that do not ask, such as Python's `urllib` (the Python SDK and the examples), get the body as before. See docs/INGESTION_API.md, "Conventions". (#133)

#### Fixed

- The server's and the SDK's scaling tests no longer fail on a noisy CI runner: each size takes the best of 5 runs, and a ratio over the limit is measured again (up to 3 tries) before the test fails. The bound at 4× tightens from 10 to 8, so a quadratic still fails every try. (#175)
- `repeated_llm_call` groups calls by model and input: one prompt sent to several models in turn (an ensemble, a judge, a comparison) is no longer flagged as a loop. Calls with no model recorded still group by input alone. (#169)
- Ingesting a batch no longer slows down as the database grows. With planner statistics from a smaller table, as between autoanalyze runs on a growing one, the trace summary query read every stored span, of every project, on every batch: 50 clients sending traces in parts fell from about 16,000 spans/s to 1,400–2,100 at 440,000–640,000 stored spans. It now reads only the batch's traces. Ingest and the trace reads also turn JIT off in their own transactions (`SET LOCAL jit = off`), for connections the server's per-connection setting does not reach, such as behind PgBouncer in transaction mode, where compiling the summary query cost about 0.65 s a batch at a million spans. (#154)
- A full replay (`r8.replay` with no `fromSpanId`, which is what every `cassetteTest` replay is) is linked to the trace it replays. Its root span has no `reincarn8.replay.from_span_id`, and the server used to keep lineage only when both IDs were there, so the replay got `replayOf: null`: no banner or "Compare with source" link, missing from the source's `?replayOf=` list, and `/v1/diff` called the pair unrelated. Now `replayOf.spanId` is `null` for a full replay, and the web says "A full replay of …: every recorded call served". Migration 012 relaxes the lineage check and links full replays already stored; a `from_span_id` that is present but malformed still means no lineage. (#138)
- `npm start` without a build stops with `Reincarn8 is not built yet: run npm run build in the repository root, then npm start.` (exit 1) instead of Node's `MODULE_NOT_FOUND`: a dependency-free `prestart` check in `packages/server/scripts/check-built.mjs`. The Docker image deletes the hook, as its `CMD` runs `node dist/server.js` and its `dist/` is always built. (#128)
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

- A shared link to the demo has a preview: a picture, and a title and description for each recorded run. (#214)
- The browser tab has the page's name: the trace's, with "(replay)" for a replay, or what is compared. (#214)
- On a replay's page, the steps served from the recording are marked "served", in the tree and in the span's panel. (#211)
- "Replay from here" gives its code in Python too, in the same tabs as "Make this a test", and the language picked in one opens in the other. (#210)
- The demo guides a first visit: its first page says what Reincarn8 does and which run to open first, that run has a guide of three steps, and the replay dialog links to the replay the demo has recorded and to the comparison. It has no Live or Refresh, since nothing new comes in. (#207)
- The demo has two more runs: one that fails (`demo-failed-booking`: a tool times out three times and the agent gives up) and one that loops (`demo-looping-agent`: the same search five times, flagged as a repeated tool call). `demo-research-agent` can now be replayed and made a test. The runs it had keep their links. (#203)
- "Replay from here" says when the SDK would refuse the replay: it names the first call that cannot be served and why, and offers to replay from that call instead. "Make this a test" says so too, for the replay of a failed run (#191) and for the test of one that succeeded (#194).
- A read-only demo of the viewer that needs no server (`npm run build:demo`): the example agent's run, its replay and their diff, and a run with many LLM calls, recorded from a real server in CI (`npm run record:demo`) and served under `/reincarn8/` for GitHub Pages (`.github/workflows/pages.yml`). Replay, Make this a test and Connect say they need your own server. The normal build is unchanged. (#163)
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

- The viewer's links to the docs point at the `v0.2.0` tag (`DOCS_REF` in `src/lib/repo.ts`), so they describe this release. (#161)

- **Make this a test** installs the packages from npm and PyPI: the TypeScript tab shows `npm install --save-dev @reincarn8/sdk @reincarn8/cli` and pulls with `npx reincarn8 pull <traceId> -o <file>`, and the Python tab shows `pip install reincarn8` before `python -m reincarn8 pull`. Before, the dialog said the packages were not on npm or PyPI yet and ran the CLI from a clone of Reincarn8. (#161)
- The span panel says in words when a failed call was recovered: a phone has no hover for the badge's title. (#211)
- The replay code in "Replay from here" and "Make this a test" is a whole script, the one `docs/REPLAY.md` starts with: it imports the agent and the `r8` the agent is traced with, and in TypeScript it flushes at the end, so that a short script sends the replay. (#210)
- `docs/REPLAY.md` and `docs/TESTING.md` in the "Replay from here" and "Make this a test" dialogs, and beside a "Make this a test" that is off, are links to those pages. (#207)
- The diff of a replay that stopped shows the spans it never ran as one row, "The run stopped here: the recording's N later spans were not run", opened to list them greyed; its first and last are named as the SDKs name calls (`the 3rd llm "chat" call`). A full replay that stopped says so on the diff page ("stopped early: N recorded spans were not run"), and the trace page's full-replay banner now reads "its calls are served from the recording". The page opens on the first divergence when no row is in the URL (or on where the run stopped, when that is the only difference), and a row whose input differs shows the input diff first. (#143)
- Costs are shown down to $0.00000001 (the floor was $0.000001). (#17)
- A replay whose source trace is gone says that it may have been deleted. (#31)
- Trace detail: on a run that finished with failed spans along the way (all recovered), the jump button is neutral, not red, and reads **Jump to first failed span**; it selects the earliest failed span by start time, then sequence. A failed run keeps **Jump to failure**, and a trace with no failed span shows no jump. The span panel of a failed span the run recovered from shows the tree's amber **↻ recovered** marker beside its Error pill. (#90)
- Usage that is a total over the spans below (an agent span summing its model calls) is marked Σ in the span panel and the diff, and the replay dialog counts it once. (#118)
- The trace detail and diff pages load on first visit, in their own chunks: the first page loads about 396 kB of JavaScript instead of 515 kB. A page that can no longer be loaded, because the server was upgraded while the tab was open, asks for a reload instead of showing an error. (#120)

#### Fixed

- A link to a run or a comparison in the demo answers 200, not 404. (#214)
- In the demo, a run's guide and list of replays come with the page, and no longer push its tree down a moment later. A trace's replays are asked for together with it. (#211)
- "Replay from here" gives the served steps' cost when some of them are tools, which record none; only a model call or a span with tokens leaves it unknown. When nothing would be served it says that the whole run is live, not "0 steps (0 tokens, $0)". (#211)
- On a phone, the app's header no longer covers the title and the close button of a "Replay from here" dialog. (#210)
- On a phone or any window narrower than 64rem, selecting a span or a diff row scrolls to its details, which are below the tree there; "Back to the tree" returns to the row. Before, nothing on the screen changed. "Jump to first divergence" now brings its row on screen at every width, though it is selected on arrival, and "Replay from here" and "Make this a test" say why they are off in text next to the button, which can be focused. (#201)
- **Make this a test** points to docs/TESTING.md after the reason when it is off, and the guide says when that is. (#198)
- **Replay from here** is off, with the reason, on every span of a trace that can't be replayed at all: one where some span has no sequence number, or where two have the same one. Before, it was offered from any other span, and the SDK then refused the replay. **Make this a test** follows the same rule and shows the same reason; it did not notice a repeated number. (#196)
- In a cost estimate's breakdown, the amounts line up at the decimal point, with the = signs in a column. (#185)
- The diff reads on a phone: the tree shows every span's name with its badges clear of the durations, the totals stack their labels above the values, and the selected pair gives Base and Head the width, with each change under Head and span ids on one line. (#171)
- Signal chips of one kind name their first span, e.g. "Repeated LLM call ×3 · plan", so they can be told apart. The diff page's totals fit a phone without sideways scroll. The demo's cost run no longer shows false loop signals. (#169)
- The trace list shows each name in full at every width: below 768 px (phones, also on their side) only Status, Name, Duration and Errors, with the cost under the name, which wraps instead of being cut to two letters; Tokens and Cost come in from 768 px, Started and Spans from 1024 px. A name cut short on a wide screen shows in full on hover. The demo's banner link and Run your own stay on one line. (#167)
- The demo's Pages workflow (`.github/workflows/pages.yml`) parses: its "Pages is off" summary line was invalid YAML, so GitHub rejected the workflow and ran no job. (#164)
- A span nested deep in the tree keeps room for its name. Rows were indented 14 px a level with no limit, so in a 2,000-deep chain the deepest rows showed nothing at all. The span tree and the diff tree now indent at most 4 levels, and a deeper row shows its depth in the indent ("↳1,999"); screen readers still get the true level. The trace page's Span column is at least 340 px wide (at most 70% of the tree), so a name keeps 120 px at 1024 px wide too. The time axis above the waterfall hides a label that would touch its neighbour, instead of printing them over each other, and in a narrow diff row the "first divergence" badge shrinks to a flag (its words in the title and the row's label). (#159)
- **Make this a test** gives the Python test `compare_output=True` wherever the TypeScript one sets `compareOutput: true` (no returned text to check): the recorded output against the replay's, now that the Python SDK compares it (#155). The dialog, TESTING.md and README also say that the pull reads its key from your shell or from a `.env` file in the folder you run it from. (#157)
- **Make this a test** gives Python the cassette path the `reincarn8_cassette` fixture reads since #140, `tests/cassettes/<test file stem>/<test name>.json`. Its `pull` command wrote `tests/cassettes/<test name>.json`, so the generated test found no cassette. (#144)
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
- The trace tree's "no $" marker, and the header's jump to the first unpriced call, leave out an LLM span whose usage is a total over the spans below it, as the trace's count does. (#127)

### TypeScript SDK, CLI and GitHub Action

#### Added

- `wrapGenAI` traces and replays Gemini calls made with Google's `@google/genai` client, on the Gemini API or Vertex AI: `generateContent`, `generateContentStream` and the chats built on them. Tokens count thinking and tool-use tokens, so the server's Gemini estimates apply. A replay returns the whole recorded response, or a stream's chunks as they came, from two attributes the span keeps beside its output (`reincarn8.genai.response` and `reincarn8.genai.chunks`); a call is refused when `maxPayloadBytes` cut either. Automatic function calling is one span whose usage is the last request's only, and the span says so (`reincarn8.genai.usage_scope`). The span and cost shapes are in `fixtures/contract/genai-calls.json` and `genai-cost.json`, for the Python SDK to build against. `@google/genai` 3.12.0 is a test-only dev dependency; the SDK still has no runtime dependencies. (#182)
- `reincarn8 doctor` checks a setup, one `ok` / `warn` / `FAIL` line per check, in the same order and words as `python -m reincarn8 doctor` (#176): the server URL and where it came from (the shell, `./.env` or the default), whether `GET /health` answers within 3 seconds (with the quickstart's start commands when it doesn't), whether `REINCARN8_API_KEY` is in the shell, only in `./.env` or missing, whether the server accepts it (`GET /v1/pricing`), the transport, `REINCARN8_RECORD`, and the versions. It never prints any part of the key, never follows a redirect, and over plain `http://` to another machine it doesn't send the key unless given `--allow-insecure`. It exits 0 with warnings, 1 when a check fails and 2 on wrong arguments. Both CLIs print the same help again, and `fixtures/cli-help-cases.json` covers `doctor --help`. (#180)
- "Try it offline" in the SDK's README: a small agent whose model is a plain function wrapped as an `llm` span, and a `node:test` test with `cassetteTest`, recorded, replayed and broken in two minutes with no server, key or network, as in the Python README. The root README links to it. A test walks it as written against the built SDK, compares its quoted failure with the run's, and fails if anything calls `net.connect` or `net.createConnection`. The first time a process records a cassette, `cassetteTest` writes `reincarn8: recording cassettes (missing, from REINCARN8_RECORD)` to stderr (`from the record option` for a test's own `record`); a replay prints nothing. The line comes from `recordingHeader`, shared with Python's pytest header (`recording_header`) and checked in fixtures/contract/replay-messages.json. (#168)
- A contract for the cassette report, `fixtures/contract/cassette-reports.json`: 15 cases (a pass, an input mismatch, an extra and a missing call, an output change with and without `compareOutput`, each outcome change, a replay that fails as recorded, a served recorded failure, `expect` failing and holding, more than 50 divergences, and two recordings). Both SDKs' suites replay each case's cassette with a scripted agent through the real `cassetteTest` / `cassette_test`, and the report's status, failure, calls, divergences and divergenceCount must equal the case's, so the two reports cannot drift apart again. Tests only. (#158)
- `r8.flush(timeoutMs?)` and `r8.shutdown(timeoutMs?)` resolve to `true` once the spans queued so far are sent or given up on, or to `false` if `timeoutMs` passed first; sending goes on in the background. `shutdown` stops recording either way. (#135)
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

- `reincarn8 inspect` ends each line with the span's id, whole, in brackets (`  [ff04e73373a72785]`), to paste as `fromSpanId`; the Python CLI prints the same, and `fixtures/cli-inspect-cases.json` holds the new text. (#202)

- Development only: tsup, which builds the SDK and the CLI, uses esbuild 0.28.2 or later, through an npm override in the root `package.json`. `npm audit` no longer reports GHSA-g7r4-m6w7-qqqr, a flaw in esbuild's development server on Windows. No published file changes. (#178)
- CI tests the published packages on Node 20.0, the lowest version they declare, and runs their tests on the latest Node 20. (#151)
- `reincarn8 pull` writes the cassette as it encodes it, about 1 MB at a time, as the Python CLI does, and keeps the response text only until it is parsed: the whole file's text is never held in memory. The bytes are the same as before. A 10,000-span cassette (a 23 MB response) peaked at 172 MB and now at 146 MB. (#147)
- `reincarn8 pull --help` and `inspect -h` print the help and exit 0, as `--help` does, instead of an "Unknown option" error with exit code 2. A `--help` after `--` is still an argument. Both CLIs run the cases in `fixtures/cli-help-cases.json`. (#148)
- `reincarn8 inspect` draws at most 32 levels: a deeper span keeps that indentation and says `[depth N] ` before its kind, as the Python CLI does. It draws with a stack, so a 10,000-deep recording no longer overflows the call stack, and a flat trace no longer takes quadratic time. A cassette whose spans share an id (`span id "<id>" appears twice (spans <i> and <j>)`) or whose parents form a cycle (`… never reaches a root …`) is rejected by `inspect` and `pull`, with exit 1. (#142)
- `reincarn8 pull` says which server answered an unexpected status: `The server at <url> answered 503: …`. (#142)
- A failed `cassetteTest`'s first line says its cause, as the Python SDK's does: `cassetteTest "<name>": the replay differs from <file> (input_mismatch at the 2nd llm "chat" call, step 3 of 200)`, or the call the run stopped before, a skipped or new call, or the first failed check and how many more. (#142)
- Reports in `REINCARN8_REPORT_DIR` start with `"format": "reincarn8.cassette-report"` and `"version": 1`, list the first 50 divergences with `divergenceCount` beside them, and are named as the Python SDK names cassettes and reports (`cassette_file_name`), not lowercased: **report file names change**, from `weather-passes.json` to `Weather_passes-e5ee17d5.json` for a test named `Weather: passes`, so two tests whose names differ only in case or punctuation no longer write one report. A name of only letters, digits, `_`, `.`, `-`, `[`, `]` and `=` keeps its case and has no hash. The `replay-tests` action shows `divergenceCount` and still reads reports without it. (#142)
- Tests: the checks that a long replay, `r8.findBreak`'s candidates and the server's failure point and signals take linear time compare how the time grows from n to 4n (at most 10×; the deep candidates 8×, at most 40×; best of 3, alternating), instead of an absolute bound, so a loaded machine or CI runner does not fail them; they still catch a quadratic (ratios of 16 to 30 on the old code). The absolute bounds remain under `REINCARN8_PERF=1`. (#141)
- The replay's messages say what differed, byte for byte as in the Python SDK: an `input_mismatch` names the call, its step and the first place the inputs differ (`The 3rd llm "chat" call (step 5 of 200, recorded span …) has another input than the recording: at [0][1].content, recorded "You are a helper" vs now "You are a careful helper"`), with long strings that differ late shown from just before the difference, and the divergence carries `path`, `recorded` and `replayed`. `ReplayBlockedError` reads `The tool "lookup" would run live with a new input; add "lookup" to liveTools to allow it`. A failed `cassetteTest` drops the region from its lines in a full replay, folds the recorded calls the run never reached into one line, and lists at most 20 lines, "… and N more (all of them are in .failures)"; `.failures` and the report keep every divergence. (#136)
- A replay that diverges early in a long recording ends in time proportional to its length: each call it never made is placed among its recorded siblings in one pass, not by sorting them again per call. A 10,000-step run that diverged at step 3 took about 14 s to finish its replay; now 0.2 s, with the same divergences. `r8.findBreak` and `cassetteTest` find the calls inside a served call in one pass too, instead of walking each span's ancestors. (#137)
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

- A function wrapped with `r8.wrap` or `traceToolExecute` that returns a generator, a stream or another iterable with no value in its JSON was recorded as `{}`, and a replay served it. Its span now has no output and says why (`reincarn8.output.source` is `async_iterable` or `iterator`), and a replay that needs it is refused with `not_replayable` before it runs. Return an array to have the values recorded. A page of results that holds its `data` is served as before. A Vercel AI SDK tool whose streamed result was cut short by an abort is refused too. **Recordings made before this need recording again**; a cassette test whose run itself returns a generator fails until its cassette is. (#188)
- `traceTools` records and replays a Vercel AI SDK tool that streams its result (`execute` is an async generator): the output is the last value, a throw is the span's error, and spans opened in the generator are inside the tool's. Such a call was recorded as `{}` with status ok, so a replay could serve a silent success for a tool that had failed. **Recordings made before this need recording again**: they hold the `{}`. (#186)
- When the SDK disables itself because it has no API key and `./.env` has a `REINCARN8_API_KEY` with a value (the CLI reads that file, the SDKs only the environment), its warning adds: "REINCARN8_API_KEY is in ./.env, but the SDK reads only the environment: load the file first (node --env-file=.env, or python-dotenv's load_dotenv()), or pass apiKey/api_key." The SDK only checks that the value is non-empty: it never loads the file or shows the value, and a missing or unreadable `.env` adds nothing. The sentence comes from a builder shared by both SDKs (`dotenvKeyHint` / `dotenv_key_hint`, in fixtures/contract/replay-messages.json), and the file is read by the CLIs' rules (fixtures/cli-dotenv-cases.json). The READMEs say how to load a `.env`. (#170)
- A cassette test whose replay fails exactly as its recording did (the same error, no divergence) wrote a `passed` report while the test failed with the run's error, so the Action's summary could show a red job as passed. The report now says `failed`, with `failure` `the run threw <Type>: <message>`. The Python SDK already reported it failed; its `failure` now has the same wording (it was the error alone). (#156)
- The CLI reads `.env` with its own parser, the Python CLI's, on every Node version, so both CLIs read a file the same way. Node's `util.parseEnv` ignored `.env` before Node 20.12 and, on Node 20.20, read `export` lines with extra spaces and lines without `=` differently. (#151)
- A cassette or report write that fails part-way (a full disk, an error, Ctrl-C) no longer leaves a truncated file, or destroys the cassette that was there when `reincarn8 pull -o` or a re-record overwrites one. `cassetteTest`, its reports and `pull` write each file beside it as `.<name>.<pid>.tmp`, flush it to disk and rename it over the file, and remove the temporary file on any failure. Ctrl-C or SIGTERM while `pull` writes stops it the same way, with exit 130 or 143. Only SIGKILL, which cannot be caught, can leave the `.tmp`, never a partial file. (#149)
- `r8.findBreak` no longer fails with `RangeError: Maximum call stack size exceeded` on a recording nested more than about 8,000 spans deep: it walks the tree iteratively, as the Python SDK does, with no depth limit. (#141)
- When a server doesn't answer, `r8.flush()` waits for one batch's retries plus one request, not for every batch's retries. Once a batch has used up its 3 attempts (no answer, a network error, `408`, `429` or a `5xx`), the rest of that send is dropped without being tried, with one `export_failed` warning giving both counts, and the next send tries a single request before it retries again. Once the server answers, full retries resume. A flush to a server that accepted connections and never answered took 194 s for 1,000 spans; it is now bounded at about 33 + 10 s. (#135)
- `r8.findBreak` waits up to 30 s after each attempt for that attempt's replay trace to be sent. A replay ends its spans faster than they are sent, so a long search overflowed the queue and the replay traces its result links to lost their oldest spans. (#135)
- The span queue is bounded in bytes as well as in spans: `maxQueueBytes` (default 64 MiB) drops the oldest spans, as `maxQueueSize` does, and always keeps the newest. With inputs, outputs and attributes up to 1 MiB each, 10,000 queued spans could hold gigabytes. (#135)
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

### Examples and docs

#### Added

- A workflow, "Capture the README's visuals" (`.github/workflows/capture.yml`), runs `npm run demo:capture` on a throwaway database and uploads the three screenshots and the GIF as an artifact, for a machine without Docker. It is started by hand, and runs on pull requests that change the capture. docs/launch/demo-script.md says how to use it. (#183)

- Launch drafts for the owner to post: docs/launch/posts.md has two Show HN titles and a first comment, posts for r/LocalLLaMA and r/LangChain, and an X/Bluesky thread; scripts/launch-posts.test.mjs checks each against its limit (80 characters, 250 and 200 words, 5 posts of 280 characters). The blog draft gains the README's Try it lines and the record option, and every number in it is marked `<!-- check-number -->`. `npm run check:links` now counts only the relative links it checks. (#173)

- The README opens with "Try it": the demo in the browser, the offline first run (Python or TypeScript), then the 10-minute quickstart. `npm run check:links` (scripts/check-links.mjs, no dependencies) checks that every relative link in the READMEs, docs/ and actions/ names a file that exists, and that every `#anchor` matches a heading by GitHub's slug rule; CI runs it. It found no broken links. (#172)

- `python/README.md` opens with "Try it offline": a cassette test in two minutes with no server, no API key and no network. A small umbrella agent (a tool, and a model that is a plain function under `@r8.span(kind="llm")`) and a pytest test using the `reincarn8_cassette` fixture: record with `REINCARN8_RECORD=missing` (in PowerShell, a line that clears the variable again), replay, then change the prompt and see the `input_mismatch` it reports, quoted from a real run. The root README's Python section links to it. `tests/test_readme.py` walks the section as written in a fresh folder, with every socket connect failing, and checks the quoted failure against the run's. (#165)

- `docs/TESTING.md` is the complete reference for both SDKs' testing APIs: `CassetteTestOptions` (with `name`), `CassetteTestResult`, `RecordMode`, `CassetteTestError`'s `failures` and `replay`, `lineDiff`, and in Python `cassette_test`'s and `acassette_test`'s parameters, `CassetteRun`, the `reincarn8_cassette` fixture as a `CassetteRunner` with `cassette_path_for`, `record_mode()` and `RECORD_MODES`, `CassetteMismatch`'s fields, and each language's `OutcomeMatcher` and `RunOutcome`. `python/README.md` links it. Tests in both SDKs fail when a name `@reincarn8/sdk/testing` or `reincarn8.testing` exports is missing from it. (#124)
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
- A `## Python` section in the root README and an Install section in `python/README.md`. (#14)
- `npm run demo:capture` regenerates the README screenshots and a new hero GIF (`docs/screenshots/demo.gif`). `REINCARN8_CAPTURE_CHROMIUM` points it at another Chromium build. (#15, #18)
- `docs/COSTS.md`: how costs are estimated, the price sources and date, overrides, service tiers and the limits. (#17, #20)
- `examples/python-openai-agents`, an OpenAI Agents SDK weather agent: `main.py` records a run in which the tool times out once, `replay.py <trace_id>` replays it from the failed tool call with the tool fixed and prints the diff link, and a committed cassette test replays it offline. It runs on a scripted fake model, with no network and no OpenAI key, and pins `openai-agents` 0.27.0 and `openai` 3.69.0. (#29)
- `npm run claude-agent -w examples/basic-agent`: a recorded Claude Agent SDK run (the CLI's JSON, in `src/claude-agent-run.json`) streamed through `traceClaudeAgent` to the server, so a Claude Agent SDK trace can be viewed with no CLI, no SDK install and no Claude API key: a plan, a `Read`, a subagent whose `Grep` fails, and the answer. (#63)
- `docs/INTEGRATIONS.md`: one table of every integration in both languages (how it connects, whether it records and replays or is inspect-only, its main limit, its guide and the versions checked), with "Which should I use?" and "Not supported yet". The README's per-framework paragraphs are shortened to a link to it. (#94)
- `actions/replay-tests/README.md`: the action's inputs, complete TypeScript and Python workflows that install the SDK from the repository (it is not published yet), and what the job summary shows. `examples/basic-agent/README.md`: its files, and `start` (`npm run example`), `replay`, `test:replay` and `record`, with their output. (#109)
- How to price Google ADK's LiteLLM calls, which ADK labels `gcp.gemini` whatever the model: a prices file row under `gemini` (ADK.md, with a test of the recipe). (#129)

#### Changed

- `docker-compose.image.yml` runs the `latest` image, the latest release, instead of `edge`; the package READMEs' quick starts name the published image beside a clone. (#161)

- The README's three screenshots and its demo GIF show the current interface, in the Inter font. The GIF ends on the Compare page, which opens on the first divergence; the README's quickstart and the video script say so instead of asking for a click on "Jump to first divergence". (#184)

- The READMEs (root, `packages/sdk`, `packages/cli`, `python`, the replay-tests action), TESTING.md, REPLAY.md and the launch blog draft install the packages from npm (`npm install @reincarn8/sdk`, `npm install --save-dev @reincarn8/cli`) and PyPI (`pip install reincarn8`); the notes that they were not published yet are gone with their `pre-release-note` markers (`scripts/release-guard.mjs` finds none for npm or PyPI), and so are the replay-tests workflows' steps that built the SDK from this repository. Installing from a clone is still described, for changes that aren't released. The replay-tests action's examples pin it to `@v0.2.0`, the release tag, with `@master` for unreleased changes. (#161)
- The launch drafts name the frameworks that record and replay (LangGraph in Python, CrewAI, Pydantic AI, LlamaIndex, the Vercel AI SDK, the OpenAI Agents SDK) and point to docs/INTEGRATIONS.md for the rest; the r/LangChain post says LangChain.js and LangGraph.js are partial (ChatAnthropic yes, ChatOpenAI not yet), as INTEGRATIONS.md does. (#174)

- The weather example's fixture cassette moved to `tests/cassettes/test_weather_cassette/`, where the `reincarn8_cassette` fixture now looks for it. (#140)
- The examples and docs call the API at `http://127.0.0.1:4000`, not `localhost`, which costs Python about 2 seconds a request on Windows. Links to the web UI still say `localhost`, because a browser keeps the API key for each address separately. (#46)
- The Node.js floor is `^20.19.0 || >=22.12.0`, which the web tooling needs. (#4)
- `docs/CREWAI.md`: Anthropic streaming (`messages.stream()`) is recorded and served since #78, so its caveat is gone; `messages.count_tokens` still runs live, streaming or not; over OTLP, a CrewAI tool span is stored as `call tool <name>` since #79. (#80)
- `docs/REPLAY.md` and `docs/TESTING.md` brought up to date with this week's changes: what a served recorded failure throws in each SDK (the default `Error`, the provider client's class, the AI SDK's `APICallError`, Python's `RecordedCallError`) and what `isReplayedError` tells apart; that replay errors have `isRetryable: false`; the failure point's exact rule and where the server and viewer show it; that calls after a divergence don't run, in tests too; and every field of the test reports, which Python writes too. (#99)
- The first hour, from a new user's run through the README: one numbered quickstart (PostgreSQL from Docker or your own, `.env`, install, build, migrate, start, the example, the viewer, replay, the diff, a cassette test), with the 60-second Docker path as the alternative; running without Docker, in the README and `docs/SELF_HOSTING.md` (`MIGRATE_ON_START=1 npm start`); the not-on-npm/PyPI notes before every install command, with the folder installs that work today; the SDK quickstart in an async `main()`, so it runs as `.ts` in a CommonJS project; `--wait` on every `up`; the Python quick start prints its trace's link; the root package description. (#105)
- `docs/OTLP.md`: the Python and JavaScript exporter snippets set up a provider but made no span and never shut it down, so pasted as they were they sent nothing. Each is now a complete example that sends a GenAI `chat` span, shuts the provider down and prints the trace's link; a curl example sends the same span as OTLP/JSON. (#109)

#### Fixed

- `packages/sdk/README.md` and `python/README.md` (the npm and PyPI pages): the quick starts say the server runs from a clone of the repository today, with Docker or from source, and end with where to go next (Replay from here, `r8.replay`, Make this a test); the SDK page names Gemini in Try it offline and the Node.js versions the server needs; the Python page links the TypeScript SDK. (#212)

- `docs/REPLAY.md` and the root `README.md`: the first replay snippets use the agent's own `r8`. With a new one, as they had it, a replay serves nothing and runs the whole agent live, its side effects included. (#210)

- Root `README.md`: Try it and the Quickstart point to the 60-second Docker path; the opening names Gemini; the cassette-test and replay snippets are self-contained; the generated Python test's `compare_output=True` is mentioned beside TypeScript's; and `REINCARN8_API_KEY` is said to be read by the SDKs, the CLI and the examples' scripts. (#209)

- `docs/REPLAY.md`: the first snippets are self-contained; `r8.replay` and `r8.find_break` are said to raise `TypeError` in Python for a function that returns a generator; the `captureContent: false` limitation is the replaying SDK's; `not_replayable` includes a `fromSpanId` not under the root; where a span ID comes from; what a served call returns in Python, checked by `tests/test_json_return_values.py`; and the diff's row states are a table. (#208)

- `docs/TESTING.md`: recording with `captureContent: false` is no longer offered as a way to hide secrets, since nothing can be served from such a cassette (`not_replayable`); the default test name reads the same for both SDKs; the first snippets are self-contained; Reports for CI shows the replay-tests action's step. The action's README says not to pass `--reincarn8-record` in `command`. (#206)

- `examples/basic-agent`: `npm run claude-agent` sends to the server on the root `.env`'s `PORT`, where the links it prints point; it sent to port 4000. All three scripts make their client with one helper, `createExampleReincarn8`. (#205)

- `examples/python-openai-agents`: when no span reached the server, `main.py` says where it sent them instead of linking a trace the server never got, as the weather example does; `main.py` and `replay.py` send to the server on the root `.env`'s `PORT`, as the README says (they sent to port 4000). All three examples' hint says `npm start`, as the quickstart does, not `npm run dev`. The Python examples' READMEs say where a span ID comes from, and the agents README has the `py` launcher note. (#204)

- `python/README.md`: the Replay section says where the ids come from (the viewer's **Replay from here**); `r8.replay` and `r8.find_break` are no longer said to raise only `ReplaySetupError`, since both raise `TypeError` for a function that returns a generator; the LLM wrappers block runs on its own; Gemini is named beside OpenAI and Anthropic in Try it offline; Development's PowerShell venv no longer pins 3.12; and two paragraphs are wrapped at 120 again. (#200)

- The README, the Python README, docs/INTEGRATIONS.md and the launch post and blog draft list Gemini beside OpenAI and Anthropic, for both SDKs; the README said Gemini was TypeScript only. Instead of "other providers' models aren't recorded", they name what still isn't: models reached through LiteLLM, and Gemini inside Google ADK or LangChain. (#190)

- The release workflows' check for leftover "not published yet" notes looked for one wording, "not on npm yet", which the package READMEs no longer used, so it would not have stopped a release that still had them. Every note that holds only until a release now has a marker comment on the line before it, naming `npm`, `pypi` or both, and `release.yml` and `release-python.yml` run `scripts/release-guard.mjs`, which fails while any tracked file has a marker for that release. Its test (`npm run test:actions`) checks that the repository fails both guards today and that a tree without the notes passes. A malformed marker (a typo such as `nmp`, or no release named) fails the guard for either release, and the test checks that every marker in the repository is well-formed, so a bad one fails its pull request. docs/RELEASING.md and python/RELEASING.md say to run the guard and remove what it lists until it finds nothing. (#162)
- docs/TESTING.md and docs/REPLAY.md for a first-time reader. REPLAY.md has the viewer's Python replay snippet, says a replay from the server needs `REINCARN8_API_KEY`, pulls traces with the CLI from a clone or `python -m reincarn8 pull` (a bare `npx reincarn8` outside a clone runs another package), quotes its example messages from the contract fixture or a run, and has a new section, "When a replay or cassette test fails", with what each message means and what to do. TESTING.md has a Python workflow block, marks the outcome and output checks as TypeScript's for now, and links to REPLAY.md's rules instead of restating them. (#153)
- The launch blog draft and demo script match master: the recovered `get_weather` span is marked ↻ recovered, not red; a reset stack prints its own first key; matching is by kind and name in the tree, then by input hash; `REINCARN8_RECORD=missing` records a first cassette; the Docker quickstart isn't called 60 seconds; and the blog no longer claims every agent is recorded. It adds a real cassette failure header, the Python fixture and **Make this a test**. The README's first lines say what is recorded (OpenAI and Anthropic calls and tools, through the frameworks in docs/INTEGRATIONS.md) instead of "works with any agent framework". (#152)
- The first run on Windows, from an audit of both quickstarts in Windows PowerShell on a fresh clone. The README says what to do when PowerShell's default execution policy blocks `npm.ps1`, that `npm install`'s low-severity audit notice needs no `npm audit fix`, and how to run `createdb` on Windows. The Python README installs into a virtual environment and names its Python (a bare `python` on Windows may be the Microsoft Store placeholder), with PowerShell and bash forms of the install and CLI lines, and the root `.venv` it makes is ignored by git. Both SDK READMEs say the SDKs read the environment only, never a `.env` file, and show how to set the keys in PowerShell and bash. (#150)
- The CHANGELOG's introduction says no release has been published and npm holds empty placeholders, where it said nothing had been published. (#148)
- The Python examples: `python-openai-agents` reads the root `.env` as `python-weather-agent` and the CLIs do, and like it defaults to the server on the `.env`'s `PORT` (its `config.py` was an older copy; a test now keeps the two copies identical). Their READMEs say that `python -m pytest` runs the scripts' tests too, name each cassette test, give the weather example's `PORT` default, and say CI tests `python-openai-agents` with its pinned `requirements.txt`. The study agent's cassette is re-recorded with the cache-token attributes the AI SDK adapter now records, so a re-record no longer adds them. (#146)
- The docs say what the code does, after an audit against master: the SDK README (inputs are serialized when the call starts; a divergence's `path`, `recorded` and `replayed`; the truncation marker's `sha256`), the Pydantic AI guide (a failed OpenAI or Anthropic call replays as the SDK's own error, so a `ModelHTTPError`), the README (the viewer's replay snippet, `GET /v1/pricing`, `REINCARN8_PERF`, the layout), TESTING.md (TypeScript lists at most 20 lines), the API reference (the example response as the server returns it, the cassette and diff routes, `/healthz`, what the exporters retry, two reserved attributes), SELF_HOSTING.md, OTLP.md (br, the 415 for another encoding), the web, basic-agent and python-weather-agent READMEs, VISION.md (retention is built) and a path in a Python docstring. (#145)
- The quickstart, checked as a new Windows user would follow it: a clone and `cd` block; step 4 states what `npm start` says without any build and with the server built but not the viewer; the `.env` line is shown as text; step 5 points Python users to `examples/python-weather-agent`, and "Python" says the server still needs Node.js or Docker. `examples/python-weather-agent` gives `python -m venv` for a Python without the `py` launcher, and its `config.py` reads the root `.env` as both CLIs do (an inline `# comment` no longer ends up in the API key), checked on `fixtures/cli-dotenv-cases.json`. `docs/SELF_HOSTING.md` gives the PowerShell forms of the no-Docker backup and upgrade commands. (#128)
- The CLI READMEs list `--output`, `--version`/`-v`, `-h` and `help`, say that no command prints the help and exits with 2, and name every cause of exit code 2. `packages/cli/README.md` drops its Environment table, which contradicted `pull`'s (no `PORT`, no `.env`). `python/README.md` says the Python CLI reads `.env` and `PORT` too, but not a quoted value spanning lines, and that `--version` prints the SDK's version. (#126)
- `docs/OTLP.md`'s Vercel AI SDK telemetry section said the per-call `experimental_telemetry: { isEnabled: true }` was enough, which exports nothing on AI SDK 7. It now registers `@ai-sdk/otel`'s integration with `registerTelemetry`, says the per-call option (`telemetry` in AI SDK 7) now only opts a call out or leaves its content out, and lists AI SDK 7's GenAI-convention spans (`invoke_agent`, `step N`, `chat`, `execute_tool`), keeping the `ai.*` spans as AI SDK 5 and 6's. The README and INTEGRATIONS.md point to it. (#117)
- `docs/RELEASING.md` did not say to allow `npm publish` for the trusted publisher, which npm now leaves off by default. The npm release can be re-run when only one of the two packages was published, and the Python release runs the tests first. (#49)
- Two Python blocks in `python/README.md` did not run: "LLM wrappers" did not import `OpenAI` and `Anthropic`, and "Replay" passed placeholder IDs that `r8.replay` rejects. (#14)
- `main.py` in the Python example printed `python replay.py <id>`; it now prints the interpreter that ran it, so the hint uses the venv's Python. (#21)
- The replay scripts in both examples printed a fixed "served from recording (0 ms, $0)"; they now print the served step's real duration. (#21)
- The command `npm run example` prints to fetch its trace failed in PowerShell; on Windows it is now `curl.exe` with `$env:REINCARN8_API_KEY`. (#30)
- The README has PowerShell forms of the `POSTGRES_PORT` and `TEST_DATABASE_URL` commands, and says that `npx reincarn8` needs a build in a clone. (#30)
- `npm install` no longer changes `package-lock.json` in a fresh clone. (#35)
- `npm run build` with `REINCARN8_API_KEY` set sent three traces named `smoke` to the server. It now sends nothing. (#42)
- The docs say that `reincarn8 pull` reads `REINCARN8_API_KEY` from the shell, not from `.env`. (#35)
- The Python examples' install steps say to run them from the repository root. (#35)
- The README says to stop the Docker server and clear its API key before running from source. Otherwise the two servers share a port, and the old key is used instead of the one in `.env`. (#40)
- The quick start in `python/README.md` says what it needs: a server and its key, the `openai` package and an OpenAI key. (#40)
- The TypeScript and Python examples say "Nothing reached the server at <url>. Is it running (npm run dev)? Is REINCARN8_BASE_URL right?" when no span was sent, instead of a link to a trace that does not exist. Without `REINCARN8_BASE_URL` they use the `PORT` from the repository's `.env`. The README quickstart builds the web UI in step 3. (#108)

## [python-v0.1.0] - 2026-12-25

The first release on PyPI.

### Python SDK

#### Added

- Google ADK's own `Gemini` model is recorded and replayed when it is given a client wrapped with `wrap_genai`: `LlmAgent(model=Gemini(model="gemini-2.5-flash", client=wrap_genai(genai.Client(), reincarn8=r8)), tools=trace_adk_tools([...]))`, streamed (`StreamingMode.SSE`) or not. docs/INTEGRATIONS.md now rates ADK "yes"; only models through LiteLLM, or given as a string, aren't recorded. The model keeps its client for its lifetime, so use one agent per event loop (docs/ADK.md). (#192)

- `wrap_genai(client)` traces and replays the Gemini calls of a google-genai `Client`: `generate_content` and `generate_content_stream` on `client.models` and `client.aio.models`, and so chats. The spans are `wrapGenAI`'s (both SDKs pass fixtures/contract/genai-calls.json and genai-cost.json), so a cassette recorded in one SDK replays in the other. Served calls return google-genai's own `GenerateContentResponse`, `parsed` included, and a stream chunk for chunk; a failed call raises `ClientError` or `ServerError` again. With automatic function calling, the usage covers the last round trip; a chat gives a span per round trip. A recording whose Gemini response or chunks were cut by `max_payload_bytes` is refused. google-genai stays out of the dependencies (the dev extra installs `google-genai[httpx]` on Python 3.11 and later), and importing `reincarn8` doesn't import it. (#187)
- `python -m reincarn8 doctor` checks a setup, one `ok` / `warn` / `FAIL` line per check, in ASCII: the server URL and where it came from (the environment, `./.env` or the default), whether `GET /health` answers within 3 seconds (with the quickstart's start commands when it doesn't), whether `REINCARN8_API_KEY` is in the environment, only in `./.env` (a warning with the SDK's `.env` hint) or missing, whether the server accepts it (`GET /v1/pricing`), the transport, `REINCARN8_RECORD`, and the versions. It never prints any part of the key, and over plain `http://` to another machine it doesn't send the key unless given `--allow-insecure`. It exits 0 with warnings, 1 when a check fails and 2 on wrong arguments. Its lines come from builders whose cases are in fixtures/contract/doctor.json, for the TypeScript CLI to match. (#176)
- `pytest --reincarn8-record=<none|missing|all>` sets the record mode for one pytest run, in any shell; it shows in `pytest --help` under "reincarn8". The mode is a test's own `record=`, then the option, then `REINCARN8_RECORD`, then `none`. An invalid value is a usage error before any test runs. A run that records says so in pytest's header, with where the mode came from (`reincarn8: recording cassettes (missing, from REINCARN8_RECORD)`), and a replaying run prints nothing, so a `REINCARN8_RECORD` left set in a PowerShell session shows on every run instead of silently recording. Under pytest, the re-record hint adds ` (or pytest --reincarn8-record=all)`; the shared `rerecord_hint` is unchanged. The Python README's "Try it offline", the record table, docs/TESTING.md and both Python examples record with the option. (#166)
- The cassette report contract (`fixtures/contract/cassette-reports.json`, #158) also runs every case through the `reincarn8_cassette` pytest fixture, in a pytester run, and each report must equal the one `cassette_test` writes. Tests only. (#160)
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

- A `cassette_test` or `acassette_test` with no `name` is named as TypeScript's `cassetteTest` names it: the cassette file's name without `.cassette.json` or `.json`, so `weather.cassette.json` gives `weather` (it gave `weather.cassette`). The name is the report's file name in `REINCARN8_REPORT_DIR`. The `reincarn8_cassette` fixture still names its test by its node id. (#206)

- `python -m reincarn8 inspect` ends each line with the span's id, whole, in brackets, to paste as `from_span_id`, as the TypeScript CLI does. (#202)

- The Python SDK's replay is checked against the shared `fixtures/contract/replay-regions.json`, as the TypeScript SDK and the viewer are: in all 31 cases each span is served, runs live or is never reached as the fixture says, the replay-option cases included, and the refused cases are refused with their code. Nothing changed in the replay. (#199)

- The Python SDK's rule for which recorded calls a replay cannot serve is checked against the shared `fixtures/contract/unservable.json`, as the TypeScript SDK and the server are: all 27 cases give the same reason, in the Python wording where the SDKs name their own options. Nothing changed in the rule. (#193)

- `cassette_test`, `acassette_test` and the `reincarn8_cassette` fixture now check what TypeScript's `cassetteTest` checks after a replay with no divergence. A test fails when the run ends another way than recorded (succeeded where the recording failed, the other way round, or another error type or message), and, unless `compare_output=False` or `expect` is given, when it returns another value, shown as a line diff. Before, a Python cassette test passed whatever the agent returned. The lines are TypeScript's, byte for byte (`outcome: the recording succeeded, the replay failed with …`, `output: the run returned another value than it recorded`), built by shared builders checked against fixtures/contract/replay-messages.json, and the first one is the report's `failure`. Such a failure starts `the replay differs from the cassette:` (the calls matched; a divergence still starts `the replay did not follow the cassette (…)`), and, as in TypeScript, a changed replay whose run did not raise now ends with `If the change is intended, record the cassette again with REINCARN8_RECORD=all.`, for divergences too. A run that raises where its recording succeeded now fails with `CassetteMismatch` (`the run threw …`, the error chained), not with its own error. `output_equals`' diff is the same line diff as TypeScript's. (#155)
- `python -m reincarn8 pull --help` and `inspect -h` print the help and exit 0, as `--help` does, instead of an "Unknown option" error with exit code 2. A `--help` after `--` is still an argument. (#148)
- `python -m reincarn8 inspect` draws at most 32 levels: a deeper span keeps that indentation and says `[depth N] ` before its kind. A 1,500-deep recording printed lines of up to 4,500 characters. A cassette whose spans share an id (`span id "…" appears twice (spans 3 and 7)`) or never reach a root, because their parents form a cycle, is refused with one line instead of being drawn in part. `fixtures/cli-inspect-cases.json` holds the cases both CLIs print the same. (#142)
- `python -m reincarn8 pull` says which server answered a 5xx: `The server at <url> answered 500`. (#142)
- A failed cassette test's first line says its cause, so pytest's one-line summary names it: `the replay did not follow the cassette (input_mismatch at the 2nd llm "chat" call, step 3 of 200):`, or the call the run stopped before, or the first failed `expect` check, cut at 160 characters. (#142)
- Reports in `REINCARN8_REPORT_DIR` start with `"format": "reincarn8.cassette-report"` and `"version": 1`, list the first 50 divergences (at the top and in `replay`) with `divergenceCount` beside each, and are named by `cassette_file_name`'s rule, from the test's node id. A 200-step run that diverged at step 3 wrote a 108 KB report, about 0.5 KB per call it never made; `test_x[a b]` and `test_x[a_b]` wrote one report. (#142)
- Clearer replay failures at scale. An `input_mismatch` names the call's position ("the 3rd llm ... call (step 5 of 200, recorded span ...)") and the first input difference (its JSON path and both values, cut to 120 characters; two long strings that differ late are shown from just before the difference), also as `Divergence.path`, `.recorded` and `.replayed` and in the report. A `CassetteMismatch` folds the recorded calls a stopped run never reached into one line, and leaves out `(before)` in a full replay. `ReplayResult`, `CassetteRun` and `RecordResult` print a short summary instead of every step and span. A blocked tool's error reads `The tool "lookup" would run live with a new input; add "lookup" to live_tools to allow it`. (#136)
- Binary data is recorded as `"[Binary N bytes sha256:<64 hex>]"`, as in the TypeScript SDK; recordings with the old marker still replay. (#10)
- A span exports at most 224 of its own attributes and records how many it left out in `reincarn8.dropped_attributes`. Before, a span with more than 256 attributes made the server reject its whole batch. (#13)
- When the queue is full, the oldest queued span is dropped (it was the new one), and `queue_full` is reported once per episode, until the queue has emptied again. (#13)
- At interpreter exit, each pending batch is tried once; when one cannot be sent, the rest of the queue is dropped with one `export_failed` report. A plain `shutdown()` keeps its retries. (#13)
- The sdist no longer ships `tests/` or `examples/`. (#11, #14)
- Transport options (`extra_headers`, `extra_query`, `timeout`) are no longer part of a call's recorded input, matching the TypeScript SDK, so a header such as the OpenAI Agents SDK's versioned `User-Agent` no longer changes the input hash. `extra_body` is still recorded. Recordings made with `extra_headers` before this replay with `input_mismatch`. (#25)
- The default server URL is `http://127.0.0.1:4000`; it was `http://localhost:4000`. On Windows, each request to a server in Docker through `localhost` took about 2 seconds longer. `REINCARN8_BASE_URL` is still used as given. (#30)
- A replayed openai or anthropic call that failed live raises the SDK's own error class (by the recorded type name, else by the recorded HTTP status, as the SDK maps it), which is also a `RecordedCallError`, with the recorded name, message and status, so `except openai.RateLimitError`, Pydantic AI's `ModelHTTPError` and Agno's retries take the path they took live. `except openai.APIError` / `anthropic.APIError` now catch a served error. Without the SDK, or a class to rebuild, the replay raises a `RecordedCallError` as before. (#91)

#### Fixed

- A full replay's `ReplayResult.reached_replay_point` is `None` (`null` in `to_json()` and so in a cassette test's report), as in the TypeScript SDK and as docs/REPLAY.md says: a full replay has no replay point. It was `False`, which read as a point that was not reached. A replay from a point still gives `True` or `False`. (#197)

- A full replay (no `from_span_id`) serves the root too when it is an `llm`, `tool` or `retrieval` call, as the TypeScript SDK does. Before, the root always ran live: a replay, or a cassette test, of a bare wrapped model call sent the request to the API again, and a bare `@r8.wrap(kind="tool")` call ran the tool. A root whose output was set with `span.set_output()` is now refused up front with `not_replayable`. An agent or function root runs as before, and a replay from the root itself still runs it live. (#195)

- A traced function that returns a generator or an async generator (`r8.span`, `r8.wrap`, and every tool helper, `agno_tool_hook` included) keeps its span open while the generator is read: spans its body opens are inside it, an error it raises is the span's error, and stopping early marks it `reincarn8.stream.incomplete`. Before, the span ended as a success when the generator was returned, with its repr as the output, and a replay served that string: a tool that failed replayed as a success. Its values are not recorded (`reincarn8.output.source` is `"iterator"` or `"async_iterable"`), so a replay now refuses such a call with `not_replayable`, from a TypeScript cassette too. Recordings made before this with a generator tool need recording again. (#189)

- `python/README.md` and docs/INTEGRATIONS.md match the code again. LangChain's `ChatOpenAI` needs all four wrapped clients (`root_client`, `client`, `root_async_client`, `async_client`); INTEGRATIONS.md said two, which left OpenAI calls through LangChain unrecorded. The README now documents `r8.arecord`, every `ReplayResult` field, `Outcome` and `Response` (what a custom `transport` returns), all the Claude Agent span attributes, `ClaudeAgentOptions(forward_subagent_text=True)`, where `ClaudeAgentStreamError` is imported from, the fixture's cassette path with its class prefix, `pull`'s slugged file name, that `--help` works after any command, and CI's ruff command. test_readme counts an exported name only when the README shows it as code. (#181)

- The exporter test `test_after_a_failed_send_the_next_one_tries_again` no longer fails now and then. The exporter's thread could start sending the first 10 of its 25 spans while the rest were still being enqueued, so they went as two sends and two `export_failed` reports; the test now queues them all before the thread starts, as the tests around it do. The exporter's behaviour is unchanged: one report per send. (#179)

- The Python SDK's two timing tests (find_break's candidates on a 3,000-deep recording, `finish()` on a 10,000-step run) no longer fail on a noisy CI runner. Like the server's and the TypeScript SDK's (#175), they check that the work scales linearly: the best of 5 runs at each size, and a ratio over 8 at 4× measured again up to 3 times before failing, so a quadratic still fails every try. Each run is timed in CPU time with the garbage collector off (wall time on Windows, whose CPU clock ticks every 15.6 ms), so other processes on a busy runner don't change the ratio. Their absolute bounds (200 ms, 1 s) hold under `REINCARN8_PERF=1`. (#177)

- When the SDK disables itself because it has no API key and `./.env` has a `REINCARN8_API_KEY` with a value (the CLI reads that file, the SDKs only the environment), its warning adds: "REINCARN8_API_KEY is in ./.env, but the SDK reads only the environment: load the file first (node --env-file=.env, or python-dotenv's load_dotenv()), or pass apiKey/api_key." The SDK only checks that the value is non-empty: it never loads the file or shows the value, and a missing or unreadable `.env` adds nothing. The sentence comes from a builder shared by both SDKs (`dotenvKeyHint` / `dotenv_key_hint`, in fixtures/contract/replay-messages.json), and the file is read by the CLIs' rules (fixtures/cli-dotenv-cases.json). The READMEs say how to load a `.env`. (#170)
- A cassette or report write that fails part-way (a full disk, an error, Ctrl-C) no longer leaves a truncated file, or destroys the cassette that was there when `python -m reincarn8 pull -o` or a re-record overwrites one. `cassette_test`, the `reincarn8_cassette` fixture, reports and `pull` write each file beside it as `.<name>.<pid>.tmp`, flush it to disk and rename it over the file, and remove the temporary file on any failure, Ctrl-C included. Cassettes and reports are written with LF line endings on every OS, as the TypeScript SDK writes them: on Windows they had CRLF, so a re-record there changed every line of a committed cassette. (#149)
- The PyPI page's links work: `python/README.md`, PyPI's long description, linked 11 docs as `../docs/…`, which 404 on pypi.org; they now point at the repository on GitHub. A test fails on a relative link or image in any published README (Python, SDK, CLI), on a repository link to a file that does not exist, and on an anchor no heading has. Another checks the sdist holds only the package, `LICENSE`, `README.md`, `pyproject.toml`, `PKG-INFO` and the `.gitignore` hatchling always adds; CI runs it on the sdist it builds. (#148)
- `python -m reincarn8 pull` writes the cassette as it encodes it, and drops the raw response once parsed: a 10,000-span cassette (a 24 MB response) peaked at 491 MB and now at 204 MB, with the same bytes. (#142)
- `r8.find_break`'s default candidates and the tool calls an `expect` check counts are found in one pass over the spans, as in the TypeScript SDK. Both walked every span's ancestors: a recording 3,000 levels deep with a tool call at each level took 12.9 s to plan and 5 s to count its tool calls; now 46 ms and 15 ms. (#139)
- Large runs replay in linear time. A replay that diverges early in a long recording used to sort the missed calls' siblings again for each missed call, quadratic in the steps: 4,000 steps took 3.1 s against 0.56 s fully served, about 20 s at 10,000. Each missed call's position is now computed once per replay, with the same messages in the same order. (#132)
- A `CassetteMismatch` lists the first 20 divergences and says how many more there are, instead of every one: a 2,000-step run that diverged at step 3 raised a 231 KB message. Its `failures` and the report keep them all. (#132)
- `r8.find_break` and `r8.afind_break` wait, for up to 30 seconds after each attempt, until its replay trace is sent. Replays end spans faster than they're sent, so a long run's attempts pushed each other's spans out of the queue: 75% of 9,000-step attempts' replay spans were dropped, leaving the traces the result links to incomplete. Explicit `candidates` are de-duplicated with a set instead of a scan per ID. (#132)
- Serializing a string is faster when it holds no surrogate: ASCII text skips both surrogate scans and uses the C escaper's ASCII variant (unless it holds DEL), and `sanitize_text` checks for NUL with `in` instead of a regex. Encoding 2,000 inputs of 16 KB of ASCII went from 1,061 to 214 ms, and replaying 2,000 tool calls with 16 KB inputs from about 1.6 s to 0.74 s. The output is unchanged. (#132)
- When a server doesn't answer, `r8.flush()` waits for one batch's retries plus one request, not for every batch's retries. Once a batch has used up its 3 attempts (no answer, a network error or a 5xx), the rest of that send is dropped without being tried, with one `export_failed` report giving both counts, and the next send tries a single request before it retries again; full retries resume once the server answers. 400 spans against a server that accepted connections and never answered took 65 s, about 27 minutes at 10,000; now it's one batch's retries plus one request, about 43 s, at any size. (#134)
- The span queue is bounded in bytes as well as in spans: `max_queue_bytes` (default 64 MiB) drops the oldest spans, as `max_queue_size` does. With inputs, outputs and attributes up to 1 MiB each, 10,000 queued spans could hold gigabytes. (#134)
- `python -m reincarn8 pull` reads `REINCARN8_API_KEY`, `REINCARN8_BASE_URL` and `PORT` from the `.env` in the current folder when the shell doesn't set them, and without `REINCARN8_BASE_URL` it goes to `http://127.0.0.1:<PORT>` (else 4000), as `@reincarn8/cli` does. Its help and its missing-key message are now the TypeScript CLI's. Shared cases in `fixtures/cli-dotenv-cases.json` check both CLIs' `.env` reading. A Python test fails when the help differs from `packages/cli/src/cli.ts`'s, and tests in both packages fail when a flag, command or environment variable is missing from that CLI's README. (#126)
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
- The `reincarn8_cassette` fixture keeps each test's cassette at `cassettes/<test file stem>/<Class.>test_name.json`. It used only the test's name, so `test_a.py::test_happy_path` and `test_b.py::test_happy_path` (or two classes' `test_run`) shared one cassette: the second recorded nothing and replayed the first's. The name keeps `[`, `]` and `=` (`test_x[celsius].json`), is cut to 100 characters, and gets 8 hex digits of its SHA-256 when characters were replaced or cut, or when its `[params]` hold a capital letter, so `[a b]` and `[a_b]`, or `[A]` and `[a]` on Windows and macOS, no longer share a file either. `cassette_path_for` takes `class_name`; `cassette_file_name` is new. Move a cassette recorded by the fixture into its test file's folder. (#140)
- A failing `cassette_test`, `acassette_test` or `reincarn8_cassette` shows pytest the test's line and the message, without the SDK's frames: about 30 lines of `testing.py` source and arguments came first. (#140)
- `python -m reincarn8 inspect` draws a recording of any depth: a 2,000-deep chain of spans printed `reincarn8: maximum recursion depth exceeded`. The tree is the same, byte for byte. (#140)
- `python -m reincarn8 inspect` says `Could not read <file>: No such file or directory`, and `pull` `Could not write <file>: <reason>`, without the OS error's repeat of the file name. (#140)
