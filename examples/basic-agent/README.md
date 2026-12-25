# Example: a traced weather agent

A small weather agent traced with [`@reincarn8/sdk`](../../packages/sdk/README.md). Its model is a scripted fake
OpenAI-compatible client, so it needs no OpenAI key and gives the same answer every time. Its weather API times
out once and is retried, so every run has a failure to look at, replay and turn into a test.

It is the agent the [root README's quickstart](../../README.md#quickstart-the-first-10-minutes) runs. Run the
commands below from the repository root, after `npm install`. Inside the repository the example imports the SDK's
source (see `tsconfig.json`), so it needs no build first.

## Files

| File | What it is |
| --- | --- |
| `src/agent.ts` | The agent: `runAgent` makes an agent span (`r8.trace`), an LLM call that asks for the weather tool, the `get_weather` tool (`r8.wrap`, kind `tool`), which times out once and is retried, and an LLM call that writes the answer |
| `src/fake-openai.ts` | The scripted model: a fake OpenAI client, wrapped with `wrapOpenAI` like a real one |
| `src/chat.ts` | The slice of an OpenAI-compatible client the agent uses; `new OpenAI()` fits it too |
| `src/main.ts` | `npm run example`: records one run and prints its links |
| `src/replay.ts` | `npm run replay`: replays a recorded run with the weather API fixed, and prints the diff link |
| `src/summary.ts`, `src/base-url.ts`, `src/fetch-command.ts` | What the scripts print: the run's summary, the viewer's address, and the fetch command for your shell |
| `src/claude-agent-main.ts`, `src/claude-agent-run.json` | `npm run claude-agent`: streams a recorded Claude Agent SDK run through `traceClaudeAgent`, with no CLI or key |
| `test/weather.cassette.test.ts`, `test/cassettes/weather.cassette.json` | The cassette test, and the recorded run it replays |
| `test/*.test.ts` | The example's other tests. The end-to-end ones need `TEST_DATABASE_URL` and are skipped without it |

`npm run example`, `npm run replay` and `npm run claude-agent` read `REINCARN8_API_KEY` (and `REINCARN8_BASE_URL`,
default `http://127.0.0.1:<PORT>`, with the `PORT` the `.env` sets, else 4000) from the repository's `.env`. A variable
set in your shell wins. The cassette test and `npm run record` need neither a server nor a key.

## Record a run

With the server running (the quickstart's step 4):

```bash
npm run example
```

```text
Answer: It's 14°C with light rain in Oslo, so yes, take an umbrella.
Trace ID: e1d55672316a44ac0881f7b9636d65bb (5 spans sent, 0 dropped)

Open it in the web UI:
  http://localhost:4000/traces/e1d55672316a44ac0881f7b9636d65bb

Or fetch the JSON:
  curl -H "Authorization: Bearer $REINCARN8_API_KEY" http://127.0.0.1:4000/v1/traces/e1d55672316a44ac0881f7b9636d65bb
```

`npm run example` is the root's name for `npm start -w examples/basic-agent`. The trace has 5 spans: the agent,
two LLM calls and two `get_weather` calls, the first of them failed. Without a key, it runs the agent, records
nothing and says how to get a key.

## Replay it

```bash
npm run replay -w examples/basic-agent -- <traceId> [spanId]
```

Without a span ID it replays from the `get_weather` call that failed, with the weather API fixed. Every LLM and
tool call before that span is served from the recording; the span and everything after it run live:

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

The tool succeeds this time, so the recorded retry never happens: that is the `missing_call` after the replay
point. [docs/REPLAY.md](../../docs/REPLAY.md) explains the output.

When the script can't replay (no trace ID, an unknown one, no key), it says why and exits with code 1. npm then adds
its own `npm error Lifecycle script ... failed` lines, which say only that the script failed. Add `-s`
(`npm run -s replay -w examples/basic-agent -- <traceId>`) to leave them out; the exit code stays the same.

## Test it offline

```bash
npm run test:replay -w examples/basic-agent
```

It replays `test/cassettes/weather.cassette.json` with `cassetteTest`: no server, no key, no model. It passes when
the agent makes the same calls with the same inputs and still answers with "umbrella". The run reports one test,
`the weather agent still does what its cassette recorded`, passed. The cassette was recorded with the weather
API fixed, so it has one `get_weather` call: both model calls and that call come from the cassette
(`{ cached: 3, live: 1, blocked: 0 }`; the live one is the agent's own span).

After you change the agent on purpose, record the cassette again, then review its diff before you commit it:

```bash
npm run record -w examples/basic-agent
```

`record` runs the same test with `REINCARN8_RECORD=all`, through a small node launcher, so it works in PowerShell,
cmd and bash alike. CI runs `test:replay` with the [replay-tests action](../../actions/replay-tests/README.md).
