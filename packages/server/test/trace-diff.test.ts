import assert from "node:assert/strict";
import test from "node:test";

import { diffTraces } from "../src/modules/tracing/diff";
import type { DiffRow, DiffSource, DiffSpan, TraceSummary } from "../src/modules/tracing/types";

const BASE = "b".repeat(32);
const HEAD = "c".repeat(32);

/** A span starting `second` seconds after 2026-01-01T00:00:00Z and lasting `ms`. */
function span(
  spanId: string,
  parentSpanId: string | null,
  name: string,
  second: number,
  overrides: Partial<DiffSpan> = {},
): DiffSpan {
  const start = Date.UTC(2026, 0, 1) + second * 1000;
  const built: DiffSpan = {
    spanId,
    parentSpanId,
    name,
    kind: "tool",
    status: "ok",
    startTime: new Date(start).toISOString(),
    endTime: new Date(start + 500).toISOString(),
    durationMs: 500,
    sequence: second,
    errorType: null,
    errorMessage: null,
    model: null,
    provider: null,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    costSource: null,
    inputHash: "in",
    outputHash: "out",
    toolCalls: null,
    replaySourceSpanId: null,
    replayMode: null,
    ...overrides,
  };
  // A cost is a reported one unless the test says otherwise.
  return { ...built, costSource: overrides.costSource ?? (built.costUsd === null ? null : "reported") };
}

function trace(traceId: string, spans: DiffSpan[], overrides: Partial<TraceSummary> = {}): DiffSource {
  const root = spans.find((candidate) => candidate.parentSpanId === null);
  const costUsd = overrides.costUsd ?? null;
  return {
    trace: {
      traceId,
      name: root?.name ?? null,
      rootSpanId: root?.spanId ?? null,
      status: root?.status ?? "ok",
      startTime: spans[0]?.startTime ?? "",
      endTime: spans[0]?.endTime ?? "",
      durationMs: 1000,
      spanCount: spans.length,
      errorCount: spans.filter((candidate) => candidate.status === "error").length,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      llmSpanCount: spans.filter((candidate) => candidate.kind === "llm").length,
      unpricedLlmSpanCount: 0,
      unpricedCostNote: null,
      updatedAt: "2026-06-01T00:00:00.000Z",
      replayOf: null,
      score: null,
      ...overrides,
      // A cost is a reported one unless the test says otherwise.
      costSource: overrides.costSource ?? (costUsd === null ? null : "reported"),
    },
    spans,
  };
}

/** Each row as "depth state name" for compact assertions, base name for base-only rows. */
function outline(rows: DiffRow[]): string[] {
  return rows.map((row) => `${"  ".repeat(row.depth)}${row.state} ${(row.head ?? row.base)?.name}`);
}

function row(rows: DiffRow[], key: string): DiffRow {
  const found = rows.find((candidate) => candidate.key === key);
  assert.ok(found, `no row ${key}`);
  return found;
}

// The example agent: chat → get_weather fails → retry → chat. The replay
// served the first chat and a search (with its fetch) from the recording,
// ran get_weather live, which now works, so the retry never happened, and
// added a notify call.
function weatherBase(): DiffSource {
  return trace(BASE, [
    span("b000000000000001", null, "agent", 0, { kind: "agent", outputHash: "answer-1" }),
    span("b000000000000002", "b000000000000001", "chat", 1, {
      kind: "llm",
      model: "gpt-x",
      inputTokens: 100,
      outputTokens: 20,
      costUsd: 0.0012,
    }),
    span("b000000000000003", "b000000000000001", "search", 2, { inputTokens: 5, costUsd: 0.0001 }),
    span("b000000000000004", "b000000000000003", "fetch", 3, {
      kind: "retrieval",
      inputTokens: 7,
      costUsd: 0.0002,
    }),
    span("b000000000000005", "b000000000000001", "get_weather", 4, {
      status: "error",
      errorType: "TimeoutError",
      errorMessage: "timed out",
      outputHash: null,
    }),
    span("b000000000000006", "b000000000000001", "get_weather", 5),
    span("b000000000000007", "b000000000000001", "chat", 6, {
      kind: "llm",
      model: "gpt-x",
      inputTokens: 200,
      outputTokens: 30,
      costUsd: 0.002,
    }),
  ]);
}

