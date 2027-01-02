# Good and bad runs

A run can end without an error and still be wrong: the refund is half of what
was asked for, the answer is about another city. Its status is **OK**, so
nothing points at it. A **score** does. It says whether a run was good or bad,
what was looked at, and why. It comes from you, from a check in your code, or
from whoever used the agent.

- [Mark a run in the viewer](#mark-a-run-in-the-viewer)
- [Score a run from your code](#score-a-run-from-your-code)
- [What can give a score](#what-can-give-a-score)
- [Find the bad runs](#find-the-bad-runs)
- [What the scores come to](#what-the-scores-come-to)
- [Limits](#limits)

## Mark a run in the viewer

A run's page has **Good** and **Bad** beside its status. Press one, and add a
note if you like: why it was wrong is what you will want to know next week.
**Take it back** removes the mark and its note. Everyone in the workspace sees
them, and who gave them.

Marking needs an account. Someone who opened the viewer with an API key sees
the marks, without the buttons. A shared link to a run shows no scores.

## Score a run from your code

Keep the run's trace ID, and score it once it has ended. In TypeScript:

```ts
let runId = "";
const answer = await r8.trace("refund agent", { input: ticket }, (span) => {
  runId = span.traceId;
  return refundAgent(ticket);
});

await r8.score(runId, {
  name: "right-amount",
  good: answer.amount === ticket.amount,
  note: `Refunded ${answer.amount} of ${ticket.amount}`,
});
```

In Python:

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

| | Meaning |
| --- | --- |
| `name` | What was looked at, in at most 80 characters. Use the same names for every run |
| `good` | Whether the run passed |
| `value` | A number behind it, such as `0.82`, on whatever scale you use. Optional. The viewer shows it and does not judge it: `good` is your decision |
| `note` | Why, in at most 2,000 characters. Optional. The client's `mask` is applied to it |

- **It sends the run's spans first,** as `flush` does, then the score, since the
  server scores only a run it has. Call it after the trace has ended, not inside it.
- **It never throws or raises.** It answers `true` once the server has the score,
  and `false` when it has not. Why not goes to the client's `logger`, as
  `score_failed`.
- **It is as patient as the rest of the SDK:** three attempts, or a minute while
  the server starts.
- **It waits for the answer.** In Python's async code, use
  `await asyncio.to_thread(r8.score, ...)`.
- **The same name again changes the score.** So a check can run twice, or be
  corrected later.
- **With `enabled: false` it does nothing,** and answers `false`.

Anything else can send one over HTTP, for runs that came over OpenTelemetry too:
see [Scores of a trace](INGESTION_API.md#scores-of-a-trace).

## What can give a score

**A check in code.** The cheapest one, and the one to start with: the amount is
the one asked for, the JSON has every field, the answer names a source.

**Whoever used the agent.** Send the trace ID along with the answer, and score
the run when they press 👍 or 👎. That can be hours later and in another
process: any client with a key of the same project can score a run.

```python
r8.score(feedback["run"], "user", good=feedback["thumb"] == "up", note=feedback["comment"])
```

**A model as the judge,** where no code can tell. Reincarn8 does not run one: you
ask the model, and send what it said. Give its number as the `value`, and decide
yourself from where on a run is good:

```python
r8.score(run, "polite", good=verdict["score"] >= 0.7, value=verdict["score"], note=verdict["why"])
```

Asked through a wrapped client, the judge's call is recorded as a run of its
own. Use a client that is not wrapped to leave it out.

**A replay.** It is recorded as a run too, so the check that found the bug can
say whether the fix helped: score `result.traceId` (`result.trace_id`).

## Find the bad runs

- **Traces** marks each scored run **Good** or **Bad**, and lists only those you
  choose: good, bad, or without a score.
- **Trends** says how many of the scored runs were good in the time you look at,
  in all and for each agent, with a link to the bad ones.
- **An alert** writes in Slack or Discord when a run is scored bad, or several
  are: see [Alerts](SELF_HOSTING.md#alerts).
- **Your coding agent** finds them through the
  [MCP server](../packages/mcp/README.md): `list_traces` takes `score: "bad"`, and
  `get_trace` shows each score and why.
- **The API** takes the same filter: `GET /v1/traces?score=bad`.

Then open one, and go on as with a failed run:
[replay it from the step that went wrong](REPLAY.md), and when the replay is
right, [make it a test](TESTING.md#turn-a-failed-run-into-a-test).

## What the scores come to

A run is **Bad** if any of its scores is, unless a person marked it in the
viewer: that mark decides, whatever the code said. Someone who looked at the run
knows better than a check that misread it.

The mark is a score too, named `review`. Do not use that name in your code: it
would replace what the person said.

## Limits

- **A run has at most 20 scores** besides its `review`.
- **Scores are not a dataset of tests.** They say how recorded runs went. To run
  an agent again and fail a build, use [traces as tests](TESTING.md).
- **They go with the run:** deleted with it, and in the file of
  [a workspace's runs](SELF_HOSTING.md#moving-runs-to-another-server), from which `import`
  gives them to the runs on another server.
- **The server must know them.** Releases up to 0.6.0, and Python SDKs up to
  0.3.0, came before scores.
