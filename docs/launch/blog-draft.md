> **DRAFT.** Not published. Check every number against a fresh run before publishing.

# Replaying AI agents from the step that broke

<!-- check-number -->
An agent run fails at step 7 of 9. Maybe a tool timed out, the model picked the wrong tool, or a parser choked on its output.

You fix the code, and now you want to know whether the fix works. That leaves two bad options:
- **Run the whole agent again.**
  <!-- check-number -->
  - You pay for steps 1 to 6 a second time, in tokens and in minutes.
  - The model may not even take the same path to step 7.
- **Mock everything by hand.** You write fakes for each call before step 7, and they drift from what really happened.

Reincarn8 takes a third path: **replay the recorded run from the step that broke.**

It works with TypeScript and Python agents, on the OpenAI, Anthropic and Gemini clients directly or through LangGraph (Python),
CrewAI, Pydantic AI, the Vercel AI SDK, the OpenAI Agents SDK and more, in [docs/INTEGRATIONS.md](../INTEGRATIONS.md).

## Try it

<!-- demo-link: pages -->
- **In your browser, nothing to install:** [the demo](https://harshdeepsingh888-ps.github.io/reincarn8/), recorded runs, read-only.
<!-- check-number -->
- **Offline in two minutes, no server and no key:** [Python](../../python/README.md#try-it-offline) or [TypeScript](../../packages/sdk/README.md#try-it-offline).
<!-- check-number -->
- **The full stack in 10 minutes:** [the quickstart](../../README.md#quickstart-the-first-10-minutes).

## Record, then replay from step N

The SDK records every agent step, LLM call and tool call as a span, with its input and output. You wrap what the agent calls, and put one trace around the run:
- `wrapOpenAI` or `wrapAnthropic` for those clients;
- `reincarn8Middleware` and `traceTools` for the Vercel AI SDK;
- `r8.wrap` for your own functions and tools;
- `r8.trace` around the whole run, so that its spans form one trace.

To replay from a span, run your agent inside `r8.replay`:

```ts
const result = await r8.replay(
  { sourceTraceId, fromSpanId },
  () => runAgent(question),
);
```

What happens in the replay:
- **Before the chosen span:**
  - every LLM, tool and retrieval call returns its recorded result, without running;
  - no network calls, no tokens;
  - your own code runs again for real.
- **The chosen span and everything after it** run live, except some tool calls (below).
- **Matching:** each call is matched to the recording by kind and name in its place in the tree, then, among those, by a hash of its input.
  - If your change altered a call before the replay point, the replay reports a divergence at that call, instead of quietly serving a recorded answer to a different question.
- **Tools after the replay point:**
  - a tool called with a recorded input returns its recorded result, without running;
  - a tool called with a new input is blocked, so a replay doesn't send a new email by accident;
  - a tool named in `liveTools` runs live in both cases.

In the repository's example, the weather agent's tool times out once and is retried. Replaying from that tool call:
- serves the first model call from the recording;
- runs the fixed tool and the final model call live.

The diff page puts the two runs side by side:
- the served step;
- the tool call that changed from error to ok, marked as the first divergence;
- the retry that exists only in the recording.

![The diff page](../screenshots/diff.png)

In the viewer, **Make this a test** on a trace gives the command that pulls it into your repository and a test file that replays it, for TypeScript and Python.

## Traces as tests

A recording you can replay is also a regression test.

`cassetteTest` from `@reincarn8/sdk/testing` saves a run to a cassette file:
- You commit the file.
- Every test run replays it offline: no API key, no model, no network.
- The test fails, and says what differs, when the agent:
  - makes a different call;
  - sends a different input;
  - ends differently;
  - returns something else (shown as a line diff).

The failure leads with the first difference. This one is from Python's `cassette_test`:

<!-- check-number -->
```text
the replay did not follow the cassette (input_mismatch at the 2nd tool "lookup" call, step 2 of 2):
- input_mismatch: The 2nd tool "lookup" call (step 2 of 2, recorded span 7d362fdd90867db9) has another input than the recording: at [0], recorded "Bergen" vs now "Paris"
If the change is intended, record the cassette again with REINCARN8_RECORD=all.
```

In Python, `cassette_test` does the same, and the pytest fixture `reincarn8_cassette` names each test's cassette after its file and test, `tests/cassettes/<file stem>/<test name>.json`. `python -m reincarn8 pull <traceId> -o <that path>` saves a trace there.

<!-- pre-release-note: npm -->
Under the hood:
- **Recording** is one environment variable: `REINCARN8_RECORD=missing` records a test's first cassette; `all` records it again.
  Under pytest, `pytest --reincarn8-record=missing` does the same for one run. A run that records says so, with
  `reincarn8: recording cassettes (missing, from --reincarn8-record)` in pytest's header, or the same line on stderr
  in TypeScript, so a variable left set in a shell can't record silently.
- **Pulling a trace from the server**, in a clone of the repository with the key in `REINCARN8_API_KEY`:

  ```bash
  npm install
  npm run build
  npx reincarn8 pull <traceId>
  ```

- **In GitHub Actions**, a composite action runs the cassette tests and writes a summary table to the job summary.

## How it decides what to serve

<!-- check-number -->
Three ideas carry the design:

1. **Sequence.** Every span carries the order it started in. Within each kind and name, replay matches a call by its input hash first, then in that order, so parallel tool calls are still served correctly.
2. **Regions.** Every divergence says where it happened:
   - before the replay point, where it is an error by default;
   - at the point;
   - after it, where it is expected, because that is what you changed.
3. **Only data crosses the boundary.**
   - A served call returns its recorded value and nothing else.
   - Side effects must flow through return values, and code that runs again must be deterministic.
   - The docs list these limits rather than hiding them.

## What it is not

Reincarn8 is not:
- **A durable-execution engine.** Temporal does that well.
- **A framework.** LangGraph's checkpoints serve agents built on LangGraph.
- **An eval platform.**

It records and replays the OpenAI, Anthropic and Gemini calls and the tools of TypeScript and Python agents, directly or through the frameworks in [docs/INTEGRATIONS.md](../INTEGRATIONS.md); models reached through LiteLLM, and Gemini inside Google ADK or LangChain, aren't recorded yet.

<!-- pre-release-note: npm pypi -->
The current limits:
- There are SDKs for TypeScript and Python only, and they are not on npm or PyPI yet.
- Traces that arrive over OpenTelemetry show in the viewer but cannot be replayed, because they carry no start order.

## Run the full stack

The README's Docker quickstart:
1. starts the server with Docker Compose;
2. runs the example agent;
3. replays it from the failed step.

The code is MIT licensed.
