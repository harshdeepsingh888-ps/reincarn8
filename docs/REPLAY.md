# Replay from any step

Pick a span in a recorded trace and run your agent again from there:

- every LLM, tool and retrieval call **before** that span is served from the
  recording: no network, no tokens, $0;
- that span and everything **after** it run live;
- the new run is recorded as a trace linked to the one it replays, and the
  viewer compares the two, span by span.

So a run that broke at step 7 can be re-run from step 7, with a fix, as
often as needed, without paying for steps 1 to 6 again and without them
behaving differently this time.

It awaits, so run it as a `.mts` file, or put the part after the import
inside an async function:

```ts
// Your agent's entry point, and the r8 it is traced with.
import { r8, runAgent } from "./agent";

const result = await r8.replay(
  {
    sourceTraceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    fromSpanId: "a1b2c3d4e5f60718",
  },
  () => runAgent(), // called as the recorded run was
);
await r8.flush();

console.log(result.traceId, result.divergences);
```

In Python:

```python
# Your agent's entry point, and the r8 it is traced with.
from agent import r8, run_agent

result = r8.replay(
    run_agent,  # called as the recorded run was
    source_trace_id="4bf92f3577b34da6a3ce929d0e0e4736",
    from_span_id="a1b2c3d4e5f60718",
)
print(result.trace_id, result.divergences)
```

**Replay with the same `r8` your agent is traced with**: a replay only
serves the spans its own client opens. With another `r8`, even one made the
same way, nothing is served: the whole agent runs live, side effects
included. The result's `divergences` say so (`missing_call`,
`replay_point_not_reached`), with an `other_client` divergence first that
names the fix, and a warning is logged at the first span the other client
opens. If your entry point takes `r8` as an argument, pass it the one
you replay with.

Both download the recording from the server, so they need the API key in
`REINCARN8_API_KEY`, as for recording. To replay without a server, pass a
cassette instead (`cassette`, below).

