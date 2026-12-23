import assert from "node:assert/strict";
import test from "node:test";

import { ReplaySetupError } from "../src/index";
import type { FindBreakCheck, FindBreakResult } from "../src/replay/find-break";
import type { Cassette, CassetteSpan } from "../src/replay/types";
import { outputMatches, toolCalled, toolNotCalled } from "../src/testing";
import type { Reincarn8 } from "../src/types";
import { toCassette } from "./helpers/cassette";
import { createTestTrace } from "./helpers/test-trace";

// ---------------------------------------------------------------------
// A booking agent: plan, look the city up, take some notes, pick the city
// to book, book it, reply. The buggy version picks a misspelt city, so
// booking fails; the fixed one picks it right. Each step is an llm or
// tool span; live llm steps report usage.
// ---------------------------------------------------------------------

interface Calls {
  llm: number;
  lookup: number;
  book: number;
}

function bookingAgent(at: Reincarn8, options: { fixed: boolean; notes?: number; retried?: boolean }) {
  const calls: Calls = { llm: 0, lookup: 0, book: 0 };
  const llm = (name: string, input: string, output: string) =>
    at.span(name, { kind: "llm", input }, (span) => {
      calls.llm += 1;
      span.setUsage({ inputTokens: 10, outputTokens: 2, costUsd: 0.001 });
      return output;
    });
  const run = () =>
    at.trace("agent", { input: "Book a trip to Paris" }, async () => {
      if (options.retried === true) {
        // The first plan call is rate limited, and retried.
        await at
          .span("plan", { kind: "llm", input: "plan the trip" }, () => {
            throw new Error("Error code: 429 - rate limited");
          })
          .catch(() => undefined);
      }
      await llm("plan", "plan the trip", "look Paris up, then book it");
      await at.span("lookup", { kind: "tool", input: "Paris" }, () => {
        calls.lookup += 1;
        return { city: "Paris", hotels: 3 };
      });
      for (let note = 1; note <= (options.notes ?? 0); note += 1) {
        await llm("note", `note ${note}`, `noted ${note}`);
      }
      const city = await llm("pick", "which city to book?", options.fixed ? "Paris" : "Pariss");
      await at.span("book", { kind: "tool", input: city }, () => {
        calls.book += 1;
        if (city !== "Paris") {
          throw new Error(`no such city: ${city}`);
        }
        return { booked: city };
      });
      return llm("reply", `booked ${city}`, `Booked ${city}.`);
    });
  return { run, calls };
}

/** Records the buggy agent: plan, lookup, notes, pick ("Pariss"), book (fails). */
async function recordFailure(notes = 0) {
  const { at, sent } = createTestTrace();
  await bookingAgent(at, { fixed: false, notes }).run().catch(() => undefined);
  const cassette = toCassette(await sent());
  assert.equal(cassette.trace.status, "error");
  const named = (name: string) => cassette.spans.filter((span) => span.name === name);
  return {
    cassette,
    plan: named("plan")[0] as CassetteSpan,
    lookup: named("lookup")[0] as CassetteSpan,
    notes: named("note"),
    pick: named("pick")[0] as CassetteSpan,
    book: named("book")[0] as CassetteSpan,
  };
}

function summary(result: FindBreakResult) {
  return {
    found: result.found?.name ?? null,
    stoppedBy: result.stoppedBy,
    attempts: result.attempts.map((attempt) => [attempt.name, attempt.status]),
  };
}

function outputContains(text: string): FindBreakCheck {
  return {
    description: `the output contains ${JSON.stringify(text)}`,
    check: ({ output }) => (typeof output === "string" && output.includes(text) ? undefined : `it is ${JSON.stringify(output)}`),
  };
}

