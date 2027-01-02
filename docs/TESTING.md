# Traces as tests

Record a run of your agent once into a cassette file, and commit it. Every
test run then replays the cassette offline and fails when the agent no
longer does what it did:
- **No model calls are made:** every LLM call, tool and retrieval is served
  from the recording.
- **No API key or server is needed.**
- **Your own code runs again:** the agent and function spans run live.

A test says whether the agent still does what it did. Whether a recorded run was
a good one is for its [scores](SCORES.md).

## The workflow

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

In Python, with pytest:

```python
from reincarn8 import Reincarn8
from reincarn8.testing import cassette_test

from weather import make_agent  # your agent, traced with the r8 it is given

r8 = Reincarn8(enabled=False)  # no key, nothing sent
agent = make_agent(r8)

def test_weather_agent():
    run = cassette_test(lambda: agent("Umbrella?"), "tests/cassettes/weather.json", reincarn8=r8)
    assert "umbrella" in run.value.lower()

def test_with_fixture(reincarn8_cassette):  # cassette: tests/cassettes/<file stem>/test_with_fixture.json
    assert reincarn8_cassette(lambda: agent("Umbrella?")).value
```

1. **Record once.** Run the test with `REINCARN8_RECORD=missing` (in Python,
   or `pytest --reincarn8-record=missing`). The run
   is live: it calls your real model and tools. Its first trace is written
   to the cassette file.