The trace viewer gives you these snippets, with both IDs filled in, under
**Replay from here** on any span. It also says how many steps, tokens and
dollars will be served from the recording. When a call before that span
[cannot be served](#what-can-be-replayed), so that the SDK would refuse the
replay, it names the call and the reason, and offers to replay from that
call instead.

The viewer does not run the replay itself: it can't run your agent. Paste a
snippet into your code, put your agent's module and entry point where it
says `./agent` and `runAgent` (`agent` and `run_agent` in Python), and run
it; the replay then shows up in the viewer, linked to its source. (The
example agent has a script for this: see below.)

## Which replay do I want?

| You want to | Use | See |
| --- | --- | --- |
| Rerun a recorded run offline, every call served, to check your code around it | A full replay: `r8.replay` without `fromSpanId` | [Full replay](#full-replay) |
| Fix a step and run the rest live, the steps before it served | A replay from a span: `fromSpanId` | [Try it with the example agent](#try-it-with-the-example-agent), [Concepts](#concepts) |
| Keep a run as a test that CI replays with no server and no key | A cassette test: pull the trace with `npx reincarn8 pull` (from `@reincarn8/cli`, installed in your project) or `python -m reincarn8 pull`, then `cassetteTest` (or Python's cassette tests) | [TESTING.md](TESTING.md#turn-a-failed-run-into-a-test) |
| Find the step where a failed run went wrong | `r8.findBreak` (`r8.find_break` in Python): replays from one step after another until the fixed agent passes | [Find where it broke](#find-where-it-broke) |

## Try it with the example agent

The example agent's weather API times out on its first call. Record a run,
then replay it from the failed `get_weather` call with the API fixed:

```bash
npm run example                                   # prints the trace ID
npm run replay -w examples/basic-agent -- <traceId>
```

(If the script can't replay, it says why, and npm adds `npm error Lifecycle
script` lines of its own after the message; `npm run -s replay ...` leaves
them out.)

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

The first LLM call came from the recording. `get_weather` ran live and
succeeded, so the agent did not retry, and the retry the recording has is
reported as a `missing_call` changed after the replay point: expected, so it
is listed apart from the divergences that would fail a test. The diff page shows the same: the first LLM call
served, `get_weather` changed from error to ok (the first divergence), the
retry only in the recording.

Pass a span ID as the second argument to replay from another step: the
viewer's span panel has **Copy span ID**, and for a cassette, each line of
`reincarn8 inspect <file>` ends with its span's ID. The script is [examples/basic-agent/src/replay.ts](../examples/basic-agent/src/replay.ts).

## Concepts

**Recording.** Any trace the SDK recorded. `r8.replay` downloads it as a
*cassette* from `GET /v1/traces/:traceId/cassette`: every span with its
input, output, error and `sequence` (the order spans started).

**Replay point.** The span you replay from, `fromSpanId`. It splits the
recording into regions:

| Region | Spans | What happens |
| --- | --- | --- |
| Before | Spans that started before the point, other than its ancestors | `llm`, `tool` and `retrieval` calls are served: their function is not called, and they return (or throw) what they did in the recording. `agent` and `function` spans run again, so the code inside them reaches the calls to serve |
| The point and its ancestors | The point, and the spans it runs inside | Run live |
| After | Spans that started after the point | Run live. A `tool` passes the side-effect gate first (below) |

`SpanOptions.replay` and `WrapOptions.replay` override the default for one
span: `"cache"` serves it, `"rerun"` runs it again.

**Matching.** Each call your code makes during the replay is matched to a
recorded span: one with the same kind and name, under the recorded span its
parent was matched to. Among those, the first one not yet used whose input
is equal wins; if none has an equal input, the first one not yet used, and
that is an `input_mismatch`. Calls run in parallel with the same name are
told apart by their inputs.

An input is taken when the call starts, before the function runs: a
function that changes its arguments (appends to a messages list, writes into
a state object) records them as it was called with them, and its replay call
compares equal. The same holds for a wrapped LLM call whose messages list the
caller appends to before reading the stream.

A served call does not run, so it does not make those changes again: a
later call that reads them gets another input than in the recording. You
see it as an `input_mismatch` on that later call, not on the one that
made the changes:

```text
input_mismatch: The tool "plain" call (step 2 of 2, recorded span e866765cf8dce94c) has another input than the recording: at [1].city, recorded "Oslo" vs now (absent)
```

To fix it, in this order:

1. A function that only changes in-process state (it calls nothing
   outside) needs no caching. Give it a kind that always runs in a replay,
   `function` or `agent`, or do not trace it. Only `llm`, `tool` and
   `retrieval` calls are served.
2. Otherwise, mark it `replay: "rerun"` (TypeScript `wrap`/`span`
   option, Python `replay="rerun"`): it runs again in a replay, makes its
   changes, and is still matched against its recorded input.

Inputs are equal when the SHA-256 of their canonical JSON is: the value as
the recorder serializes it (the same conversion of Dates, Maps, cycles and
so on), keys sorted. Key order, number formatting and how PostgreSQL stores
the value do not matter. A recorded input that was cut by `maxPayloadBytes`
carries the hash of its whole value, so it is still compared, up to 8 times
`maxPayloadBytes`.

Binary data (a `Buffer`, typed array or `ArrayBuffer`; Python `bytes`,
`bytearray` or `memoryview`) is recorded as
`"[Binary N bytes sha256:<64 hex>]"`, the SHA-256 of its raw bytes, the same
text in both SDKs. Two binaries of the same length are different inputs.
Recordings made before the hash hold `"[Binary N bytes]"`. Such a
recording still replays without `input_mismatch`: a live input also matches
when it is equal with each of its binaries cut back to that older form, so
its binaries are compared by length only.

**Divergences.** Where the replay did not follow the recording:

| Kind | Meaning |
| --- | --- |
| `input_mismatch` | A call matched a recorded one by kind and name, with another input. The message says which call (below) and where the inputs first differ |
| `unexpected_call` | Before the point, a call with no recorded counterpart |
| `name_mismatch` | The replay's root span has another name than the recorded root |
| `unexpected_trace` | A second root span (trace) started inside the replayed function. It is recorded as a normal trace |
| `missing_call` | A recorded call the replay never made (only the topmost: not its children, and never the point itself). When the recording made that call more than once in the same place, the message says which one (`The recording's 2nd tool "get_weather" call`), and "its retry" when the call before it failed |
| `replay_point_not_reached` | The replayed function finished without reaching the point |
| `other_client` | Listed first, when the replay diverged (`missing_call` or `replay_point_not_reached`) and another Reincarn8 client opened spans while it ran, or the function opened none with the replaying client. A replay that matched has none, even if another client was used on purpose |

An `input_mismatch` message names the call and the first difference:

```text
The llm "chat gpt-4o-mini" call (step 1 of 1, recorded span 0019fca25eb2dcca) has another input than the recording: at messages[0].content, recorded "You are a helper" vs now "You are a careful helper" (+1 more difference)
```

- **Which call:** its place among its parent's calls of that kind and name ("the 3rd llm …"), left out for the first or
  only one, as here. "Step 1 of 1" is its place among all the recording's `llm`, `tool` and `retrieval` calls, nested ones
  included, in the order they started (agent and function spans are not counted, and have no step).
- **Where:** the first JSON path where the two inputs differ, walking object keys in canonical order (by UTF-16 code
  units) and array indices. An LLM call traced by `wrapOpenAI`, `wrapAnthropic` or `wrapGenAI` (`wrap_openai`,
  `wrap_anthropic`, `wrap_genai`) has the request as its input, so the path starts at a request field: above, `messages[0].content` is the request's
  first message's content, the system prompt (the other difference is its `temperature`). A function wrapped with
  `r8.wrap` has its list of arguments as its input, so the path starts at the argument's index (`[0]` is the first
  argument). `at the top level` means the whole input differs, and `(absent)`
  means a key or element only the other side has. Each side is the value's canonical JSON, the text the input hash
  is taken of, cut to 120 code points with `…` appended when cut. `(+N more differences)` counts the other places
  the inputs differ.
- **A long string that differs late,** such as an edited system prompt: when both values are strings that first
  differ at code point 60 or later (counted from 0), each side is shown from 20 code points before the difference,
  with `…` outside its quote, and the path says where that is, counting code points from 1:
  `at [0][0].content (from character 481), recorded …"Be brief. Always say so." vs now …"Be brief. Never say so."`.
- When the recorded input was cut by `max_payload_bytes`, or a side has no input, the message ends after
  "the recording".

The divergence carries the same as `path`, `recorded` and `replayed`, set only for an `input_mismatch` with a
difference to show.

Every divergence has a `region`, which says whether it matters:

| Region | When | Meaning |
| --- | --- | --- |
| `before` | Before the replay point started | The run no longer does what the recording did, so the recording cannot stand in for it. With `onDivergence: "error"` (the default) the call throws `ReplayDivergenceError`; with `"live"` it runs live and the replay goes on |
| `point` | At the replay point | Its input changed (it still runs live), or the replay never reached it (`replay_point_not_reached`) |
| `after` | Once the replay point started | Expected: that part runs live, and replaying is how you find out it goes another way. Only reported, never thrown. A retry the recording needed and the replay no longer makes is a `missing_call` here |

The region is decided by when the divergence happened, not by where the
matched span was recorded. A `missing_call` has no live call, so it takes
the region of the recorded span: `after` when it was recorded after the
point, `before` otherwise. A test that replays a recording should fail on
`before` and `point` divergences only.

**After a divergence throws, the replay stops making calls.** Every later
`llm`, `tool` or `retrieval` call in that replay throws `ReplayDivergenceError`
too, with the first divergence as its `divergence` and a message that says
the call was not run (`llm "chat" was not run: the replay already
diverged at llm "chat" (…)`). It is not served, not run, matched to no
recording and adds no divergence; its span has `reincarn8.replay.mode`
`"blocked"` and `reincarn8.replay.blocked_reason` `"after_divergence"`,
and counts in `calls.blocked`. So does the call that diverged and threw:
`blocked` counts tools blocked for a new input and calls stopped at a
divergence.
`agent` and `function` spans still run. Without this, a retry of the call
that diverged (a framework's, such as CrewAI's task retry, or your own)
would be matched to the next recorded call, could start the replay point
and run live from there, and the replay would end as a success. Code that
catches the error and goes on can make no more model or tool calls in that
replay. A `ReplayBlockedError` does not do this: a blocked tool is handed
back to the model, and the run goes on.

**The side-effect gate.** After the point, a `tool` call with an input the
recording does not have would do something new: send another email, charge
another card. It throws `ReplayBlockedError` instead, unless the tool is in
`liveTools`. A tool not in `liveTools` whose input equals its recording is
served instead of run again. `llm`, `retrieval`, `agent` and `function`
spans are not gated.

**The replay trace.** The replay is recorded like any run, with these
attributes:

- on its root span, `reincarn8.replay.source_trace_id` and, for a replay
  from a span, `reincarn8.replay.from_span_id`, from which the server links
  it to its source (`GET /v1/traces?replayOf=`). A full replay, such as a
  cassette test's, has no `from_span_id`; its `replayOf.spanId` is `null`;
- on every span, `reincarn8.replay.mode` (`cached`, `live` or `blocked`),
  `reincarn8.replay.source_span_id` when it was matched, and
  `reincarn8.replay.divergence` when it diverged.

A served span records the recorded output and model, and no token usage or
cost: the replay trace's totals are what the replay itself spent. The diff
reports what the served steps cost in the recording as "saved".

**The diff.** `GET /v1/diff?base=<source>&head=<replay>`, shown at
`/diff?base=&head=` in the viewer, aligns the two traces span by span.
For a replay, spans are paired through `reincarn8.replay.source_span_id`;
for two unrelated traces, by their place in the tree (kind, name and order
among siblings). Each row is one of:

| Row | Meaning |
| --- | --- |
| `same` | The span is the same on both sides |
| `changed` | It differs, with the fields that differ: name, status, error, input, output, model |
| `added` | Only in the head |
| `removed` | Only in the base |
| `cached` | Served from the recording |
| `skipped` | Recorded under a span that was served, so never reached |
| `not_run` | The replay stopped before it: a recorded span after the last one the replay reached, when the head's run ended in an error, or a call it blocked with the recorded input. A replay that succeeded with fewer calls took another path, so those spans stay `removed` |

A call the replay blocked because its input differed is an `arguments`
divergence, and the agent that failed only because of it is not counted
again. The first divergence is the earliest changed, added or removed row
with no differing row below it: the deepest place the runs first went apart.

A live step rarely answers word for word as recorded, so each differing
row is also classed: `status` (ok on one side, error on the other, or
another error type), `path` (another tool or span, a span only on one
side, other tool calls), `arguments` (the same tool with other arguments,
or another model) or `wording` (the same step with other text). When there
are wording-only rows, the viewer's **Hide wording-only changes**, on by
default and remembered, greys them out, and **Jump to
first divergence** then goes to the first row that is not wording. See
[INGESTION_API.md](INGESTION_API.md#divergence-classes).

## When a replay or cassette test fails

Each message below is one a replay or a cassette test gives. The first
divergence is the one to fix: later ones often follow from it.

- **`input_mismatch`**: a call had another input than in the recording.

  ```text
  input_mismatch: The tool "plain" call (step 2 of 2, recorded span e866765cf8dce94c) has another input than the recording: at [1].city, recorded "Oslo" vs now (absent)
  ```

  If you changed that input on purpose (an edited prompt, a new argument),
  record the cassette again ([record modes](TESTING.md#record-modes)).
  If not, the input is built from the clock, random numbers or fresh IDs
  ([Limitations](#limitations)), or from state that a served call no longer
  changes ([Matching](#concepts), with the fix list).
- **`unexpected_call`**: before the replay point, your code made a call the
  recording does not have.

  ```text
  tool "send_email" has no recorded counterpart under llm "chat" (a964000000000001)
  ```

  The run took another path: record again if that was the change, else find
  what made it branch (a served call's side effect, nondeterministic code).
- **`missing_call`**: a recorded call the replay never made.

  ```text
  The recording's 2nd tool "get_weather" call (its retry, f0acff8f87a6b1cc) has no counterpart in the replay
  ```

  After the replay point it is expected (above, the fixed tool needed no
  retry). Before it, the run skipped a call it used to make.
- **`was not run`**: a call after the first divergence, stopped so the replay
  stays offline.

  ```text
  llm "chat" was not run: the replay already diverged at llm "chat" (a964000000000001)
  ```

  Fix the divergence it names.
- **`replay_point_not_reached`**: the function finished before the span you
  replay from.

  ```text
  The replay never reached tool "get_weather" (f0acff8f87a6b1cc)
  ```
- **`other_client`**: the agent's calls went through another client.

  ```text
  The tool span "get_weather" was opened by a different Reincarn8 client than the one replaying, so it ran live and nothing was served. Replay with the client your agent is traced with (import the agent's own r8) instead of creating a new client.
  ```

  Or, when the function opened no span with the replaying client and no other client was seen:

  ```text
  The replay's function opened no span with the replaying client, so nothing was served. If your agent is traced with another Reincarn8 client, replay with that one (import the agent's own r8).
  ```

  Call the agent the way the recorded run did, with the same input. If every
  step ran live, the agent is traced with another `r8` than the one you
  replayed with: use the agent's own.
- **`name_mismatch`**: the root span has another name.

  ```text
  The replay's root is "renamed", the recording's is "weather-agent"
  ```

  Give the trace its recorded name, or record again.
- **`ReplayBlockedError`**: after the replay point, a tool was called with a
  new input.

  ```text
  The tool "lookup" would run live with a new input; add "lookup" to liveTools to allow it
  ```

  Add it to `liveTools` (`live_tools`) if running it again is safe; see
  [the side-effect gate](#concepts).
- **`ReplaySetupError`**, before your function runs (all codes:
  [Errors](#errors)). Two common ones, as Python words them (TypeScript
  names `sourceTraceId`, `apiKey` and `span.setOutput()`):

  ```text
  Replaying a source_trace_id needs the Reincarn8 server: set api_key (or REINCARN8_API_KEY) and keep the SDK enabled, or pass a cassette instead.
  1 recorded call before the replay point cannot be served: tool "fill" (39125d623b1cc3a5): its output was set with span.set_output(), so what the caller received was not recorded
  ```

  See [What can be replayed](#what-can-be-replayed).

A failing cassette test starts with the cause in parentheses, then lists
these messages:

```text
the replay did not follow the cassette (input_mismatch at the tool "plain" call, step 2 of 2):
```

## Find where it broke

You have a failed trace and a fix, but which step should the replay start
from? `r8.findBreak` (TypeScript) or `r8.find_break` (Python) tries for you: it replays the trace
with your fixed agent from one candidate step after another, and reports
the latest step from which the run now succeeds.

```ts
import { outputMatches, toolNotCalled } from "@reincarn8/sdk/testing";

const result = await r8.findBreak({
  sourceTraceId: "4bf92f3577b34da6a3ce929d0e0e4736",
  run: () => agent.run("Book a trip to Paris"),
  liveTools: ["book_hotel"],
  expect: [outputMatches(/Booked/), toolNotCalled("refund")], // optional
});
if (result.found) {
  console.log(`It broke at ${result.found.name} (${result.found.spanId});`);
  console.log(`the fixed run is trace ${result.found.replayTraceId}`);
}
```

```python
import re

from reincarn8.testing import output_matches, tool_not_called

result = r8.find_break(
    lambda: agent.run("Book a trip to Paris"),
    source_trace_id="4bf92f3577b34da6a3ce929d0e0e4736",
    live_tools=["book_hotel"],
    expect=[output_matches(re.compile("Booked")), tool_not_called("refund")],  # optional
)
if result.found:
    print(f"It broke at {result.found.name} ({result.found.span_id});")
    print(f"the fixed run is trace {result.found.replay_trace_id}")
```

`await r8.afind_break(...)` runs an async agent and awaits async checks. The
Python result is the same, in snake case (`FindBreakResult`,
`FindBreakAttempt`, ...): `stopped_by`, `replay_trace_id`,
`expect_failures`, `blocked_tools`, and `usage` as `input_tokens`,
`output_tokens` and `cost_usd`. Options are keyword arguments:
`source_trace_id` or `cassette`, `candidates`, `expect`, `live_tools`,
`strategy` and `max_attempts`. After each attempt, Python's `find_break`
waits up to 30 seconds for that attempt's replay trace to be sent before it
starts the next one: a replay serves recorded calls in about a millisecond
each, so the attempts of a long run would otherwise end spans faster than
they are sent, and the oldest would be dropped from the queue, leaving the
replay traces the result links to incomplete.

**Candidates.** By default: the recording's `llm` and `tool` spans, in the
order they started, that ran before the run failed. The run failed at its
failure point; the steps before it are those that started before it and
those inside it, since an `agent` or `function` span makes its calls
before it throws. All of them when nothing failed.

**The failure point** passes over failed calls the run recovered from, such
as a 429 that was retried, a tool error the model was shown, or the
Anthropic SDK's client-side refusal that Pydantic AI answers with a stream.
A failed span is recovered when a later sibling (same parent, higher
`sequence`) started at or after it ended: its caller went on to do more
work. From the failed root (the one that ended last, if there are several;
a span whose parent is not in the trace counts as a root), the search goes
down through the failed children that were not recovered, taking the one
that ended last (on a tie, the one that started later), until none remain.
That span is the failure point: a call that ended the run, or the agent's
own code when it failed after only recovered failures. Both SDKs
compute it alike, checked against the same cases
(`fixtures/contract/failure-point.json`); the TypeScript SDK exports it as
`failurePoint(spans)`. The server computes it too: a trace's
`failureSpanId` and `recoveredSpanIds` (see
[INGESTION_API.md](INGESTION_API.md#failure-point)). The viewer's **Jump to
failure** button goes to the first, and a **↻ recovered** badge marks the
others.

Times are compared in whole milliseconds, so a parallel call that started
in the millisecond a failed call ended, though before it ended, makes that
call read as recovered. A framework that catches an error, makes another
call, then raises the same error again makes the real failure read as
recovered too; the failure point is then its parent, which replays more
than needed but never blames the wrong step.

When the failed span is an `agent` or `function` span, a bug in the
agent's own code, it is the latest candidate too, so linear tries it
first. Its attempt serves every recorded LLM and tool call and runs only
the fixed code live, so it costs no LLM call:

- a span that made no calls of its own is replayed from;
- a span that did (the root, or a sub-agent that called the LLM before it
  threw) is replayed in full, with no replay point, since replaying from it
  would run all its calls live. The step is reported as that span, with
  `fullReplay: true` (`full_replay` in Python). A full replay counts only
  if the fixed run makes the recorded calls and no new ones: a call the
  recording does not have is a divergence, and the search goes on to the
  steps before.

A span inside another `llm`, `tool` or `retrieval` call is never a
candidate, since a replay serves that call whole. Pass `candidates` (span
IDs) to choose your own: each is replayed from.

**Order.** With `strategy: "linear"` (the default) it replays from the
latest candidate, then the one before, and so on, and stops at the first
success. Starting later serves more of the recording and runs less live,
so this finds the most recent good starting point with the fewest live
calls. `strategy: "bisect"` halves the candidates instead, and **assumes**
that once a replay from a step succeeds, a replay from any earlier step
succeeds too: the earlier the start, the more of the fixed agent runs.
When that holds, both find the same step; when it does not (a step that
only works with a recorded answer after it), bisect may miss the latest
success. Use linear when unsure.

**Success.** A replay counts when the run returns without throwing, no
step before the candidate diverged from the recording, no tool was
blocked, and every check in `expect` holds. These are the [outcome
checks](TESTING.md) of cassette tests: `outputEquals`, `outputMatches`,
`toolCalled`, `toolNotCalled` and `satisfies`.

**Side effects.** Tools run live only when `liveTools` allows them, as in
`r8.replay`: any other tool whose input changed is blocked, and that
attempt reports it in `blockedTools` with status `blocked`. A replay runs
its starting step live, so a tool not in `liveTools` is never a
candidate: it is listed in `skipped` instead. A tool you did not allow
never runs, except one marked `replay: "rerun"` (in Python, also one named
in a framework helper's `rerun=` list), which runs in every attempt, as in
every replay: state it writes is there each time.

**Cost.** At most `maxAttempts` replays (default 8), one at a time; the
search stops there with `stoppedBy: "max_attempts"`. A bisect stopped
there still returns the latest success it found, which may not be the
latest step that would succeed. A bisect needs about log2(candidates)
attempts to narrow down to one step: about 7 for 100 candidates, 10 for
1,000 and 14 for 10,000. So the default of 8 stops short above about 250
candidates; raise `maxAttempts` (`max_attempts`), or pass fewer
`candidates`, for a long run. Each attempt
reports the `usage` (tokens and cost) of its live steps, and its replay
trace.

| Result field | Meaning |
| --- | --- |
| `found` | `{ spanId, name, kind, fullReplay, replayTraceId }`: the step, and the trace of the replay that succeeded from it, to [make a test](TESTING.md) of. `null` when no replay succeeded |
| `stoppedBy` | `"found"`, `"exhausted"` (no candidate left to try) or `"max_attempts"` |
| `candidates`, `skipped` | The steps considered, in recorded order; the tools left out, with why |
| `attempts` | One per replay, in the order run: the step (with `fullReplay`), `status` (`succeeded`, `failed`, `expect_failed`, `blocked`, `diverged`, `not_reached`), `replayTraceId`, `error`, `expectFailures`, `blockedTools`, `divergences` (before or at the step), `calls`, `usage` and `durationMs` |

It rejects (raises, in Python) only with `ReplaySetupError`, before any replay: bad options,
a candidate not in the trace, or a trace that cannot be downloaded. In Python it also raises
`TypeError` at its first replay if the agent returns a generator (see [python/README.md](../python/README.md#record-and-cassette-tests)).
There is no CLI command yet: the search runs your agent, so it lives in
your code.

## What can be replayed

- **A trace recorded by the SDK**, once its root span has arrived. Spans
  sent without a `sequence` (by plain HTTP, or before sequences existed)
  make the cassette answer 409 and `r8.replay` fail with `not_replayable`.
  Two spans with the same `sequence` make it fail with `invalid_cassette`.
  One such span anywhere in the trace is enough, so the viewer then offers
  no replay from any span, and says which span it is.
- **From any span** under the trace's first root. A span whose parent never
  arrived cannot be reached.
- **When every call to serve has a usable recording.** Checked before your
  function runs, so a replay never fails halfway for want of one. A call
  before the point can be served if:
  - its output is the function's return value: a span whose output was set
    with `span.setOutput()` cannot be served, since what the caller received
    was not recorded (`reincarn8.output.source` is `set_output`);
  - its return value is not something the caller had yet to read.
    A generator, a stream or another iterable gives its values only as the
    caller loops over it, after the call. In TypeScript, when its JSON has no
    value in it, only empty objects or lists, the span has no output, and
    `reincarn8.output.source` is `async_iterable` or `iterator`. In Python,
    so does a generator or an async generator returned by a function traced
    with `r8.wrap`, `r8.span` or a traced tool, whose span stays open while
    the caller reads it. To replay such a call, return the values as an array
    (a list in Python). An iterable that holds its data, such as a client's
    page of results with its `data`, is recorded and served as its JSON, and
    so are an array, a `Map` and a `Set`, and in Python a list, tuple, dict,
    set, str, bytes or pydantic model. So is a stream object with data of its
    own, such as Node's `Readable` or Anthropic's `MessageStream`: a replay
    serves that data, which cannot be looped over;
  - it is not a Vercel AI SDK tool whose streamed result was cut short, as
    when the run was aborted (`reincarn8.stream.incomplete`): the run never
    got that tool's result;
  - its output was not cut by `maxPayloadBytes`, nor, for a Gemini call,
    the response or chunks kept beside it;
  - content was captured (`captureContent` was not off).

  A call that failed in the recording can be served: it throws again
  (see [recorded failures](#a-call-that-failed-in-the-recording)). The one
  exception is a Gemini call that gave its caller something before it
  failed, when that was cut by `maxPayloadBytes`.
  Otherwise `r8.replay` rejects with `not_replayable` and lists the spans.

## Replaying with a mask

A [`mask`](../packages/sdk/README.md#mask) hides secrets and personal data
in what is recorded. A replay masks each call's input before it compares it,
so use the same mask to record and to replay:

- **A served call returns the masked text.** The recording has no other. Code
  that needs the real value, such as a tool that runs live after the replay
  point with an email address an earlier call returned, gets `[masked email]`.
- **A recording made without the mask, or with another, differs** wherever the
  mask hides something: the replay reports `input_mismatch` there. Record it
  again.
- **Two values hidden by the same placeholder look equal.** A replay that asks
  for another masked email than the recording did is not told apart from it.
- **A mask of your own must leave its own result alone.** What a call served
  comes back as part of the next call's input, and is masked again. If masking
  `[masked]` gives anything else, the two differ.
- **Hide a value the same way everywhere.** `createMask` hides `{ password:
  "hunter2" }` by its name. If the agent then passes `hunter2` alone to a tool,
  nothing says it is a secret: it is recorded as it is, and in a replay the
  tool gets `[masked]` instead. `patterns` finds it in both places.

## Limitations

- **A cached span's effect on the program must flow through its return
  value.** A served call is not run: whatever else it did does not happen.
  If a tool writes a file, fills a cache, mutates an argument, sets a
  variable or emits an event, and later code depends on that, the replay
  goes another way than the recording. Return what the rest of the program
  needs.
- **Side-effecting functions must be wrapped as kind `"tool"`.** Only tools
  are gated after the point, and only `llm`, `tool` and `retrieval` are
  served before it. A function that sends email wrapped as `"function"`
  runs again before the point, and sends it again.
- **Code that runs again must be deterministic.** `agent` and `function`
  spans before the point run again. If they use the clock, random numbers or
  fresh IDs to build a call's input, that input differs from the recording
  (`input_mismatch`). Get such values from a wrapped tool, so they are
  served.
- **Only the first root trace is replayed.** A second trace started inside
  the replayed function is recorded as a normal trace and reported as
  `unexpected_trace`. Replays do not nest.
- **Inputs are compared only when they can be.** When the replaying SDK has
  `captureContent: false`, or a recorded input is larger than 8 times
  `maxPayloadBytes`, calls are matched by kind and name alone, and
  `result.inputsVerified` is false. (A recording made with `captureContent:
  false` can't be served at all: see [What can be replayed](#what-can-be-replayed).)
- **A served tool that streamed its result gives only the last value.** This
  is for the Vercel AI SDK, where a tool's `execute` can be an async
  generator: the last value it yields is the tool's result, and the ones
  before it (a "loading" status, say) are not recorded. The model is sent
  the same result; an interface that shows the earlier values has none to
  show. See [AI_SDK.md](AI_SDK.md#replay).
- **A served stream arrives in fewer, larger pieces.** It is rebuilt from
  the recorded response, not from the chunks the provider sent, so each
  piece of text or JSON comes in one event:
  - Anthropic: each content block's text, thinking or tool-input JSON is a
    single `content_block_delta` (a thinking block also gets its
    `signature_delta`).
  - OpenAI Chat Completions: per choice, one chunk carries the role and the
    whole content, and one more carries every tool call whole, with its
    `id`, `name` and full `arguments` string; then the finish reason, and
    a usage chunk if the request asked for one. Arguments the model streamed
    in many pieces arrive as one string, the pieces joined.
  - OpenAI Responses: each text part, and each function call's arguments, is
    a single `.delta` event, followed by its `.done` event.

  Code that counts delta events or chunks, or shows progress per chunk, sees
  fewer than in the recording. What they add up to is the same: the joined
  text, the joined `partial_json` (byte for byte; see
  [provider fidelity](#json-return-values-and-provider-fidelity)), the
  joined `arguments` string, and what `finalMessage()`,
  `finalChatCompletion()` and `finalResponse()` return.
- **Recordings stored before migration 006** keep objects' keys in the order
  PostgreSQL's JSONB put them in (shorter keys first). See below.

## JSON return values and provider fidelity

A served call returns the recorded JSON: what the recorder made of the
return value, read back with `JSON.parse`.

- **Kept:** strings, numbers, booleans, null, arrays, plain objects, and the
  order of object keys.
- **Changed:**
  - a `Date` comes back as its ISO string;
  - a `Map` as an object of its entries, a `Set` as an array;
  - a class instance as a plain object of its own enumerable properties,
    without its prototype or methods (a `toJSON` is honored);
  - a `BigInt` as a string; `NaN` and `Infinity` as `null`; `-0` as `0`;
  - binary data (Buffer, typed arrays) as a marker string, not its bytes;
  - a cycle as the string `"[Circular]"`;
  - NUL characters and unpaired surrogates as U+FFFD, since PostgreSQL
    cannot store them.
- **Dropped:** `undefined` properties, functions and symbols. That includes
  an iterator: a served page of results has its `data`, but cannot be
  looped over to get the next pages.

In Python, a served call returns what the recorder made of the value, read
back as JSON (`tests/test_json_return_values.py` checks each of these):

- a `datetime` as its ISO string in UTC with milliseconds, as JavaScript's
  `toISOString` gives it (a naive one is taken as local time); a `date` or
  `time` as its `isoformat()`;
- a `tuple`, `set` or `frozenset` as a list;
- `Decimal`, `UUID` and paths as their `str()`;
- an `Enum` member as its value;
- a dataclass as a dict of its fields, a pydantic model as its
  `model_dump(mode="json")`, and another object as a dict of its attributes
  that don't start with `_`; an object with none of these, such as one with
  `__slots__`, as its `str()`;
- an exception as `{"name": <its class name>, "message": <its str()>}`;
- an `int` beyond JavaScript's safe integers (2^53) as the nearest float;
  `nan` and the infinities as `None`; dict keys as strings;
- `bytes`, `bytearray` and `memoryview` as the binary marker string above.

So code after a served call should treat its result as data. A served
function that returned a Date or a class instance (in Python, a `datetime`,
a dataclass or a model) gives the program a string or a plain object (a
dict), and the program may behave differently.

### A call that failed in the recording

A served call that failed in the recording throws again, rebuilt from the
recorded error: its type, message, stack and HTTP status. The status is
recorded from the error's `status` (openai's and anthropic's `APIError`),
else from its `statusCode` (the AI SDK's `APICallError`).

- **By default** it is an `Error` whose `name`, `message` and `stack` are
  the recorded ones, with the recorded status as `status`, so a retry
  policy that reads it, such as LangChain.js's or the client's own, decides
  as it did live. It is not an instance of the original class: catch it by
  `error.name`, not `instanceof`. It has `reincarn8Replayed: true`.
- **An LLM call traced with `wrapOpenAI` or `wrapAnthropic`** throws the
  client's own error class instead (`RateLimitError`, `BadRequestError`
  ...), so `instanceof` holds as it did live. The class is the one the
  client has under the recorded type's name, when it is the client's
  `APIError` or extends it; else, with a recorded status, the one the
  client's `APIError.generate` picks for it. It has the recorded message
  and stack, and no body or headers, which were not recorded. With no such
  class and no status, it is the default `Error` above.
- **A Gemini call traced with `wrapGenAI`** throws the client's `ApiError`,
  with the recorded status and message, when the process has seen a live one
  or was given the class (`errorClass`); else the default `Error` above,
  named `ApiError`. A stream that broke off yields the chunks it had sent,
  then throws. In Python, a call traced with `wrap_genai` raises
  google-genai's `ClientError` or `ServerError`, by the recorded status,
  with the recorded `code`, message and RPC `status` (a TypeScript
  `ApiError` too); a stream that broke off yields its chunks, then raises.
- **A model call traced with `reincarn8Middleware`** whose recording failed
  with an `APICallError` throws one the AI SDK takes for its own, so the
  AI SDK retries it as it did live, and each retry is served from the next
  recorded attempt. See [AI_SDK.md](AI_SDK.md#replay).
- **In Python** it is a `RecordedCallError`, a class named after the
  recorded type: catch it by that name, or as `RecordedCallError`. When the
  type is a built-in exception (`ValueError`, `KeyError`,
  `ConnectionError`), it is an instance of the built-in too. It has
  `recorded_type`, `recorded_stack`, the status as both `status` and
  `status_code`, and `reincarn8_replayed = True`. A served openai or
  anthropic LLM call raises an instance of the SDK's own error class as
  well, chosen as in TypeScript. `is_replayed_error(error)` (from
  `reincarn8`) is true for all of these, and false for the replay's own
  errors, your code's errors and anything that is not an exception.

`isReplayedError(error)` (from `@reincarn8/sdk`) tells all of these apart
from your code's own errors and from the replay's own errors
(`ReplayDivergenceError`, `ReplayBlockedError`, `ReplaySetupError`),
for which it is false.

### LLM calls

LLM calls traced with `wrapOpenAI` and `wrapAnthropic` are served as
responses rebuilt from the recording:

- OpenAI Chat Completions: a `chat.completion` with the recorded messages,
  finish reasons, usage, model and response ID (`created` is the recorded
  start time, `logprobs` is null). A streamed call yields chunks rebuilt
  from it: per choice, its role and content, its tool calls whole, its
  finish reason, and a usage chunk when the request asked for one.
- OpenAI Responses: the recorded response, or its output items and usage;
  a recorded `failed` response is thrown as an error. Streams are rebuilt
  as events.
- Anthropic Messages: a `Message` with the recorded content blocks, stop
  reason and usage; streams are rebuilt as `message_start`, content block
  and `message_stop` events. A tool call's `input_json_delta` carries the
  input JSON text exactly as the model streamed it (spacing, `1.0`, key
  order), in one piece, so code that keeps the streamed text gets the same
  bytes. The SDK records that text next to the parsed `input`, under the
  reserved key `reincarn8.input_json`, and never hands that key to your
  code. A call recorded without streaming, or by an SDK from before this
  key, has no such text: its input is written out with `JSON.stringify`.
- The recorded model is kept, even if the request now names another.
- The promise has `withResponse()` and `asResponse()`. Their response is
  a stand-in, since there was no HTTP call: status 200, a `content-type`
  header and nothing else, no `url`, and `request_id` null. Its body is the
  recorded reply as the API's JSON, which `json()` and `text()` read (for
  the OpenAI Responses API, without the client's `output_text`). A call
  recorded with `asResponse()` kept no output, since the body was yours to
  read, so a replay has no recorded reply to serve for it.
- The clients' own helpers are served as well: `parse()`, `stream()` and
  `runTools()` of `openai`, and `parse()`, `stream()`, message threads and
  the tool runner of `@anthropic-ai/sdk`. They read and parse the served
  reply as they would a live one.
- A served stream is rebuilt as objects, not as the API's event-stream
  text: its `withResponse()` response has a body that cannot be read, its
  `asResponse()` rejects, and it has no `tee()` or `toReadableStream()`.
  Read it with `for await`.

Gemini calls traced with `wrapGenAI` are served whole, from the response
the span keeps beside its output:

- `generateContent`: the recorded response, every field of it but the HTTP
  headers, with `sdkHttpResponse: { headers: {} }`. A thought signature is
  the recorded one, so a next turn that sends it back matches.
- `generateContentStream`: the recorded chunks, as they came. A chat keeps
  each chunk as an entry of its history, so its next turn matches too.
- **The only made-up stream** is that of a call recorded with
  `generateContent` and replayed with `generateContentStream`: the whole
  response, as one chunk. The other way round, the merged response is
  served.
- A tool the client would run itself (automatic function calling) does not
  run when the call is served.
- **Your request object changes as it does live,** so code that sends it
  again sends the same request. A JSON Schema given as
  `config.responseSchema` is moved to `responseJsonSchema`. In a streamed
  call with automatic function calling, `contents` is set to a new list,
  with the tools' turns added, as you read past their results; the array you
  passed is left alone. The made-up stream above has no such turns to add.
- An aborted `config.abortSignal` ends a served stream with its reason.
- Served responses log none of the client's warnings when the process has
  not seen its own response class (see the
  [SDK README](../packages/sdk/README.md#wrapgenaiclient-options)).

In Python, calls traced with `wrap_genai` are served the same way, as
google-genai's own `GenerateContentResponse` objects, `parsed` included
(see the [Python README](../python/README.md#gemini-google-genai)). A
cassette recorded in either SDK replays in the other, with one difference
for a streamed call with automatic function calling: the Python client
yields no chunk for the tools' results, where `@google/genai` does. A
Python recording of such a call replays in TypeScript without them (and
so without the tools' turns added to `contents`); a TypeScript one replays
in Python with them left out, as the Python client would. A failed call
recorded in Python (`ClientError`, `ServerError`) is thrown by a TypeScript
replay as the default error of that name, with the recorded status and
message.

Fields the recording did not keep (headers, `system_fingerprint`, request
IDs, rate-limit information) are absent.

## API

This section is the TypeScript API. In Python,
`r8.replay(fn, *, source_trace_id=None, cassette=None, from_span_id=None, live_tools=(), on_divergence="error")`
and `await r8.areplay(...)` take the same options in snake case, the cassette
as a dict, and return a `ReplayResult` with the same fields: see
[python/README.md](../python/README.md#replay).

### r8.replay(options, fn)

```ts
r8.replay<T>(options: ReplayOptions, fn: () => T | Promise<T>): Promise<ReplayResult<Awaited<T>>>
```

Runs `fn` as a replay. `fn` should call your agent the way production does:
the replay recognizes calls by the spans they open. It runs outside any
span of the caller. `r8.replay` rejects only with `ReplaySetupError`, before
`fn` runs; what `fn` returns or throws is in `result.outcome`. In Python,
`r8.replay` also raises `TypeError` once `fn` has returned a generator (see
[python/README.md](../python/README.md#record-and-cassette-tests)).

Spans are sent as for any run; call `r8.flush()` (or `r8.shutdown()` before
exiting) before opening the replay in the viewer.

### Full replay

Without `fromSpanId`, the whole run is replayed:
- every matched `llm`, `tool` and `retrieval` call is served from the recording,
  the root too: a replay of a bare model or tool call makes no request and
  does not run the tool;
- `agent` and `function` spans run again;
- the result's `fromSpanId` and `reachedReplayPoint` are `null`.

There is no replay point, so every divergence has region `before`. With
the default `onDivergence: "error"`, a divergence throws at the call that
diverged. This is the replay that [traces as tests](TESTING.md) use.

### ReplayOptions

| Option | Type | Meaning |
| --- | --- | --- |
| `sourceTraceId` | string | The recorded trace, downloaded from the server. Give this or `cassette` |
| `cassette` | `Cassette` | The recording itself (`GET /v1/traces/:traceId/cassette`), to replay without a server. Works with the SDK disabled |
| `fromSpanId` | string | The span to replay from. Leave it out for a full replay (below) |
| `liveTools` | `"all"` or `string[]` | Tools allowed to run live after the point with a new input. Default: none |
| `onDivergence` | `"error"` or `"live"` | What a divergence before the point does. Default `"error"` |

### ReplayResult

| Field | Meaning |
| --- | --- |
| `traceId` | The replay trace: the first root span `fn` started. All zeros if it started none |
| `sourceTraceId`, `fromSpanId` | As given; `fromSpanId` is `null` for a full replay |
| `outcome` | `{ ok: true, value }` or `{ ok: false, error }`: what `fn` returned or threw |
| `reachedReplayPoint` | Whether the point ran; `null` for a full replay |
| `inputsVerified` | False when some call was matched by kind and name alone |
| `divergences` | `ReplayDivergence[]`: `kind`, `region` (`"before"`, `"point"` or `"after"`), `name`, `spanKind`, `spanId?` (in the replay), `sourceSpanId?` (in the recording), `message`, and for an `input_mismatch` with a difference to show, `path?`, `recorded?` and `replayed?` |
| `calls` | `{ cached, live, blocked }`: spans of the replay trace by mode. `blocked` counts tools blocked for a new input and calls stopped at a divergence |
| `steps` | `ReplayStep[]`, in the order they started: `spanId`, `parentSpanId`, `sourceSpanId`, `name`, `kind`, `mode`, `status`, `durationMs` |

### Errors

| Error | When |
| --- | --- |
| `ReplaySetupError` | `r8.replay` could not start. `code` says why (below); for `not_replayable`, `spanIds` lists the spans that cannot be served |
| `ReplayDivergenceError` | Thrown at a call before the point that differs from the recording, with `onDivergence: "error"`, and then at every later model, tool or retrieval call of the replay, which does not run. `divergence` describes the first |
| `ReplayBlockedError` | Thrown at a tool call after the point with a new input, when the tool is not in `liveTools`. `toolName` names it. Its message: `The tool "lookup" would run live with a new input; add "lookup" to liveTools to allow it` (`live_tools` in Python) |

The three have `isRetryable: false`, and LangChain.js's
`Symbol.for("langchain.errors.retryable")` set to false, so the frameworks
that retry a failed model call (the AI SDK, Mastra, LangChain.js) never
retry them: a retry would meet the next recorded call. Both properties
are non-enumerable. A call the recording failed is not one of these: see
[recorded failures](#a-call-that-failed-in-the-recording).

| `ReplaySetupError.code` | Meaning |
| --- | --- |
| `invalid_options` | Options missing or malformed (both or neither of `sourceTraceId` and `cassette`, a bad ID) |
| `no_server` | No server to download from: the SDK has no API key, the server cannot be reached, or it answered with an unexpected status |
| `unauthorized` | The server refused the API key |
| `cassette_not_found` | The key's project has no such trace |
| `invalid_cassette` | The cassette is not a valid recording |
| `span_not_found` | The recording has no span `fromSpanId` |
| `not_replayable` | The trace or a call to serve cannot be replayed, or `fromSpanId` is not under the trace's root (see [What can be replayed](#what-can-be-replayed)) |
| `nested_replay` | `r8.replay` was called inside another replay |

Outside a replay the SDK behaves exactly as before: none of these is ever
thrown into your code.

### Server endpoints

- `GET /v1/traces/:traceId/cassette`: the recording.
- `GET /v1/traces?replayOf=<traceId>`: the replays of a trace, newest first.
- `GET /v1/diff?base=<traceId>&head=<traceId>`: two traces aligned span by
  span.

Every field is in [INGESTION_API.md](INGESTION_API.md).