test("a failed call the run recovered from is not where it failed", async () => {
  // A rate-limited plan call, retried: the run went on, so the failure point
  // is book, not the 429.
  const recorder = createTestTrace();
  await bookingAgent(recorder.at, { fixed: false, retried: true }).run().catch(() => undefined);
  const cassette = toCassette(await recorder.sent());
  assert.deepEqual(
    cassette.spans.filter((span) => span.status === "error").map((span) => span.name),
    ["agent", "plan", "book"],
  );

  const { at } = createTestTrace();
  const result = await at.findBreak({ cassette, run: bookingAgent(at, { fixed: true, retried: true }).run, liveTools: ["book"] });

  assert.deepEqual(
    result.candidates.map((candidate) => candidate.name),
    ["plan", "plan", "pick", "book"],
  );
  assert.deepEqual(summary(result), {
    found: "pick",
    stoppedBy: "found",
    attempts: [
      ["book", "failed"],
      ["pick", "succeeded"],
    ],
  });
});

test("linear: from the failure back, the first replay that succeeds is where it broke", async () => {
  const source = await recordFailure();
  const { at, sent } = createTestTrace();
  const agent = bookingAgent(at, { fixed: true });

  const result = await at.findBreak({ cassette: source.cassette, run: agent.run, liveTools: ["book"] });

  // The candidates are the llm and tool spans up to the failed book; the
  // lookup tool may not run live, so it is skipped, never replayed from.
  assert.deepEqual(
    result.candidates.map((candidate) => candidate.name),
    ["plan", "pick", "book"],
  );
  assert.deepEqual(
    result.skipped.map((skipped) => skipped.name),
    ["lookup"],
  );
  // From book, the recorded "Pariss" is served and booking fails again;
  // from pick, the fixed agent picks Paris and the run succeeds.
  assert.deepEqual(summary(result), {
    found: "pick",
    stoppedBy: "found",
    attempts: [
      ["book", "failed"],
      ["pick", "succeeded"],
    ],
  });
  assert.equal(result.found?.spanId, source.pick.spanId);
  assert.equal(result.sourceTraceId, source.cassette.trace.traceId);
  assert.match(result.attempts[0]?.error ?? "", /no such city: Pariss/);
  assert.equal(agent.calls.lookup, 0);

  // The successful replay was sent as a trace of its own, to make a test of.
  const replayed = (await sent()).filter((span) => span.traceId === result.found?.replayTraceId);
  assert.equal(replayed.find((span) => span.parentSpanId === undefined)?.status, "ok");
  assert.equal(result.attempts[1]?.replayTraceId, result.found?.replayTraceId);

  // Spent: only the live steps. From pick: pick and reply ran live (book is a
  // tool and reports no usage); plan was served.
  assert.deepEqual(result.attempts[1]?.usage, { inputTokens: 20, outputTokens: 4, costUsd: 0.002 });
  assert.deepEqual(result.attempts[1]?.calls, { cached: 2, live: 4, blocked: 0 });
});

test("bisect finds the same step by halving the candidates", async () => {
  const source = await recordFailure(6);
  const linear = createTestTrace();
  const bisect = createTestTrace();

  const byLinear = await linear.at.findBreak({
    cassette: source.cassette,
    run: bookingAgent(linear.at, { fixed: true, notes: 6 }).run,
    liveTools: ["book"],
    maxAttempts: 20,
  });
  const byBisect = await bisect.at.findBreak({
    cassette: source.cassette,
    run: bookingAgent(bisect.at, { fixed: true, notes: 6 }).run,
    liveTools: ["book"],
    strategy: "bisect",
  });

  // Candidates: plan, six notes, pick, book.
  assert.equal(byBisect.candidates.length, 9);
  assert.equal(byLinear.found?.spanId, source.pick.spanId);
  assert.equal(byBisect.found?.spanId, source.pick.spanId);
  assert.equal(byBisect.strategy, "bisect");
  // Successes are plan..pick (indexes 0-7), book (8) fails: bisect tries
  // the middle (4: a note), then 7 (pick), then 8 (book).
  assert.deepEqual(summary(byBisect), {
    found: "pick",
    stoppedBy: "found",
    attempts: [
      ["note", "succeeded"],
      ["pick", "succeeded"],
      ["book", "failed"],
    ],
  });
  assert.equal(byBisect.attempts[0]?.spanId, source.notes[3]?.spanId);
  assert.equal(byLinear.attempts.length, 2);
});