2. **Commit the cassette.**
3. **Test.** Every later run, in CI too, replays the cassette offline. It
   fails with a `CassetteTestError` (Python: `CassetteMismatch`) that lists
   the differences:
   - **A divergence before the replay point:**
     - a call whose input changed (`input_mismatch`, naming the span);
     - a call the recording does not have (`unexpected_call`);
     - a recorded call the run no longer makes (`missing_call`).
   - **Another outcome:** the recorded root span succeeded and the replayed
     one failed, or the other way round, or the two failed with another
     error name or message.
   - **Another output:** the root span's output differs, compared as
     canonical JSON and shown as a line diff. Turn this off with
     `compareOutput: false` (`compare_output=False`).

   The recorded calls a run never reached, because it stopped or ended
   first, are one line (`then the run stopped: the recording's 195 later
   calls were not made (…)`), and the message lists at most 20 lines, then
   how many more there are. The error's `failures` keeps every one. When
   the run did not throw and something other than an `expect` check failed,
   the message ends with `If the change is intended, record the cassette
   again with REINCARN8_RECORD=all.`, in both SDKs. When pytest runs the
   test, the Python SDK's line adds ` (or pytest --reincarn8-record=all)`
   before the period.
   [When a replay or cassette test fails](REPLAY.md#when-a-replay-or-cassette-test-fails)
   says what each message means and what to do.
4. **After an intended change, record again.** Use `REINCARN8_RECORD=all`
   (or `pytest --reincarn8-record=all`),
   then review the cassette's diff like code.

**Cassettes of long agents get big.** A cassette holds every call's input and
output. An agent that sends the model its whole conversation on every turn
records that history again in each call, so the cassette grows with the
square of the turns: 100 turns of 2 KB messages hold about 10 MB of input.
Send the model a window of recent messages, or keep such tests to short
runs. Lowering `maxPayloadBytes` (`max_payload_bytes`) is no fix: a call
whose output was cut cannot be served.

A divergence stops the run at the call that diverged: no later model, tool
or retrieval call runs, so a failing test stays offline (see
[REPLAY.md](REPLAY.md#concepts)).

A call that failed in the recording fails again in the replay, each recorded
retry served in turn: see
[recorded failures](REPLAY.md#a-call-that-failed-in-the-recording).

`cassetteTest` is a plain async function that throws. It works the same
under `node:test`, vitest and jest. Its options are a `CassetteTestOptions`:
`reincarn8`, `cassette` (the file's path), `run`, `name` (names the test in
errors and reports; default: the cassette file's name without `.cassette.json`
or `.json`, so `weather.cassette.json` gives `weather`), `record` (see
[Record modes](#record-modes)), `fromSpanId`, `liveTools`, `compareOutput`
and `expect`. When the cassette passes, it resolves to a
`CassetteTestResult`, `{ value, replay, recorded }`, or throws what `run`
threw, as `run` would. A failing test throws a `CassetteTestError`: its
`failures` has one line per difference, and its `replay` is the replay's
result (`undefined` when there was none).

In Python, the same test is
`cassette_test(fn, cassette, *, reincarn8=None, live_tools=(), on_divergence="error", record=None, name=None, allow_divergences=False, expect=(), compare_output=None)`,
and `acassette_test`, with the same parameters, for an async `fn`:
- `reincarn8` defaults to the most recently created `Reincarn8`; with none,
  it raises `RuntimeError`. `live_tools` and `on_divergence` are passed to
  `r8.replay`, which replays the whole run (there is no `from_span_id`).
- `record`, `expect` and `compare_output` are as in TypeScript (`compare_output`
  is `compareOutput`: on unless `expect` is given), `name` names the test in
  errors and reports (default: as in TypeScript, `weather` for
  `weather.cassette.json`), and
  `allow_divergences` is explained [below](#check-the-outcome-not-every-detail).
- It returns a `CassetteRun`: `mode` (`"recorded"` or `"replayed"`),
  `cassette_path`, `record` (the `RecordResult`, when it recorded), `replay`
  (the `ReplayResult`, when it replayed) and `value`, what `fn` returned.

With pytest, the `reincarn8_cassette` fixture is a `CassetteRunner`, with
`path` and `name` (the test's node id). Call it as
`reincarn8_cassette(fn, **keywords)`, or `await reincarn8_cassette.arun(fn, **keywords)`,
with `cassette_test`'s keywords. Its cassette path is
`cassette_path_for(test_file, test_name, class_name)`: a `cassettes` directory
beside the test file, a directory named after the test file's stem, and the
test's name as pytest gives it (`request.node.name`, with its `[params]`),
after its classes when it has any (`TestRain.TestHeavy.test_run`), plus
`.json`. So `tests/test_weather.py::test_rain[heavy]` reads
`tests/cassettes/test_weather/test_rain[heavy].json`: two tests of the same
name in two files or two classes get two cassettes.

The name keeps letters, digits, `_`, `.`, `-`, `[`, `]` and `=` as they are.
Each run of any other characters becomes one `_`, and a name longer than 100
characters is cut to 100, for Windows' 260-character paths. When either
changed the name, or its `[params]` part holds a capital letter (Windows and
macOS file names ignore case), `-` and the first 8 hex digits of the SHA-256
of the whole name follow, so names that differ only there still get different
files: `test_b[a b]` reads `test_b[a_b]-<8 hex>.json`, apart from
`test_b[a_b].json`, and `test_x[A]` reads `test_x[A]-<8 hex>.json`, apart from
`test_x[a].json`. Class and test names keep their capitals without a hash.
`cassette_file_name(name)` gives the name without `.json`.

## Check the outcome, not every detail

By default the test compares the run's output exactly. With `expect`, it
checks what matters instead: what the run returned and which tools it
called. A reworded answer then still passes.

```ts
import { cassetteTest, outputMatches, satisfies, toolCalled, toolNotCalled } from "@reincarn8/sdk/testing";

await cassetteTest({
  reincarn8: r8,
  cassette: "test/cassettes/weather.cassette.json",
  run: () => runAgent(r8, "Do I need an umbrella in Oslo?"),
  expect: [
    outputMatches(/umbrella/i),
    toolCalled("get_weather"),
    toolNotCalled("send_email"),
    satisfies("names the city", ({ value }) => value.answer.includes("Oslo")),
  ],
});
```

| Check | Holds when |
| --- | --- |
| `outputEquals(value)` | the run returned this value, compared as canonical JSON (key order does not matter) |
| `outputMatches(text \| regexp)` | the output contains the text or matches the regexp; an output that isn't a string is matched as its JSON |
| `toolCalled(name, { times })` | the run called the tool with this span name: at least once, or exactly `times` times |
| `toolNotCalled(name)` | the run never called it |
| `satisfies(description, predicate)` | `predicate({ value, output, toolCalls })` returns true. It may be async; a throw fails the check |

Every check that fails is listed in the `CassetteTestError`. Each check is
an `OutcomeMatcher`, `{ description, check(run) }`: `check` returns
`undefined` when it holds, else why not. `run` is a `RunOutcome`,
`{ value, output, toolCalls }`, the same object `satisfies`' predicate gets.

What `expect` changes, and what it doesn't:
- **The exact output check is off,** unless you set `compareOutput: true`
  (`compare_output=True`).
- **Divergences still fail.** A call with another input can't be served
  from the cassette, so an offline test can't go on past it.
- **Another outcome still fails:** the recording succeeded and the replay
  failed, or the other way round, or they failed with other errors.
- **A recorded run is checked too.** The cassette is written first.

In Python, `cassette_test`, `acassette_test` and the `reincarn8_cassette`
fixture take `expect=[...]`. The checks are the same, in snake case:
`output_equals`, `output_matches` (a string, or a compiled `re` pattern),
`tool_called(name, times=)`, `tool_not_called` and `satisfies`. Only
`acassette_test` awaits an async check. The outcome and output checks are
TypeScript's, with the same lines, byte for byte: `outcome: the recording
succeeded, the replay failed with <Type>: <message>` (and the other ways
round), and `output: the run returned another value than it recorded`
followed by the line diff. A run that fails as its recording did fails with
its own error. Any divergence fails it with a `CassetteMismatch` listing
them, unless `allow_divergences=True` (then the outcome and output are not
compared: the run went another way). For an outcome or output line, the
replay followed the cassette's calls, and the first line is `the replay
differs from the cassette:`. For divergences, it says the cause in
parentheses, so pytest's one-line summary names it: `the replay did not follow the cassette
(input_mismatch at the 2nd llm "chat" call, step 3 of 200):`. The cause is
what the first listed line is about: the call where the replay diverged (and
its step among the recording's calls), `the run stopped before the 3rd tool
"get_weather" call`, `missing_call at …`, `unexpected_call at a new tool
"alert" call`, `name_mismatch at the root`, or the divergence's kind; when only
`expect` checks failed, the first failed check's description and how many more
failed. A cause longer than 160 characters is cut, with `…`. Then the message
lists the divergences as
`<kind>: <message>`; an `input_mismatch` says which call, with its step, and
where the inputs first differ (see the divergences in
[REPLAY.md](REPLAY.md)). The recorded calls a run never reached, because it
stopped (raised) or ended first, are one line: `then the run stopped: the
recording's 195 later calls were not made (from the 3rd tool "get_weather" to
the 100th tool "get_weather"); all of them are in .failures`. Those are the
missing calls recorded after the last call the replay made; a call it skipped
and went on from keeps its own line. Then the message lists the first 20
lines and says how many more there are; its `failures` has one line per
failure, all of them (the report lists the first 50), and its
`result` is the replay (`None` when a recorded run missed its `expect`
checks). When the run also raised an error of its own (not
one the replay raised to stop it), that error comes first: the message starts
`the run threw <Type>: <message>`, the divergences follow as what it led to,
and the `CassetteMismatch` is raised `from` the error, so pytest shows its
traceback. In Python too, each check is an `OutcomeMatcher(description, check)`,
whose `check` returns `None` when it holds, else why not; it gets a
`RunOutcome(value, output, tool_calls)`: what the function returned, that
value as JSON, and the tool calls by span name, in the order they started.

`toolCalled` counts the tool calls a replay makes. A tool called inside
another tool, LLM or retrieval call isn't counted, in a recorded run either:
the replay serves the outer call whole and never runs it.

## Turn a failed run into a test

The viewer's **Make this a test** button gives two things, for TypeScript
and Python:
- the command that pulls a trace into your repository as a cassette;
- a test file that replays it with outcome checks.

It warns you when the test would fail with `not_replayable`, because the
SDK cannot serve one of the recorded calls, and says which call and why.
Fix the cause and record the run again: see
[What can be replayed](REPLAY.md#what-can-be-replayed).

The button is off for a trace that can't be replayed at all, such as one
sent over OpenTelemetry (OTLP), and the page says why.

The command is `npx reincarn8 pull <traceId> -o <file>` or
`python -m reincarn8 pull <traceId> -o <file>`, after the install line the
dialog shows with it: `npm install --save-dev @reincarn8/sdk
@reincarn8/cli` or `pip install reincarn8`. (`npx reincarn8` runs
`@reincarn8/cli` only where it is installed; elsewhere it fetches
`reincarn8`, a placeholder package.) Both read `REINCARN8_API_KEY`, and `REINCARN8_BASE_URL` if the server isn't the
default, from your shell (or from a `.env` file in the folder you run it
from; the SDKs themselves read only the environment). Its cassette path is the one the test reads: for Python, the
`reincarn8_cassette` fixture's `tests/cassettes/<test file stem>/<test name>.json`.

What the test checks:
- that the run ends as recorded, succeeded or failed with the same error,
  and makes the recorded calls in order (every cassette test does);
- the tools the run called, `toolCalled` (`tool_called`);
- when the run returned text, its first line, `outputMatches`
  (`output_matches`). Not when the output was set with `setOutput`
  (`set_output`): the checks see what the run returns, and an agent that
  returns `{ answer, traceId }` but records `{ answer }` would never
  pass. No equals check of a whole value either: it can hold what changes
  every run;
- otherwise, the recorded output against the replay's (`compareOutput: true`,
  `compare_output=True`). Add your own check of the result with
  `satisfies`.

The Python test makes a `Reincarn8(enabled=False)` and passes it to the
fixture (`reincarn8=r8`): pass the same `r8` to your agent.

A failed run makes a poor cassette:
- **A bug in a model or tool call:** the replay serves that call's failure
  again, so the test can't pass.
- **A bug in your own code:** with the fix, the replay succeeds where the
  recording failed. The test fails on that change of outcome, or as
  `unexpected_call` on a call the failed run never made.

So the test comes from the replay that checks the fix:
1. Fix the bug.
2. Replay from the failed step, with the code the button gives. The steps
   before it are served from the recording; from it on, the run is live and
   uses your fix.
3. That replay is recorded as a new trace. Pulled, it is a complete
   cassette: the served steps keep their recorded input and output. Press
   **Make this a test** on it, or on the comparison page's head trace.

**What the offline test covers.** It runs your own code again, but serves
the model and tool calls from the cassette. A fix in your agent's code is
tested; a fix inside a tool shows up only in the input of the calls after
it.

### Check a fix live, not in CI

To try a fix against the real model and tools without making a test,
replay with `fromSpanId` set to the failed span. Allow the tools that may
run again with `liveTools`. Everything from that span on calls your real
model and tools, so it costs tokens and isn't repeatable: do it by hand,
not in CI. See [REPLAY.md](REPLAY.md).

## Record modes

| `record` (a `RecordMode`), pytest's `--reincarn8-record`, or `REINCARN8_RECORD` | Cassette file exists | Cassette file missing |
| --- | --- | --- |
| `none` (default) | replay | fail: record it first |
| `missing` | replay | record |
| `all` | record, overwrite | record |

- The mode is, first to last: a test's `record` option; in Python under
  pytest, the `--reincarn8-record` option, for that run only; the
  `REINCARN8_RECORD` environment variable; else `none`. Leave `record` out of
  your tests, so that one command re-records them all.
- In Python under pytest, a run that records says so in pytest's header,
  with where the mode came from: `reincarn8: recording cassettes (missing,
  from REINCARN8_RECORD)` or `(all, from --reincarn8-record)`. A replaying
  run prints nothing, so a `REINCARN8_RECORD` left set in a shell shows on
  every run. An invalid `--reincarn8-record` value is a usage error before
  any test runs.
- In TypeScript, the first time a process records a cassette, `cassetteTest`
  writes the same line to stderr: `reincarn8: recording cassettes (missing,
  from REINCARN8_RECORD)`, or `(all, from the record option)` for a test's own
  `record`. A replay prints nothing. Both SDKs build the line with one shared
  builder (`recordingHeader` / `recording_header`, in fixtures/contract).
- In Python, `record_mode(env=None)` reads `REINCARN8_RECORD` (from
  `os.environ` by default), and `RECORD_MODES` is `("none", "missing", "all")`.
  Any other value raises `ValueError`.
- A cassette, and a report in `REINCARN8_REPORT_DIR`, is written whole or not
  at all, with LF line endings on every OS: to `.<name>.<pid>.tmp` beside the
  file, then renamed over it. A re-record that fails part-way leaves the
  cassette that was there. A test process stopped part-way (Ctrl-C in
  TypeScript, or SIGKILL in either language, which cannot be caught) can
  leave that `.tmp` file: the old cassette is intact, and the `.tmp` can be
  deleted.

## Scripts that work in PowerShell and on Linux

`VAR=1 command` works in POSIX shells only. To set the variable from an npm
script, use a node launcher, as this repository's
[`scripts/with-env.mjs`](../scripts/with-env.mjs) does:

```json
{
  "scripts": {
    "test": "tsx --test test/*.test.ts",
    "record": "node scripts/with-env.mjs REINCARN8_RECORD=all -- tsx --test test/agent.cassette.test.ts"
  }
}
```

In a shell, `$env:REINCARN8_RECORD = "all"` (PowerShell) or
`export REINCARN8_RECORD=all` (bash) does the same, until the variable is
removed. In Python, `pytest --reincarn8-record=all` records for that one run
in either shell.

## Reports for CI

With `REINCARN8_REPORT_DIR` set, each `cassetteTest` (TypeScript) and each
`cassette_test`, `acassette_test` or `reincarn8_cassette` test (Python)
writes a JSON file there, named after the test (its pytest node id in
Python) by the rule cassette files follow (see `cassette_file_name` above), so
two tests never write one report. Both SDKs write these fields:

| Field | Meaning |
| --- | --- |
| `format`, `version` | `"reincarn8.cassette-report"` and `1`, first in the file. Reports written before they existed have neither; the replay-tests action reads both kinds |
| `name`, `cassette` | The test's name and its cassette path |
| `status` | `passed` or `failed` for a replay (`failed` too for a replay that fails as its recording did: the test fails with the run's error, and `failure` is `the run threw <Type>: <message>`); `recorded` when the run was recorded, even if it failed, or `failed` when a recorded run misses its `expect` checks |
| `durationMs` | How long the whole test took, recording or replay included |
| `calls` | `{ cached, live, blocked }`: the replay's spans by mode. `blocked` counts tools blocked for a new input and calls stopped at a divergence. `null` when there was no replay: the run was recorded, the cassette is missing or unreadable, or the replay could not start |
| `divergences` | The replay's first 50 divergences, with their `kind`, `region`, `name` and `message`, and for an `input_mismatch` its `path`, `recorded` and `replayed`; `[]` without a replay |
| `divergenceCount` | How many divergences the replay had in all, `0` without a replay. A run that diverges early in a long recording misses every later call, so the list is cut; the replay's `failures` keep them all |
| `failure` | The first reason the test failed, or a recorded run's error; `null` otherwise |

A test that fails before its replay has a result (no cassette, an
unreadable one, a `ReplaySetupError`) still writes a `failed` report. A
Python report also has `mode` (`recorded` or `replayed`), the failed
`expectationFailures`, and the `replay` result (with its `divergences` cut to
50 and `replay.divergenceCount` beside them) or the `record` outcome.

The [replay-tests action](../actions/replay-tests) runs your tests with
`REINCARN8_RECORD=none`, turns these files into a job summary, and uploads
them. After checkout and installing your dependencies and Reincarn8:

```yaml
- uses: harshdeepsingh888-ps/reincarn8/actions/replay-tests@master
  with:
    command: npm test # or: python -m pytest -q
```

Its [README](../actions/replay-tests/README.md) has the whole workflow for
Node.js and for Python, with how to install the packages before they are
released.

### Keep the results

A Reincarn8 server can keep what the tests came to: **Tests** in the web UI
lists every run of them, and shows for each which tests failed and why, and
what is new since the run before. Give the action your server and an API key
of the project to keep them in:

```yaml
- uses: harshdeepsingh888-ps/reincarn8/actions/replay-tests@master
  with:
    command: npm test
    server: https://reincarn8.example.com
    api-key: ${{ secrets.REINCARN8_API_KEY }}
```

The runner must be able to reach the server. What is sent: each test's name,
status, duration, numbers of calls and divergences, and first failure, with
the branch, the commit, its title and a link to the job. A failure can quote
what was recorded, so [mask your recordings](#secrets) as you would for the
repository. The replays themselves stay in the artifact.

In another CI, run your tests with `REINCARN8_RECORD=none` and
`REINCARN8_REPORT_DIR=.reincarn8/reports`, then send the reports with the
action's own script, which needs only Node.js 20 or later:

```bash
git clone --depth 1 https://github.com/harshdeepsingh888-ps/reincarn8 /tmp/reincarn8
node /tmp/reincarn8/actions/replay-tests/upload.mjs .reincarn8/reports
```

It reads `REINCARN8_BASE_URL` and `REINCARN8_API_KEY`, and takes the branch and
the commit from GitLab CI's variables or from git. It never fails the job:
when the results can't be sent, it says why. Run it whether the tests passed or
not, or the runs that failed are missing. Without Node.js, send them
yourself with [POST /v1/test-runs](INGESTION_API.md#post-v1test-runs).

## Other helpers

| | |
| --- | --- |
| `r8.record(fn)` | Runs `fn` live and resolves to `{ cassette, traceId, outcome }` once every span of its first trace has ended. The cassette is the one the server's `GET /v1/traces/:traceId/cassette` returns for the same trace, apart from `exportedAt`; a contract test checks this against the server. Needs no API key. |
| `r8.replay({ cassette })` | Without `fromSpanId`, replays the whole run: every divergence has region `before`, and `fromSpanId` and `reachedReplayPoint` are `null`. |
| `loadCassette(path)` | Reads and validates a cassette file. Throws `ReplaySetupError` `invalid_cassette`. |
| `saveCassette(path, cassette)` | Writes pretty JSON with LF line endings and a final newline, and creates the directory. |
| `lineDiff(recorded, replayed, limit = 30)` | The line diff `cassetteTest`'s output mismatch (and `outputEquals`) shows, exported for your own messages: given two arrays of lines, the lines only in the first as `-` and those only in the second as `+`, with one line of context, at most `limit` lines. |

This repository marks `*.cassette.json` as `text eol=lf` in
`.gitattributes`, so a cassette is byte-identical on every OS.

## Secrets

A cassette holds everything the trace recorded:
- every prompt;
- every tool input and output;
- every model response.

Before you commit one, read it as you would read code:
- Record with test accounts and data only.
- Record with a `mask`, which hides API keys, passwords and card numbers, and
  whatever else you name: see
  [mask](../packages/sdk/README.md#mask) (TypeScript) and
  [Hiding secrets](../python/README.md#hiding-secrets) (Python). It finds what
  has a known form or a telling name, so still read the file. The test that
  replays the cassette needs the same mask.
- Keep API keys out of tool inputs and out of what your tools return.
- Headers are never recorded, so an API key sent as a header never reaches
  the cassette.

Recording with `captureContent: false` (`capture_content=False`) is no way
to hide something: the cassette then holds no inputs or outputs, so nothing
can be served from it, and its replay stops with `not_replayable` (see
[What can be replayed](REPLAY.md#what-can-be-replayed)).