function weatherReplay(): DiffSource {
  const from = (source: string, mode: string) => ({ replaySourceSpanId: source, replayMode: mode });
  return trace(
    HEAD,
    [
      span("c000000000000001", null, "agent", 10, {
        kind: "agent",
        outputHash: "answer-2",
        ...from("b000000000000001", "live"),
      }),
      // A served span records the model, but no usage or cost: it spent nothing.
      span("c000000000000002", "c000000000000001", "chat", 11, {
        kind: "llm",
        model: "gpt-x",
        ...from("b000000000000002", "cached"),
      }),
      span("c000000000000003", "c000000000000001", "search", 12, from("b000000000000003", "cached")),
      span("c000000000000005", "c000000000000001", "get_weather", 13, from("b000000000000005", "live")),
      span("c000000000000007", "c000000000000001", "chat", 14, {
        kind: "llm",
        model: "gpt-x",
        inputTokens: 210,
        outputTokens: 30,
        costUsd: 0.0021,
        ...from("b000000000000007", "live"),
      }),
      span("c000000000000008", "c000000000000001", "notify", 15),
    ],
    { replayOf: { traceId: BASE, spanId: "b000000000000005" } },
  );
}

test("a replay aligns by source span: same, changed, added, removed, cached and skipped", () => {
  const diff = diffTraces(weatherBase(), weatherReplay());

  assert.equal(diff.relation, "replay");
  assert.deepEqual(outline(diff.rows), [
    "changed agent",
    "  cached chat",
    "  cached search",
    "    skipped fetch",
    "  changed get_weather",
    "  removed get_weather",
    "  same chat",
    "  added notify",
  ]);
  // The retry was not reached by the replay, but the run went on past it (the
  // last chat): it is removed, not not_run.
  assert.deepEqual(diff.summary.counts, { same: 1, changed: 2, added: 1, removed: 1, cached: 2, skipped: 1, not_run: 0 });

  const weather = row(diff.rows, "b000000000000005:c000000000000005");
  assert.deepEqual(weather.changes, ["status", "error"]);
  assert.equal(weather.base?.error?.type, "TimeoutError");
  assert.equal(weather.head?.error, null);
  // Output was not recorded on the failed side, so it is not compared.
  assert.equal(weather.base?.hasOutput, false);

  assert.deepEqual(row(diff.rows, "b000000000000001:c000000000000001").changes, ["output"]);
  assert.equal(row(diff.rows, "b000000000000006:-").head, null);
  assert.equal(row(diff.rows, "-:c000000000000008").base, null);
});

test("deltas are not changes: the second chat used more tokens and is still the same", () => {
  const diff = diffTraces(weatherBase(), weatherReplay());
  const chat = row(diff.rows, "b000000000000007:c000000000000007");

  assert.equal(chat.state, "same");
  assert.deepEqual(chat.changes, []);
  assert.deepEqual(chat.deltas, {
    durationMs: 0,
    inputTokens: 10,
    outputTokens: 0,
    costUsd: 0.0001,
    costSource: "reported",
  });
  // A row with one side has no deltas.
  assert.deepEqual(row(diff.rows, "-:c000000000000008").deltas, {
    durationMs: null,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    costSource: null,
  });
});

test("saved counts cached spans and the skipped spans under them, for a replay only", () => {
  const diff = diffTraces(weatherBase(), weatherReplay());
  // The cached chat spent nothing in head, so it has no token delta.
  assert.deepEqual(row(diff.rows, "b000000000000002:c000000000000002").deltas, {
    durationMs: 0,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    costSource: null,
  });

  // chat (100/20/$0.0012, 500 ms) + fetch (7, $0.0002; skipped, so its time
  // is inside search's) + search's 500 ms. search's own usage (5, $0.0001)
  // is over fetch's, so it counts as a total of it, as in the trace totals.
  assert.deepEqual(diff.summary.saved, {
    durationMs: 1000,
    inputTokens: 107,
    outputTokens: 20,
    costUsd: 0.0014,
    costSource: "reported",
  });

  const replay = weatherReplay();
  const unrelated = diffTraces(weatherBase(), { ...replay, trace: { ...replay.trace, replayOf: null } });
  assert.equal(unrelated.relation, "unrelated");
  assert.equal(unrelated.summary.saved, null);
});