test("bisect with no success says so", async () => {
  const source = await recordFailure(2);
  const { at } = createTestTrace();
  const result = await at.findBreak({
    cassette: source.cassette,
    run: bookingAgent(at, { fixed: false, notes: 2 }).run,
    liveTools: ["book"],
    strategy: "bisect",
  });
  assert.equal(result.found, null);
  assert.equal(result.stoppedBy, "exhausted");
  assert.ok(result.attempts.every((attempt) => attempt.status === "failed"));
  assert.equal(result.attempts[result.attempts.length - 1]?.name, "plan");
});

test("a bug in the agent's own code: found at its function span, with no live LLM call", async () => {
  const agentWith = (at: Reincarn8, fixed: boolean) => {
    const calls = { llm: 0, weather: 0 };
    const llm = (name: string, input: string, output: string) =>
      at.span(name, { kind: "llm", input }, (span) => {
        calls.llm += 1;
        span.setUsage({ inputTokens: 10, outputTokens: 2, costUsd: 0.01 });
        return output;
      });
    const run = () =>
      at.trace("agent", async () => {
        await llm("plan", "plan", "get the weather");
        const weather = await at.span("get_weather", { kind: "tool", input: "Pune" }, () => {
          calls.weather += 1;
          return { rain: 0.8 };
        });
        const forecast = await llm("forecast", "forecast", "rain likely");
        return at.span("advice", { kind: "function", input: forecast }, () => {
          if (!fixed) {
            throw new TypeError("weather.rain.toFixed is not a function");
          }
          return weather.rain > 0.5 ? "Take an umbrella." : "No umbrella.";
        });
      });
    return { run, calls };
  };
  const recording = createTestTrace();
  await agentWith(recording.at, false).run().catch(() => undefined);
  const cassette = toCassette(await recording.sent());

  for (const strategy of ["linear", "bisect"] as const) {
    const { at } = createTestTrace();
    const agent = agentWith(at, true);
    const result = await at.findBreak({ cassette, run: agent.run, strategy });
    assert.deepEqual(
      result.candidates.map((candidate) => candidate.name),
      ["plan", "forecast", "advice"],
    );
    assert.equal(result.found?.name, "advice", strategy);
    // The replay from advice served plan, get_weather and forecast, and ran only the fixed code.
    const found = result.attempts.find((attempt) => attempt.replayTraceId === result.found?.replayTraceId);
    assert.deepEqual(found?.usage, { inputTokens: null, outputTokens: null, costUsd: null });
    assert.deepEqual(found?.calls, { cached: 3, live: 2, blocked: 0 });
    if (strategy === "linear") {
      assert.deepEqual(summary(result).attempts, [["advice", "succeeded"]]);
      assert.deepEqual(agent.calls, { llm: 0, weather: 0 });
    } else {
      // Bisect tries the middle candidate (forecast, one live LLM call) first.
      assert.deepEqual(summary(result).attempts, [
        ["forecast", "succeeded"],
        ["advice", "succeeded"],
      ]);
    }
  }
});

// ---------------------------------------------------------------------
// The agent's own body fails: plan (llm), get_weather (tool), answer
// (llm), then the root itself throws when the answer reports an error.
// ---------------------------------------------------------------------

function rootBodyAgent(at: Reincarn8, fix: { tool?: boolean; body?: boolean }) {
  const calls = { llm: 0, weather: 0 };
  const llm = (name: string, input: string, output: string) =>
    at.span(name, { kind: "llm", input }, (span) => {
      calls.llm += 1;
      span.setUsage({ inputTokens: 10, outputTokens: 2, costUsd: 0.01 });
      return output;
    });
  const run = () =>
    at.trace("agent", async () => {
      await llm("plan", "plan", "call get_weather");
      const weather = await at.span("get_weather", { kind: "tool", input: "Pune" }, () => {
        calls.weather += 1;
        return fix.tool === true ? "sunny" : "ERROR 500";
      });
      const answer = await llm("answer", `weather: ${weather}`, `It is ${weather}`);
      if (answer.includes("ERROR")) {
        throw new Error(`the weather API failed: ${answer}`);
      }
      if (fix.body !== true) {
        throw new TypeError("answer.toUpperCase is not a function");
      }
      return answer;
    });
  return { run, calls };
}

