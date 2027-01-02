# Reincarn8 vision

Reincarn8 is a **replay-first debugger for AI agents**. It works with any agent
framework, and TypeScript comes first.

> Reproduce any agent failure from the exact step it broke, without paying again
> for the steps before it.

## What it does

**Record.** An SDK runs inside the developer's own app. It captures every agent
step, LLM call and tool call as spans in a trace and sends them to the
Reincarn8 server.

**Replay from any step.** Re-run an agent from step N. Steps 1..N-1 return their
recorded outputs, so they cost nothing and give the same result every time.
Step N onward runs live, and the old and new runs are compared side by side.

**Traces as tests.** Recorded traces become offline regression tests in CI.

## Principles

- **Developer-first.** The fastest path from "my agent did something weird" to
  "I see exactly why" wins over everything else.
- **Framework-agnostic.** Never make users restructure their agent to use
  Reincarn8. Instrumentation wraps what they already have.
- **Production-minded.**
  - Data is isolated per project.
  - Payloads have size limits.
  - Retries never create duplicates.
- **Useful over impressive.** Ship the thing that saves a debugging session
  before the thing that demos well.

## What waited for replay

These were left out on purpose until replay worked end to end. Built since:

- dashboards and analytics: **Trends** and **Tests** in the viewer
- organizations and permissions: workspaces, with an owner and members; see
  [SELF_HOSTING.md](SELF_HOSTING.md#accounts)
- retention policies; see [SELF_HOSTING.md](SELF_HOSTING.md#retention)
- alerting; see [SELF_HOSTING.md](SELF_HOSTING.md#alerts)
- billing, for whoever runs a server and wants to sell a plan; see
  [SELF_HOSTING.md](SELF_HOSTING.md#selling-a-paid-plan)
- saying whether a run was good or bad, by hand or from code; see [SCORES.md](SCORES.md)

Not built: an evals platform, with datasets and a model as the judge.

## Roadmap

1. **Trace core** (done). Server-side schema, API keys, span ingestion and the trace
   query API.
2. **TypeScript SDK** (done). The repo is split into npm workspaces.
3. **Trace viewer UI** (done).
4. **Replay and diff** (done). Replay a recorded trace from any step, and
   compare the two runs; see [REPLAY.md](REPLAY.md). It retired the earlier DAG executor and node types (`runs/`,
   `execution/`, `nodes/` and the `/runs` API), whose tables migration 004
   drops.
5. **Traces as tests** (done). `@reincarn8/sdk/testing`, the `reincarn8`
   CLI, a GitHub Action, and Vercel AI SDK support; see [TESTING.md](TESTING.md).
6. **Self-hosting and OpenTelemetry** (done). A Docker image and compose
   file ([SELF_HOSTING.md](SELF_HOSTING.md)), and OTLP/HTTP ingestion
   ([OTLP.md](OTLP.md)).
7. **Python SDK** (done). The same spans, LLM wrappers, replay and cassette tests
   as the TypeScript SDK; see [python/README.md](../python/README.md).
8. **Accounts and sharing** (done). Signing in, workspaces, links that show one
   run, and an MCP server that lets a coding agent read the runs; see
   [SELF_HOSTING.md](SELF_HOSTING.md#accounts) and the
   [MCP server](../packages/mcp/README.md).
9. **Hosted server.** It runs, for invited people only.
10. **Later.**
    - evals over datasets
    - a hosted server that is open to everyone

Trace and span IDs use the OpenTelemetry formats (32 and 16 lowercase hex
characters), so a trace that arrives over OTLP keeps its IDs.