test("saved usage that no served span recorded is null, not zero", () => {
  // A model with no price: the recording has tokens but no cost.
  const base = weatherBase();
  const unpriced = {
    ...base,
    spans: base.spans.map((each) => ({ ...each, costUsd: null, costSource: null })),
  };
  const diff = diffTraces(unpriced, weatherReplay());

  assert.deepEqual(diff.summary.saved, {
    durationMs: 1000,
    inputTokens: 107,
    outputTokens: 20,
    costUsd: null,
    costSource: null,
  });
});

test("a saved cost or delta that counts an estimate is marked estimated", () => {
  const base = weatherBase();
  // Only the served chat's cost was estimated; search and fetch reported theirs.
  const estimatedChat = {
    ...base,
    spans: base.spans.map((each) =>
      each.spanId === "b000000000000002" ? { ...each, costSource: "estimated" as const } : each,
    ),
  };
  const diff = diffTraces(estimatedChat, weatherReplay());
  assert.equal(diff.summary.saved?.costUsd, 0.0014);
  assert.equal(diff.summary.saved?.costSource, "estimated");

  // One estimated side makes the row's delta an estimate too.
  const replay = weatherReplay();
  const estimatedHead = {
    ...replay,
    spans: replay.spans.map((each) =>
      each.spanId === "c000000000000007" ? { ...each, costSource: "estimated" as const } : each,
    ),
  };
  const chat = row(diffTraces(weatherBase(), estimatedHead).rows, "b000000000000007:c000000000000007");
  assert.equal(chat.deltas.costUsd, 0.0001);
  assert.equal(chat.deltas.costSource, "estimated");
  assert.equal(chat.head?.costSource, "estimated");
  assert.equal(chat.base?.costSource, "reported");
});

test("firstDivergence is the first differing row with nothing differing below it", () => {
  const diff = diffTraces(weatherBase(), weatherReplay());

  // The root differs too, but only because of get_weather below it.
  assert.equal(row(diff.rows, "b000000000000001:c000000000000001").state, "changed");
  assert.equal(diff.summary.firstDivergence, "b000000000000005:c000000000000005");
});

test("firstDivergence descends into a differing subtree to its leaf", () => {
  const base = trace(BASE, [
    span("b000000000000001", null, "agent", 0, { kind: "agent", outputHash: "x" }),
    span("b000000000000002", "b000000000000001", "plan", 1, { kind: "function", outputHash: "x" }),
    span("b000000000000003", "b000000000000002", "step", 2, { outputHash: "x" }),
    span("b000000000000004", "b000000000000003", "leaf", 3, { outputHash: "x" }),
    span("b000000000000005", "b000000000000001", "later", 4),
  ]);
  const head = trace(HEAD, [
    span("c000000000000001", null, "agent", 0, { kind: "agent", outputHash: "y" }),
    span("c000000000000002", "c000000000000001", "plan", 1, { kind: "function", outputHash: "y" }),
    span("c000000000000003", "c000000000000002", "step", 2, { outputHash: "y" }),
    span("c000000000000004", "c000000000000003", "leaf", 3, { outputHash: "y" }),
    span("c000000000000006", "c000000000000001", "other", 4),
  ]);

  const diff = diffTraces(base, head);

  assert.equal(diff.relation, "unrelated");
  assert.equal(diff.summary.firstDivergence, "b000000000000004:c000000000000004");
  assert.equal(diffTraces(base, base).summary.firstDivergence, null);
});