async function recordRootBody(fix: { tool?: boolean; body?: boolean }): Promise<Cassette> {
  const { at, sent } = createTestTrace();
  await rootBodyAgent(at, fix).run().catch(() => undefined);
  const cassette = toCassette(await sent());
  assert.equal(cassette.trace.status, "error");
  return cassette;
}

for (const strategy of ["linear", "bisect"] as const) {
  test(`the root's own body throws after a tool bug: ${strategy} finds the tool`, async () => {
    const cassette = await recordRootBody({ body: true });
    const { at } = createTestTrace();
    const agent = rootBodyAgent(at, { tool: true, body: true });

    const result = await at.findBreak({ cassette, run: agent.run, liveTools: ["get_weather"], strategy });

    // The steps the root made before it threw are candidates; the root itself
    // is the latest, replayed in full.
    assert.deepEqual(
      result.candidates.map((candidate) => [candidate.name, candidate.fullReplay]),
      [
        ["plan", false],
        ["get_weather", false],
        ["answer", false],
        ["agent", true],
      ],
    );
    assert.equal(result.found?.name, "get_weather");
    assert.equal(result.found?.fullReplay, false);
    // linear: the root in full serves "ERROR 500" again; from answer, the
    // served tool result still fails; from the tool, the fixed tool runs live.
    // bisect: the middle candidate (answer) fails, then the tool succeeds, and
    // nothing lies between them.
    assert.deepEqual(
      summary(result).attempts,
      strategy === "linear"
        ? [
            ["agent", "failed"],
            ["answer", "failed"],
            ["get_weather", "succeeded"],
          ]
        : [
            ["answer", "failed"],
            ["get_weather", "succeeded"],
          ],
    );
    if (strategy === "linear") {
      assert.equal(result.attempts[0]?.fullReplay, true);
      assert.deepEqual(result.attempts[0]?.calls, { cached: 3, live: 1, blocked: 0 });
    }
  });
}

test("a bug in the root's own body: found at the root, replayed in full with no live LLM or tool call", async () => {
  const cassette = await recordRootBody({ tool: true });
  const { at } = createTestTrace();
  const agent = rootBodyAgent(at, { tool: true, body: true });

  const result = await at.findBreak({ cassette, run: agent.run, liveTools: ["get_weather"] });

  assert.deepEqual(summary(result), { found: "agent", stoppedBy: "found", attempts: [["agent", "succeeded"]] });
  assert.equal(result.found?.fullReplay, true);
  const attempt = result.attempts[0];
  assert.deepEqual(attempt?.calls, { cached: 3, live: 1, blocked: 0 });
  assert.deepEqual(attempt?.usage, { inputTokens: null, outputTokens: null, costUsd: null });
  assert.deepEqual(agent.calls, { llm: 0, weather: 0 });
});

test("a sub-agent that calls the LLM, then throws: its call is a candidate, and it is replayed in full", async () => {
  const subAgent = (at: Reincarn8, fixed: boolean) => {
    const calls = { llm: 0 };
    const llm = (name: string, input: string, output: string) =>
      at.span(name, { kind: "llm", input }, () => {
        calls.llm += 1;
        return output;
      });
    const run = () =>
      at.trace("agent", async () => {
        await llm("plan", "plan", "research it");
        return at.span("researcher", { kind: "agent" }, async () => {
          const notes = await llm("research", "research", "three sources");
          if (!fixed) {
            throw new RangeError("notes.split(...)[3] is undefined");
          }
          return `Found ${notes}.`;
        });
      });
    return { run, calls };
  };
  const recording = createTestTrace();
  await subAgent(recording.at, false).run().catch(() => undefined);
  const cassette = toCassette(await recording.sent());

  const { at } = createTestTrace();
  const agent = subAgent(at, true);
  const result = await at.findBreak({ cassette, run: agent.run });

  assert.deepEqual(
    result.candidates.map((candidate) => [candidate.name, candidate.fullReplay]),
    [
      ["plan", false],
      ["research", false],
      ["researcher", true],
    ],
  );
  assert.deepEqual(summary(result), { found: "researcher", stoppedBy: "found", attempts: [["researcher", "succeeded"]] });
  assert.equal(result.attempts[0]?.fullReplay, true);
  assert.equal(agent.calls.llm, 0);
});