test("unrelated traces align by path: kind, name and occurrence among siblings", () => {
  const base = trace(BASE, [
    span("b000000000000001", null, "agent", 0, { kind: "agent" }),
    span("b000000000000002", "b000000000000001", "search", 1),
    span("b000000000000003", "b000000000000001", "search", 2, { inputHash: "q2" }),
    span("b000000000000004", "b000000000000001", "search", 3, { kind: "retrieval" }),
    span("b000000000000005", "b000000000000001", "lookup", 4),
  ]);
  const head = trace(HEAD, [
    span("c000000000000001", null, "agent", 0, { kind: "agent" }),
    span("c000000000000002", "c000000000000001", "search", 1),
    span("c000000000000003", "c000000000000001", "search", 2, { inputHash: "other" }),
    span("c000000000000004", "c000000000000001", "search", 3, { kind: "retrieval" }),
    span("c000000000000009", "c000000000000001", "search", 4),
    span("c00000000000000a", "c000000000000001", "summarize", 5),
  ]);

  const diff = diffTraces(base, head);

  assert.deepEqual(
    diff.rows.map((candidate) => [candidate.key, candidate.state]),
    [
      ["b000000000000001:c000000000000001", "same"],
      ["b000000000000002:c000000000000002", "same"],
      ["b000000000000003:c000000000000003", "changed"],
      // A retrieval named "search" is a different path from the tools.
      ["b000000000000004:c000000000000004", "same"],
      // The third tool search has no counterpart.
      ["-:c000000000000009", "added"],
      ["-:c00000000000000a", "added"],
      // Base-only rows after the last paired sibling come last.
      ["b000000000000005:-", "removed"],
    ],
  );
  assert.deepEqual(row(diff.rows, "b000000000000003:c000000000000003").changes, ["input"]);
  // Spans of an unrelated trace are never "cached" or "skipped" by alignment.
  assert.equal(diff.summary.counts.cached + diff.summary.counts.skipped, 0);
});

test("unrelated alignment pairs children under paired parents only", () => {
  const base = trace(BASE, [
    span("b000000000000001", null, "agent", 0, { kind: "agent" }),
    span("b000000000000002", "b000000000000001", "a", 1),
    span("b000000000000003", "b000000000000002", "x", 2),
  ]);
  const head = trace(HEAD, [
    span("c000000000000001", null, "agent", 0, { kind: "agent" }),
    span("c000000000000002", "c000000000000001", "b", 1),
    span("c000000000000003", "c000000000000002", "x", 2),
  ]);

  assert.deepEqual(outline(diffTraces(base, head).rows), [
    "same agent",
    "  added b",
    "    added x",
    "  removed a",
    "    removed x",
  ]);
});

test("not recorded is not compared: null hashes, null models, and JSON null vs a value", () => {
  const base = trace(BASE, [
    span("b000000000000001", null, "agent", 0, { kind: "agent" }),
    // Input not recorded here, recorded in head.
    span("b000000000000002", "b000000000000001", "a", 1, { inputHash: null, model: null }),
    // JSON null recorded (its md5 is a hash like any other) vs a value.
    span("b000000000000003", "b000000000000001", "b", 2, { outputHash: "md5-of-null" }),
    // Neither side recorded output.
    span("b000000000000004", "b000000000000001", "c", 3, { outputHash: null }),
  ]);
  const head = trace(HEAD, [
    span("c000000000000001", null, "agent", 0, { kind: "agent" }),
    span("c000000000000002", "c000000000000001", "a", 1, { inputHash: "recorded", model: "gpt-x" }),
    span("c000000000000003", "c000000000000001", "b", 2, { outputHash: "md5-of-value" }),
    span("c000000000000004", "c000000000000001", "c", 3, { outputHash: null }),
  ]);

  const diff = diffTraces(base, head);

  assert.equal(row(diff.rows, "b000000000000002:c000000000000002").state, "same");
  assert.equal(row(diff.rows, "b000000000000002:c000000000000002").base?.hasInput, false);
  assert.deepEqual(row(diff.rows, "b000000000000003:c000000000000003").changes, ["output"]);
  assert.equal(row(diff.rows, "b000000000000004:c000000000000004").state, "same");
});

test("a replay head span whose source is unknown or already taken is added", () => {
  const base = trace(BASE, [
    span("b000000000000001", null, "agent", 0, { kind: "agent" }),
    span("b000000000000002", "b000000000000001", "a", 1),
  ]);
  const head = trace(
    HEAD,
    [
      span("c000000000000001", null, "agent", 0, { kind: "agent", replaySourceSpanId: "b000000000000001" }),
      span("c000000000000002", "c000000000000001", "a", 1, { replaySourceSpanId: "b000000000000002" }),
      span("c000000000000003", "c000000000000001", "a", 2, { replaySourceSpanId: "b000000000000002" }),
      span("c000000000000004", "c000000000000001", "a", 3, { replaySourceSpanId: "ffffffffffffffff" }),
      span("c000000000000005", "c000000000000001", "a", 4, { replaySourceSpanId: "not an id" }),
    ],
    { replayOf: { traceId: BASE, spanId: "b000000000000002" } },
  );

  assert.deepEqual(
    diffTraces(base, head).rows.map((candidate) => [candidate.key, candidate.state]),
    [
      ["b000000000000001:c000000000000001", "same"],
      ["b000000000000002:c000000000000002", "same"],
      ["-:c000000000000003", "added"],
      ["-:c000000000000004", "added"],
      ["-:c000000000000005", "added"],
    ],
  );
});

test("a head-only row sits under its head parent; base-only rows keep their base order", () => {
  const base = trace(BASE, [
    span("b000000000000001", null, "agent", 0, { kind: "agent" }),
    span("b000000000000002", "b000000000000001", "one", 1),
    span("b000000000000003", "b000000000000001", "two", 2),
    span("b000000000000004", "b000000000000001", "three", 3),
    span("b000000000000005", "b000000000000001", "four", 4),
  ]);
  const head = trace(
    HEAD,
    [
      span("c000000000000001", null, "agent", 0, { kind: "agent", replaySourceSpanId: "b000000000000001" }),
      span("c000000000000004", "c000000000000001", "three", 1, { replaySourceSpanId: "b000000000000004" }),
      span("c000000000000009", "c000000000000004", "new", 2),
    ],
    { replayOf: { traceId: BASE, spanId: "b000000000000004" } },
  );

  assert.deepEqual(outline(diffTraces(base, head).rows), [
    "same agent",
    "  removed one",
    "  removed two",
    "  same three",
    "    added new",
    // After the last row the replay reached, but the run did not fail: another path, not a stop.
    "  removed four",
  ]);
});

test("totals per side and their delta come from the trace summaries", () => {
  const base = trace(BASE, [span("b000000000000001", null, "agent", 0)], {
    durationMs: 3000,
    inputTokens: 300,
    outputTokens: 50,
    costUsd: 0.0032,
  });
  const head = trace(HEAD, [span("c000000000000001", null, "agent", 0)], {
    durationMs: 1200,
    inputTokens: 210,
    outputTokens: null,
    costUsd: 0.0021,
    costSource: "estimated",
  });

  assert.deepEqual(diffTraces(base, head).summary.totals, {
    base: { durationMs: 3000, inputTokens: 300, outputTokens: 50, costUsd: 0.0032, costSource: "reported" },
    head: { durationMs: 1200, inputTokens: 210, outputTokens: null, costUsd: 0.0021, costSource: "estimated" },
    delta: { durationMs: -1800, inputTokens: -90, outputTokens: null, costUsd: -0.0011, costSource: "estimated" },
  });
});

test("orphans and parent cycles still produce every span exactly once", () => {
  const base = trace(BASE, [
    span("b000000000000001", null, "agent", 0),
    span("b000000000000002", "ffffffffffffffff", "orphan", 1),
    span("b000000000000003", "b000000000000004", "loop-a", 2),
    span("b000000000000004", "b000000000000003", "loop-b", 3),
  ]);

  const diff = diffTraces(base, trace(HEAD, []));

  assert.equal(diff.rows.length, 4);
  assert.deepEqual(new Set(diff.rows.map((candidate) => candidate.base?.spanId)).size, 4);
  assert.ok(diff.rows.every((candidate) => candidate.state === "removed"));
});

test("a 10,000-deep chain diffs without overflowing the stack", () => {
  const id = (prefix: string, index: number) => `${prefix}${index.toString(16).padStart(15, "0")}`;
  const chain = (traceId: string, prefix: string) =>
    trace(
      traceId,
      Array.from({ length: 10_000 }, (_, index) =>
        span(id(prefix, index), index === 0 ? null : id(prefix, index - 1), "step", index),
      ),
    );

  const diff = diffTraces(chain(BASE, "b"), chain(HEAD, "c"));

  assert.equal(diff.rows.length, 10_000);
  assert.equal(diff.rows.at(-1)?.depth, 9_999);
  assert.equal(diff.summary.counts.same, 10_000);
});