test("bisect stopped by maxAttempts keeps the latest success it found", async () => {
  const source = await recordFailure(6);
  const { at } = createTestTrace();
  const result = await at.findBreak({
    cassette: source.cassette,
    run: bookingAgent(at, { fixed: true, notes: 6 }).run,
    liveTools: ["book"],
    strategy: "bisect",
    maxAttempts: 1,
  });
  // One replay, from the middle candidate (a note): a success, though pick is later.
  assert.deepEqual(summary(result), { found: "note", stoppedBy: "max_attempts", attempts: [["note", "succeeded"]] });
  assert.equal(result.found?.spanId, source.notes[3]?.spanId);
  assert.equal(result.found?.replayTraceId, result.attempts[0]?.replayTraceId);
});

test("a tool that may not run live is reported as blocked and never runs", async () => {
  const source = await recordFailure();
  const { at } = createTestTrace();
  const agent = bookingAgent(at, { fixed: true });

  // No liveTools: replaying from pick or plan reaches book with another
  // input ("Paris", recorded "Pariss"), which would book for real.
  const result = await at.findBreak({ cassette: source.cassette, run: agent.run });

  assert.deepEqual(
    result.skipped.map((skipped) => skipped.name),
    ["lookup", "book"],
  );
  assert.deepEqual(summary(result), {
    found: null,
    stoppedBy: "exhausted",
    attempts: [
      ["pick", "blocked"],
      ["plan", "blocked"],
    ],
  });
  for (const attempt of result.attempts) {
    assert.deepEqual(attempt.blockedTools, ["book"]);
    assert.equal(attempt.calls.blocked, 1);
  }
  assert.equal(agent.calls.book, 0);
  assert.equal(agent.calls.lookup, 0);
});

test("maxAttempts stops the search", async () => {
  const source = await recordFailure(3);
  const { at } = createTestTrace();
  const agent = bookingAgent(at, { fixed: true, notes: 3 });

  const result = await at.findBreak({ cassette: source.cassette, run: agent.run, liveTools: ["book"], maxAttempts: 1 });

  assert.deepEqual(summary(result), { found: null, stoppedBy: "max_attempts", attempts: [["book", "failed"]] });
  assert.equal(agent.calls.book, 1);
});

test("a replay that fails an expectation does not count as a success", async () => {
  const source = await recordFailure();
  const { at } = createTestTrace();
  const agent = bookingAgent(at, { fixed: true });

  const passing = await at.findBreak({
    cassette: source.cassette,
    run: agent.run,
    liveTools: ["book"],
    expect: [outputContains("Booked Paris")],
  });
  assert.equal(passing.found?.name, "pick");

  const throwing: FindBreakCheck = {
    description: "the check runs",
    check: () => {
      throw new Error("boom");
    },
  };
  const failing = await at.findBreak({
    cassette: source.cassette,
    run: agent.run,
    liveTools: ["book"],
    expect: [outputContains("Rome"), throwing],
  });
  assert.deepEqual(summary(failing), {
    found: null,
    stoppedBy: "exhausted",
    attempts: [
      ["book", "failed"],
      ["pick", "expect_failed"],
      ["plan", "expect_failed"],
    ],
  });
  assert.deepEqual(failing.attempts[1]?.expectFailures, [
    'the output contains "Rome": it is "Booked Paris."',
    "the check runs: the check threw Error: boom",
  ]);
  // The run reports the tool calls it made, served or live.
  const seen: string[][] = [];
  await at.findBreak({
    cassette: source.cassette,
    run: agent.run,
    liveTools: ["book"],
    candidates: [source.pick.spanId],
    expect: [
      {
        description: "records the tools",
        check: ({ toolCalls }) => {
          seen.push([...toolCalls]);
          return undefined;
        },
      },
    ],
  });
  assert.deepEqual(seen, [["lookup", "book"]]);
});

test("expect takes cassetteTest's outcome matchers", async () => {
  const source = await recordFailure();
  const { at } = createTestTrace();
  const agent = bookingAgent(at, { fixed: true });

  const passing = await at.findBreak({
    cassette: source.cassette,
    run: agent.run,
    liveTools: ["book"],
    expect: [outputMatches(/^Booked Paris/), toolCalled("book", { times: 1 }), toolNotCalled("refund")],
  });
  assert.equal(passing.found?.name, "pick");

  const failing = await at.findBreak({
    cassette: source.cassette,
    run: agent.run,
    liveTools: ["book"],
    candidates: [source.pick.spanId],
    expect: [toolNotCalled("book")],
  });
  assert.deepEqual(summary(failing).attempts, [["pick", "expect_failed"]]);
  assert.deepEqual(failing.attempts[0]?.expectFailures, ['the tool "book" is not called: it was called 1 time']);
});

test("candidates given are replayed in recorded order; unknown ones and bad options reject before any replay", async () => {
  const source = await recordFailure(2);
  const { at } = createTestTrace();
  const agent = bookingAgent(at, { fixed: true, notes: 2 });

  const result = await at.findBreak({
    cassette: source.cassette,
    run: agent.run,
    liveTools: "all",
    candidates: [source.plan.spanId, source.book.spanId, source.notes[1]?.spanId as string, source.plan.spanId],
  });
  assert.deepEqual(
    result.candidates.map((candidate) => candidate.name),
    ["plan", "note", "book"],
  );
  assert.deepEqual(summary(result).attempts, [
    ["book", "failed"],
    ["note", "succeeded"],
  ]);

  const before = { ...agent.calls };
  const rejects = async (options: Parameters<Reincarn8["findBreak"]>[0], code: string) => {
    await assert.rejects(at.findBreak(options), (error: unknown) => error instanceof ReplaySetupError && error.code === code);
  };
  await rejects({ cassette: source.cassette, run: agent.run, candidates: ["0123456789abcdef"] }, "span_not_found");
  await rejects({ cassette: source.cassette, run: agent.run, maxAttempts: 0 }, "invalid_options");
  await rejects({ cassette: source.cassette, run: agent.run, strategy: "random" as "linear" }, "invalid_options");
  await rejects({ run: agent.run }, "invalid_options");
  await rejects({ cassette: source.cassette as Cassette, sourceTraceId: "a".repeat(32), run: agent.run }, "invalid_options");
  assert.deepEqual(agent.calls, before);
});

test("each attempt's replay trace is sent before the next: a small queue drops nothing over many attempts", async () => {
  // A queue that holds one attempt's replay trace but not eight: without a
  // flush between attempts, the oldest spans are dropped from it.
  const source = await recordFailure(10);
  const { at, transport } = createTestTrace({ maxQueueSize: 40 });
  const result = await at.findBreak({
    cassette: source.cassette,
    run: bookingAgent(at, { fixed: false, notes: 10 }).run,
    liveTools: ["book"],
  });
  assert.equal(result.stoppedBy, "max_attempts");
  assert.equal(result.attempts.length, 8);
  await at.flush();
  assert.equal(at.stats().droppedSpans, 0);
  for (const attempt of result.attempts) {
    const replayed = transport.spans.filter((span) => span.traceId === attempt.replayTraceId);
    assert.equal(replayed.find((span) => span.parentSpanId === undefined)?.name, "agent", attempt.name);
  }
  assert.ok(transport.spans.length > 40, String(transport.spans.length));
});