test("divergence classes: a reworded replay has no path divergence; the first non-wording one is where the path parts", () => {
  const llm = (spanId: string, second: number, text: string, calls: Array<[string, string]>, overrides: Partial<DiffSpan> = {}) =>
    span(spanId, spanId.slice(0, 1) + "000000000000001", "chat", second, {
      kind: "llm",
      outputHash: text + JSON.stringify(calls),
      toolCalls: calls.map(([name, args]) => ({ name, arguments: args })),
      ...overrides,
    });
  const base = trace(BASE, [
    span("b000000000000001", null, "agent", 0, { kind: "agent", outputHash: "Take an umbrella." }),
    llm("b000000000000002", 1, "Let me check.", [["get_weather", '{"city":"Oslo"}']]),
    span("b000000000000003", "b000000000000001", "get_weather", 2, { inputHash: "oslo", outputHash: "rain 3mm" }),
    llm("b000000000000004", 3, "Take an umbrella.", []),
  ]);
  const replayOf = { traceId: BASE, spanId: "b000000000000002" };
  const reworded = trace(
    HEAD,
    [
      span("c000000000000001", null, "agent", 0, { kind: "agent", outputHash: "Bring an umbrella.", replaySourceSpanId: "b000000000000001" }),
      llm("c000000000000002", 1, "Checking.", [["get_weather", '{"city":"Oslo"}']], { replaySourceSpanId: "b000000000000002" }),
      span("c000000000000003", "c000000000000001", "get_weather", 2, { inputHash: "oslo", outputHash: "rain: 3 mm", replaySourceSpanId: "b000000000000003" }),
      llm("c000000000000004", 3, "Bring an umbrella.", [], { replaySourceSpanId: "b000000000000004" }),
    ],
    { replayOf },
  );
  const quiet = diffTraces(base, reworded);
  assert.deepEqual(quiet.rows.map((row) => row.divergence), ["wording", "wording", "wording", "wording"]);
  assert.deepEqual(quiet.summary.divergences, { status: 0, path: 0, arguments: 0, wording: 4 });
  assert.equal(quiet.summary.firstDivergence, "b000000000000002:c000000000000002");
  assert.equal(quiet.summary.firstNonWordingDivergence, null);

  const parted = trace(
    HEAD,
    [
      span("c000000000000001", null, "agent", 0, { kind: "agent", outputHash: "No idea.", replaySourceSpanId: "b000000000000001" }),
      llm("c000000000000002", 1, "Checking.", [["search", '{"q":"Oslo rain"}']], { replaySourceSpanId: "b000000000000002" }),
      span("c000000000000003", "c000000000000001", "search", 2, { inputHash: "q", outputHash: "results" }),
      llm("c000000000000004", 3, "No idea.", [], { replaySourceSpanId: "b000000000000004" }),
    ],
    { replayOf },
  );
  const diff = diffTraces(base, parted);
  assert.deepEqual(
    diff.rows.map((row) => [row.key, row.state, row.divergence]),
    [
      ["b000000000000001:c000000000000001", "changed", "wording"],
      ["b000000000000002:c000000000000002", "changed", "path"],
      ["-:c000000000000003", "added", "path"],
      ["b000000000000003:-", "removed", "path"],
      ["b000000000000004:c000000000000004", "changed", "wording"],
    ],
  );
  assert.deepEqual(diff.summary.divergences, { status: 0, path: 3, arguments: 0, wording: 2 });
  assert.equal(diff.summary.firstNonWordingDivergence, "b000000000000002:c000000000000002");
  assert.equal(diff.summary.firstDivergence, "b000000000000002:c000000000000002");
});

// The stopped replay: chat and lookup served, the second lookup's input
// differs, so the replay blocked it with ReplayDivergenceError, which failed
// the agent too; the recording's later calls were never made.
function stoppedReplay(lookupInput: string, errorType = "ReplayDivergenceError"): { base: DiffSource; head: DiffSource } {
  const stop = { status: "error" as const, errorType, errorMessage: "lookup's input differs", outputHash: null };
  const base = trace(BASE, [
    span("b000000000000001", null, "agent", 0, { kind: "agent" }),
    span("b000000000000002", "b000000000000001", "choose", 1, { kind: "llm" }),
    span("b000000000000003", "b000000000000001", "lookup", 2),
    span("b000000000000004", "b000000000000001", "lookup", 3, { inputHash: "recorded" }),
    span("b000000000000005", "b000000000000001", "choose", 4, { kind: "llm" }),
    span("b000000000000006", "b000000000000005", "inner", 5),
    span("b000000000000007", "b000000000000001", "lookup", 6),
  ]);
  const from = (source: string, mode: string) => ({ replaySourceSpanId: source, replayMode: mode });
  const head = trace(
    HEAD,
    [
      span("c000000000000001", null, "agent", 10, { kind: "agent", ...stop, ...from("b000000000000001", "live") }),
      span("c000000000000002", "c000000000000001", "choose", 11, { kind: "llm", ...from("b000000000000002", "cached") }),
      span("c000000000000003", "c000000000000001", "lookup", 12, from("b000000000000003", "cached")),
      span("c000000000000004", "c000000000000001", "lookup", 13, {
        inputHash: lookupInput,
        ...stop,
        ...from("b000000000000004", "blocked"),
      }),
    ],
    { replayOf: { traceId: BASE, spanId: null } },
  );
  return { base, head };
}

test("a replay that stopped: the blocked call is an arguments divergence, the agent only carried its error, the rest was not run", () => {
  const { base, head } = stoppedReplay("replayed");
  const diff = diffTraces(base, head);

  assert.deepEqual(outline(diff.rows), [
    "changed agent",
    "  cached choose",
    "  cached lookup",
    "  changed lookup",
    "  not_run choose",
    "    not_run inner",
    "  not_run lookup",
  ]);
  const blocked = row(diff.rows, "b000000000000004:c000000000000004");
  assert.equal(blocked.divergence, "arguments");
  assert.deepEqual(blocked.changes, ["status", "error", "input"]);
  // Still drawn as a changed, failed span; not a status divergence.
  const agent = row(diff.rows, "b000000000000001:c000000000000001");
  assert.equal(agent.state, "changed");
  assert.equal(agent.divergence, null);
  assert.equal(row(diff.rows, "b000000000000006:-").divergence, null);

  assert.deepEqual(diff.summary.counts, { same: 0, changed: 2, added: 0, removed: 0, cached: 2, skipped: 0, not_run: 3 });
  assert.deepEqual(diff.summary.divergences, { status: 0, path: 0, arguments: 1, wording: 0 });
  assert.equal(diff.summary.firstNonWordingDivergence, "b000000000000004:c000000000000004");
});

test("a call blocked with the recorded input (ReplayBlockedError) was not run: the run stopped there", () => {
  const { base, head } = stoppedReplay("recorded", "ReplayBlockedError");
  const diff = diffTraces(base, head);

  const blocked = row(diff.rows, "b000000000000004:c000000000000004");
  assert.equal(blocked.state, "not_run");
  assert.equal(blocked.divergence, null);
  assert.equal(row(diff.rows, "b000000000000001:c000000000000001").divergence, null);
  assert.deepEqual(diff.summary.counts, { same: 0, changed: 1, added: 0, removed: 0, cached: 2, skipped: 0, not_run: 4 });
  assert.deepEqual(diff.summary.divergences, { status: 0, path: 0, arguments: 0, wording: 0 });
});

test("an agent whose error differs from the blocked call's is still a status divergence", () => {
  const { base, head } = stoppedReplay("replayed");
  const agent = head.spans[0] as DiffSpan;
  head.spans[0] = { ...agent, errorType: "RuntimeError", errorMessage: "wrapped" };
  const diff = diffTraces(base, head);
  assert.equal(row(diff.rows, "b000000000000001:c000000000000001").divergence, "status");
});

test("only a replay: the same traces unrelated keep removed rows and status divergences", () => {
  const { base, head } = stoppedReplay("replayed");
  const diff = diffTraces(base, { ...head, trace: { ...head.trace, replayOf: null } });
  assert.equal(diff.relation, "unrelated");
  assert.equal(diff.summary.counts.not_run, 0);
  assert.equal(diff.summary.divergences.arguments, 0);
});

test("a replay that succeeded with fewer calls took another path: its trailing unmatched rows stay removed", () => {
  // As the agents example: the fixed call succeeds, so the retry and the answer after it are never made.
  const base = trace(BASE, [
    span("b000000000000001", null, "agent", 0, { kind: "agent" }),
    span("b000000000000002", "b000000000000001", "chat", 1, { kind: "llm" }),
    span("b000000000000003", "b000000000000001", "get_weather", 2, { status: "error", errorType: "TimeoutError", errorMessage: "timed out" }),
    span("b000000000000004", "b000000000000001", "get_weather", 3),
    span("b000000000000005", "b000000000000001", "chat", 4, { kind: "llm" }),
  ]);
  const from = (source: string, mode: string) => ({ replaySourceSpanId: source, replayMode: mode });
  const head = trace(
    HEAD,
    [
      span("c000000000000001", null, "agent", 10, { kind: "agent", ...from("b000000000000001", "live") }),
      span("c000000000000002", "c000000000000001", "chat", 11, { kind: "llm", ...from("b000000000000002", "cached") }),
      span("c000000000000003", "c000000000000001", "get_weather", 12, from("b000000000000003", "live")),
    ],
    { replayOf: { traceId: BASE, spanId: "b000000000000003" } },
  );
  const diff = diffTraces(base, head);

  assert.equal(diff.head.status, "ok");
  assert.deepEqual(outline(diff.rows).slice(3), ["  removed get_weather", "  removed chat"]);
  assert.equal(diff.summary.counts.not_run, 0);
  assert.equal(diff.summary.counts.removed, 2);
  assert.equal(diff.summary.divergences.path, 2);
});

test("a replay whose agent crashed on its own: the crash is a status divergence, the calls after it were not run", () => {
  const base = trace(BASE, [
    span("b000000000000001", null, "agent", 0, { kind: "agent" }),
    ...[2, 3, 4, 5, 6].map((n) => span(`b00000000000000${n}`, "b000000000000001", `call${n}`, n)),
  ]);
  const crash = { status: "error" as const, errorType: "TypeError", errorMessage: "x is undefined" };
  const from = (source: string) => ({ replaySourceSpanId: source, replayMode: "live" });
  const head = trace(
    HEAD,
    [
      span("c000000000000001", null, "agent", 10, { kind: "agent", ...crash, ...from("b000000000000001") }),
      span("c000000000000002", "c000000000000001", "call2", 11, from("b000000000000002")),
      span("c000000000000003", "c000000000000001", "call3", 12, { ...crash, ...from("b000000000000003") }),
    ],
    { replayOf: { traceId: BASE, spanId: null } },
  );
  const diff = diffTraces(base, head);

  assert.equal(diff.head.status, "error");
  assert.equal(row(diff.rows, "b000000000000003:c000000000000003").divergence, "status");
  assert.deepEqual(outline(diff.rows).slice(3), ["  not_run call4", "  not_run call5", "  not_run call6"]);
  assert.equal(diff.summary.counts.not_run, 3);
  assert.equal(diff.summary.counts.removed, 0);
  assert.equal(diff.summary.divergences.path, 0);
});

test("a replay whose root has not arrived has not ended, even with a failed span: its trailing unmatched rows stay removed", () => {
  const base = trace(BASE, [
    span("b000000000000001", null, "agent", 0, { kind: "agent" }),
    span("b000000000000002", "b000000000000001", "first", 1),
    span("b000000000000003", "b000000000000001", "second", 2),
  ]);
  // The root has not arrived: only its first child, which failed. Such a
  // trace counts as failed (any failed span), but its run has not ended.
  const head = trace(
    HEAD,
    [
      span("c000000000000002", "c000000000000001", "first", 11, {
        status: "error",
        errorType: "TimeoutError",
        errorMessage: "timed out",
        replaySourceSpanId: "b000000000000002",
        replayMode: "live",
      }),
    ],
    { replayOf: { traceId: BASE, spanId: null }, rootSpanId: null, status: "error" },
  );
  const diff = diffTraces(base, head);

  assert.equal(diff.summary.counts.not_run, 0);
  assert.equal(row(diff.rows, "b000000000000003:-").state, "removed");
});
