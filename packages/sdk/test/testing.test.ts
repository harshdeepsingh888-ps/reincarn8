import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, describe, test } from "node:test";

import { ReplaySetupError } from "../src/index";
import { cassetteFileName } from "../src/replay/file-name";
import { recordingHeader, rerecordHint } from "../src/replay/messages";
import {
  CassetteTestError,
  cassetteTest,
  lineDiff,
  loadCassette,
  outputEquals,
  outputMatches,
  saveCassette,
  satisfies,
  toolCalled,
  toolNotCalled,
} from "../src/testing";
import { createReincarn8With } from "../src/tracer";
import type { Reincarn8 } from "../src/types";

/** cassetteTest and its cassette files, in a temporary directory. */

const dir = mkdtempSync(path.join(tmpdir(), "reincarn8-testing-"));
after(() => rmSync(dir, { recursive: true, force: true }));

let counter = 0;
function cassettePath(name = "weather"): string {
  counter += 1;
  return path.join(dir, `case-${counter}`, `${name}.cassette.json`);
}

/** No API key: nothing is sent anywhere. */
function keyless(): Reincarn8 {
  return createReincarn8With({ logger: () => {} }, { env: {}, onBeforeExit: () => () => {} });
}

interface Change {
  prompt?: string;
  skipTool?: boolean;
  suffix?: string;
  /** Throws after its calls, instead of answering. */
  fail?: boolean;
  /** The message it throws with, when it fails. Default: "boom". */
  failWith?: string;
}

/** The agent: plans, looks up the weather, answers. `ran` counts real calls. */
function weatherAgent(at: Reincarn8, change: Change = {}) {
  const ran = { chat: 0, weather: 0 };
  const chat = at.wrap(
    async (prompt: string) => {
      ran.chat += 1;
      return prompt.startsWith("answer: ") ? `It is ${prompt.slice("answer: ".length)}` : "call get_weather";
    },
    { name: "chat", kind: "llm" },
  );
  const getWeather = at.wrap(
    async (_city: string) => {
      ran.weather += 1;
      return "sunny";
    },
    { name: "get_weather", kind: "tool" },
  );
  const run = () =>
    at.trace("agent", async () => {
      await chat(change.prompt ?? "plan: the weather in Paris?");
      const weather = change.skipTool === true ? "sunny" : await getWeather("Paris");
      const answer = await chat(`answer: ${weather}`);
      if (change.fail === true) {
        throw new Error(change.failWith ?? "boom");
      }
      return `${answer}${change.suffix ?? ""}`;
    });
  return { run, ran };
}

async function recordOnce(file: string): Promise<void> {
  const at = keyless();
  const result = await cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run, record: "all" });
  assert.equal(result.recorded, true);
  // LF on every OS: the same recording is the same bytes wherever it is made.
  assert.ok(!readFileSync(file, "utf8").includes("\r"), "a cassette has no CR");
}

async function failure(promise: Promise<unknown>): Promise<CassetteTestError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof CassetteTestError, `expected a CassetteTestError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected the cassette test to fail");
}

const savedEnv = { record: process.env.REINCARN8_RECORD, reports: process.env.REINCARN8_REPORT_DIR };
beforeEach(() => {
  delete process.env.REINCARN8_RECORD;
  delete process.env.REINCARN8_REPORT_DIR;
});
after(() => {
  for (const [key, value] of [
    ["REINCARN8_RECORD", savedEnv.record],
    ["REINCARN8_REPORT_DIR", savedEnv.reports],
  ] as const) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

/** What fn writes to stderr, with the once-per-process recording line reset first, so this test sees it. */
async function stderrOf(fn: () => Promise<unknown>): Promise<string[]> {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("reincarn8.testing.recordingAnnounced")];
  const written: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await fn();
  } finally {
    process.stderr.write = write;
  }
  return written;
}

describe("cassetteTest's recording line", () => {
  test("the first recording in a process says so on stderr, with where the mode came from; replays say nothing", async () => {
    const file = cassettePath();
    process.env.REINCARN8_RECORD = "missing";
    const written = await stderrOf(async () => {
      const at = keyless();
      await cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run });
      // A second recording in the same process does not say it again.
      const again = keyless();
      await cassetteTest({ reincarn8: again, cassette: cassettePath("other"), run: weatherAgent(again).run });
    });
    assert.deepEqual(written, ["reincarn8: recording cassettes (missing, from REINCARN8_RECORD)\n"]);
    assert.equal(written[0], `${recordingHeader("missing", "REINCARN8_RECORD")}\n`);

    // The cassette exists now, so "missing" replays: nothing is printed.
    const replayed = await stderrOf(async () => {
      const at = keyless();
      assert.equal((await cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run })).recorded, false);
    });
    assert.deepEqual(replayed, []);
    delete process.env.REINCARN8_RECORD;
    assert.deepEqual(
      await stderrOf(async () => {
        const at = keyless();
        await cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run });
      }),
      [],
    );
  });

  test("a test's own record option is named as the source", async () => {
    process.env.REINCARN8_RECORD = "none";
    const written = await stderrOf(async () => {
      const at = keyless();
      await cassetteTest({ reincarn8: at, cassette: cassettePath(), run: weatherAgent(at).run, record: "all" });
    });
    assert.deepEqual(written, ["reincarn8: recording cassettes (all, from the record option)\n"]);
  });
});

describe("cassetteTest", () => {
  test("records a run, then replays it offline and passes", async () => {
    const file = cassettePath();
    const at = keyless();
    const recording = weatherAgent(at);
    const recorded = await cassetteTest({ reincarn8: at, cassette: file, run: recording.run, record: "missing" });
    assert.deepEqual([recorded.recorded, recorded.value], [true, "It is sunny"]);
    assert.deepEqual(recording.ran, { chat: 2, weather: 1 });

    // Pretty JSON, LF only, a final newline.
    const text = readFileSync(file, "utf8");
    assert.ok(text.endsWith("}\n"));
    assert.equal(text.includes("\r"), false);
    assert.equal(loadCassette(file).spans.length, 4);

    const replaying = weatherAgent(at);
    const replayed = await cassetteTest({ reincarn8: at, cassette: file, run: replaying.run });
    assert.equal(replayed.recorded, false);
    assert.equal(replayed.value, "It is sunny");
    assert.deepEqual(replaying.ran, { chat: 0, weather: 0 });
    assert.deepEqual(replayed.replay?.calls, { cached: 3, live: 1, blocked: 0 });
  });

  test("a changed prompt fails with input_mismatch, naming the span", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const at = keyless();
    const agent = weatherAgent(at, { prompt: "plan: the weather in Rome?" });
    const error = await failure(cassetteTest({ reincarn8: at, cassette: file, run: agent.run }));
    // Where and what, with no region: a full replay has no replay point.
    assert.match(
      error.message,
      /input_mismatch: The llm "chat" call \(step 1 of 3, recorded span [0-9a-f]{16}\) has another input than the recording: at \[0\], recorded "plan: the weather in Paris\?" vs now "plan: the weather in Rome\?"/,
    );
    assert.match(error.message, /REINCARN8_RECORD=all/);
    // The changed call was not made: the test stays offline.
    assert.equal(agent.ran.chat, 0);
  });

  test("with enabled: false, the recommended setup, a cassette test prints no disabled notice", async () => {
    const problems: string[] = [];
    const at = createReincarn8With(
      { enabled: false, logger: (problem) => problems.push(problem.type) },
      { env: {}, onBeforeExit: () => () => {} },
    );
    const file = cassettePath();
    const recorded = await cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run, record: "all" });
    assert.equal(recorded.recorded, true);
    const replayed = await cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run, record: "none" });
    assert.equal(replayed.recorded, false);
    assert.equal(problems.length, 0);
  });

  test("a removed tool call fails with missing_call", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const at = keyless();
    const error = await failure(cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at, { skipTool: true }).run }));
    assert.deepEqual(error.failures.length, 1);
    // Skipped, then the run went on: its own line, not folded.
    assert.match(error.message, /\n  missing_call: The recorded tool "get_weather"/);
    assert.match(error.failures[0] ?? "", /^missing_call: The recorded tool "get_weather" \([0-9a-f]{16}\) has no counterpart in the replay$/);
  });

  test("a run that throws: its error comes first, as the cause, before the divergences it led to", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const reports = path.join(dir, "reports-threw");
    process.env.REINCARN8_REPORT_DIR = reports;
    const at = keyless();
    const thrown = new TypeError("client is undefined");
    const run = () =>
      at.trace("agent", async () => {
        throw thrown;
      });
    const error = await failure(cassetteTest({ reincarn8: at, cassette: file, run, name: "threw" }));
    assert.match(error.message, /^the run threw TypeError: client is undefined\n/);
    assert.equal(error.cause, thrown);
    assert.equal(error.failures[0], "the run threw TypeError: client is undefined");
    // The calls it never made follow, folded into one line; .failures keeps each.
    assert.match(
      error.message,
      /\n  then the run stopped: the recording's 3 later calls were not made \(from the llm "chat" to the 2nd llm "chat"\); all of them are in \.failures$/,
    );
    assert.match(error.failures[1] ?? "", /^missing_call: The recorded llm "chat"/);
    // A bug in the code under test, not a change to record.
    assert.doesNotMatch(error.message, /REINCARN8_RECORD=all/);
    const report = JSON.parse(readFileSync(path.join(reports, "threw.json"), "utf8"));
    assert.equal(report.failure, "the run threw TypeError: client is undefined");
  });

  test("a run that throws after the same calls: its error comes first too", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const at = keyless();
    const error = await failure(cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at, { fail: true }).run }));
    assert.match(error.message, /^the run threw Error: boom\n/);
    assert.ok(error.cause instanceof Error && error.cause.message === "boom");
    assert.deepEqual(error.failures, [
      "the run threw Error: boom",
      "outcome: the recording succeeded, the replay failed with Error: boom",
    ]);
    assert.doesNotMatch(error.message, /REINCARN8_RECORD=all/);
  });

  test("the recording failed and the replay succeeded: an outcome line, with no error of the run's", async () => {
    const file = cassettePath();
    const recorder = keyless();
    await assert.rejects(
      cassetteTest({ reincarn8: recorder, cassette: file, run: weatherAgent(recorder, { fail: true }).run, record: "all" }),
      /boom/,
    );
    const at = keyless();
    const error = await failure(cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run }));
    assert.deepEqual(error.failures, ["outcome: the recording failed with Error: boom, the replay succeeded"]);
    assert.equal(error.cause, undefined);
    assert.match(error.message, /REINCARN8_RECORD=all/);
  });

  test("another error message than recorded is an outcome line too", async () => {
    const file = cassettePath();
    const recorder = keyless();
    await assert.rejects(
      cassetteTest({
        reincarn8: recorder,
        cassette: file,
        run: weatherAgent(recorder, { fail: true, failWith: "the city is unknown" }).run,
        record: "all",
      }),
      /unknown/,
    );
    const at = keyless();
    const error = await failure(
      cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at, { fail: true, failWith: "the city is missing" }).run }),
    );
    assert.deepEqual(error.failures, [
      "the run threw Error: the city is missing",
      "outcome: the recording failed with Error: the city is unknown, the replay with Error: the city is missing",
    ]);
  });

  test("the re-record hint ends a changed replay, but not a thrown run or failed expectations", async () => {
    const hint = "If the change is intended, record the cassette again with REINCARN8_RECORD=all.";
    assert.equal(rerecordHint(), hint);
    const file = cassettePath();
    await recordOnce(file);
    const at = keyless();
    const endsWithHint = (error: CassetteTestError) => error.message.endsWith(`\n${hint}`);
    // Another output.
    assert.ok(endsWithHint(await failure(cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at, { suffix: "!" }).run }))));
    // A divergence.
    const diverged = await failure(
      cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at, { prompt: "plan: the weather in Rome?" }).run }),
    );
    assert.ok(endsWithHint(diverged));
    // The run threw.
    const threw = await failure(cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at, { fail: true }).run }));
    assert.doesNotMatch(threw.message, /REINCARN8_RECORD/);
    // Only an expect check failed.
    const expected = await failure(
      cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run, expect: [outputMatches(/snow/)] }),
    );
    assert.doesNotMatch(expected.message, /REINCARN8_RECORD/);
  });

  test("a run that fails as its recording did throws its own error, and its report says failed", async () => {
    const file = cassettePath();
    const recorder = keyless();
    await assert.rejects(
      cassetteTest({ reincarn8: recorder, cassette: file, run: weatherAgent(recorder, { fail: true }).run, record: "all" }),
      /boom/,
    );
    const reports = path.join(dir, "reports-same-failure");
    process.env.REINCARN8_REPORT_DIR = reports;
    const at = keyless();
    await assert.rejects(
      cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at, { fail: true }).run, name: "same failure" }),
      (error: unknown) => !(error instanceof CassetteTestError) && error instanceof Error && error.message === "boom",
    );
    const report = JSON.parse(readFileSync(path.join(reports, `${cassetteFileName("same failure")}.json`), "utf8"));
    assert.equal(report.status, "failed");
    assert.equal(report.failure, "the run threw Error: boom");
    assert.deepEqual(report.divergences, []);
  });

  test("a divergence the replay raised is not reported as the run throwing", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const at = keyless();
    const error = await failure(
      cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at, { prompt: "plan: the weather in Rome?" }).run }),
    );
    assert.match(error.message, /^cassetteTest "/);
    assert.doesNotMatch(error.message, /the run threw/);
    assert.equal(error.cause, undefined);
    assert.match(error.message, /REINCARN8_RECORD=all/);
  });

  test("a changed output fails with a line diff, unless compareOutput is false", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const at = keyless();
    const error = await failure(cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at, { suffix: "!" }).run }));
    assert.match(error.message, /output: the run returned another value than it recorded\n\s+- "It is sunny"\n\s+\+ "It is sunny!"/);

    const relaxed = await cassetteTest({
      reincarn8: at,
      cassette: file,
      run: weatherAgent(at, { suffix: "!" }).run,
      compareOutput: false,
    });
    assert.equal(relaxed.value, "It is sunny!");
  });

  test("record modes: none needs the file, missing records only once, all always records", async () => {
    const file = cassettePath();
    const at = keyless();
    const none = await failure(cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run, record: "none" }));
    assert.match(none.message, /no cassette at .*REINCARN8_RECORD=missing/);

    const first = await cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run, record: "missing" });
    const traceId = loadCassette(file).trace.traceId;
    const second = await cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run, record: "missing" });
    assert.deepEqual([first.recorded, second.recorded], [true, false]);
    assert.equal(loadCassette(file).trace.traceId, traceId);

    const third = await cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run, record: "all" });
    assert.equal(third.recorded, true);
    assert.notEqual(loadCassette(file).trace.traceId, traceId);
  });

  test("REINCARN8_RECORD is the default record mode", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const traceId = loadCassette(file).trace.traceId;
    const at = keyless();
    process.env.REINCARN8_RECORD = "all";
    const result = await cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run });
    assert.equal(result.recorded, true);
    assert.notEqual(loadCassette(file).trace.traceId, traceId);

    process.env.REINCARN8_RECORD = "sometimes";
    await failure(cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run }));
  });

  test("with REINCARN8_REPORT_DIR set, writes a report per test", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const reports = path.join(dir, "reports");
    process.env.REINCARN8_REPORT_DIR = reports;
    const at = keyless();
    await cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run, name: "Weather: passes" });
    await failure(
      cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at, { skipTool: true }).run, name: "Weather: fails" }),
    );

    // Named by cassetteFileName, as the Python SDK names its reports: ": " is
    // replaced, so the name carries its hash, and keeps its case.
    assert.deepEqual(readdirSync(reports).sort(), ["Weather_fails-2943c6d3.json", "Weather_passes-e5ee17d5.json"]);
    for (const report of readdirSync(reports)) {
      assert.ok(!readFileSync(path.join(reports, report), "utf8").includes("\r"), `${report} has no CR`);
    }
    const passed = JSON.parse(readFileSync(path.join(reports, "Weather_passes-e5ee17d5.json"), "utf8"));
    assert.deepEqual(Object.keys(passed).slice(0, 2), ["format", "version"]);
    assert.deepEqual([passed.format, passed.version, passed.divergenceCount], ["reincarn8.cassette-report", 1, 0]);
    assert.equal(passed.status, "passed");
    assert.equal(passed.cassette, file);
    assert.deepEqual(passed.calls, { cached: 3, live: 1, blocked: 0 });
    assert.equal(passed.failure, null);
    assert.equal(typeof passed.durationMs, "number");
    const failed = JSON.parse(readFileSync(path.join(reports, "Weather_fails-2943c6d3.json"), "utf8"));
    assert.equal(failed.divergenceCount, 1);
    assert.equal(failed.status, "failed");
    assert.deepEqual(
      failed.divergences.map((divergence: { kind: string; region: string; name: string }) => [divergence.kind, divergence.region, divergence.name]),
      [["missing_call", "before", "get_weather"]],
    );
    assert.match(failed.failure, /^missing_call/);
  });

  test("a replay that raises before it has a result writes a failed report, and still raises", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const reports = path.join(dir, "reports-raised");
    process.env.REINCARN8_REPORT_DIR = reports;
    const at = keyless();

    // A cassette the replay cannot use: a ReplaySetupError.
    const cassette = JSON.parse(readFileSync(file, "utf8"));
    cassette.spans = [];
    writeFileSync(file, JSON.stringify(cassette), "utf8");
    await assert.rejects(
      cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run, name: "setup" }),
      (error: unknown) => error instanceof ReplaySetupError,
    );
    const setup = JSON.parse(readFileSync(path.join(reports, "setup.json"), "utf8"));
    assert.deepEqual([setup.status, setup.calls, setup.divergences], ["failed", null, []]);
    assert.match(setup.failure, /^ReplaySetupError: /);
    assert.equal(typeof setup.durationMs, "number");

    // A file that is not JSON.
    writeFileSync(file, "{ nope", "utf8");
    await assert.rejects(
      cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run, name: "corrupt" }),
      (error: unknown) => error instanceof ReplaySetupError && error.code === "invalid_cassette",
    );
    const corrupt = JSON.parse(readFileSync(path.join(reports, "corrupt.json"), "utf8"));
    assert.equal(corrupt.status, "failed");
    assert.match(corrupt.failure, /Cannot read the cassette/);
  });

  test("a Windows-style path works", async () => {
    const separator = process.platform === "win32" ? "\\" : "/";
    const file = [dir, "win style", "nested", "weather.cassette.json"].join(separator);
    const at = keyless();
    await cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run, record: "missing" });
    assert.ok(existsSync(file));
    const replayed = await cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run });
    assert.equal(replayed.recorded, false);
  });

  test("loadCassette rejects a file that is not a cassette, and saveCassette round-trips", () => {
    const file = cassettePath("broken");
    saveCassette(file, {
      format: "reincarn8.cassette",
      version: 1,
      exportedAt: "2026-01-01T00:00:00.000Z",
      trace: {
        traceId: "a".repeat(32),
        name: "agent",
        status: "ok",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:00:00.000Z",
        durationMs: 0,
        spanCount: 1,
      },
      spans: [
        {
          spanId: "b".repeat(16),
          parentSpanId: null,
          name: "agent",
          kind: "agent",
          sequence: 0,
          startTime: "2026-01-01T00:00:00.000Z",
          endTime: "2026-01-01T00:00:00.000Z",
          status: "ok",
          attributes: {},
          model: null,
          provider: null,
          usage: { inputTokens: null, outputTokens: null, costUsd: null },
        },
      ],
    });
    assert.equal(loadCassette(file).trace.name, "agent");
    writeFileSync(file, "{ not json", "utf8");
    assert.throws(() => loadCassette(file), (error: unknown) => error instanceof ReplaySetupError && error.code === "invalid_cassette");
  });

  test("lineDiff shows only what changed, with a line of context", () => {
    assert.deepEqual(lineDiff(["{", '  "a": 1,', '  "b": 2,', '  "c": 3,', '  "d": 4', "}"], ["{", '  "a": 1,', '  "b": 5,', '  "c": 3,', '  "d": 4', "}"]), [
      '    "a": 1,',
      '-   "b": 2,',
      '+   "b": 5,',
      '    "c": 3,',
      "  ...",
    ]);
  });
});

describe("cassetteTest with expect: outcome checks instead of the exact output", () => {
  test("a reworded answer passes on its outcome, where the exact check fails", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const at = keyless();
    const reworded = weatherAgent(at, { suffix: " today" });
    await failure(cassetteTest({ reincarn8: at, cassette: file, run: reworded.run }));

    const result = await cassetteTest({
      reincarn8: at,
      cassette: file,
      run: weatherAgent(at, { suffix: " today" }).run,
      expect: [outputMatches("sunny"), outputMatches(/^It is \w+/), toolCalled("get_weather"), toolNotCalled("send_email")],
    });
    assert.equal(result.value, "It is sunny today");
    assert.equal(result.replay?.calls.cached, 3);
  });

  test("each failing expectation is listed, and none says to record again", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const at = keyless();
    const error = await failure(
      cassetteTest({
        reincarn8: at,
        cassette: file,
        run: weatherAgent(at).run,
        expect: [
          outputMatches("rain"),
          toolCalled("get_weather", { times: 2 }),
          toolNotCalled("get_weather"),
          outputEquals("It is cloudy"),
          satisfies("the answer is short", (run) => String(run.value).length < 5),
          toolCalled("get_weather"),
        ],
      }),
    );
    assert.deepEqual(
      error.failures.map((line) => line.split("\n")[0]),
      [
        'expect: the output contains "rain": it does not: "It is sunny"',
        'expect: the tool "get_weather" is called 2 times: it was called 1 time; the run called "get_weather"',
        'expect: the tool "get_weather" is not called: it was called 1 time',
        "expect: the output equals the expected value: the output differs (- expected, + returned)",
        "expect: the answer is short: it does not hold",
      ],
    );
    assert.match(error.failures[3] ?? "", /- "It is cloudy"\n\s+\+ "It is sunny"/);
    assert.match(error.message, /does not meet its expectations/);
    assert.doesNotMatch(error.message, /REINCARN8_RECORD=all/);
  });

  test("outputEquals ignores key order; satisfies sees the value, the output and the tool calls, and may be async", async () => {
    const file = cassettePath();
    const at = keyless();
    const tool = at.wrap(async (city: string) => ({ city, sky: "clear" }), { name: "lookup", kind: "tool" });
    const run = () => at.trace("agent", async () => ({ answer: "yes", source: await tool("Oslo") }));
    await cassetteTest({ reincarn8: at, cassette: file, run, record: "all" });
    const seen: unknown[] = [];
    await cassetteTest({
      reincarn8: at,
      cassette: file,
      run,
      expect: [
        outputEquals({ source: { sky: "clear", city: "Oslo" }, answer: "yes" }),
        satisfies("sees the run", async (outcome) => {
          seen.push(outcome.value, outcome.output, outcome.toolCalls);
          return true;
        }),
      ],
    });
    const output = { answer: "yes", source: { city: "Oslo", sky: "clear" } };
    assert.deepEqual(seen, [output, output, ["lookup"]]);
  });

  test("a check that throws fails with its error", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const at = keyless();
    const error = await failure(
      cassetteTest({
        reincarn8: at,
        cassette: file,
        run: weatherAgent(at).run,
        expect: [
          satisfies("parses", () => {
            throw new RangeError("bad");
          }),
        ],
      }),
    );
    assert.deepEqual(error.failures, ["expect: parses: the check threw RangeError: bad"]);
  });

  test("divergences and another outcome than recorded still fail", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const at = keyless();
    const changed = await failure(
      cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at, { prompt: "plan: Rome?" }).run, expect: [outputMatches("sunny")] }),
    );
    assert.match(changed.failures[0] ?? "", /^input_mismatch/);

    const failed = await failure(
      cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at, { fail: true }).run, expect: [outputMatches("sunny")] }),
    );
    assert.ok(failed.failures.some((line) => line.startsWith("outcome: the recording succeeded")));
  });

  test("compareOutput: true keeps the exact check beside expect", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const at = keyless();
    const error = await failure(
      cassetteTest({
        reincarn8: at,
        cassette: file,
        run: weatherAgent(at, { suffix: "!" }).run,
        compareOutput: true,
        expect: [outputMatches("sunny")],
      }),
    );
    assert.match(error.failures[0] ?? "", /^output: the run returned another value/);
  });

  test("a recorded run is checked too, from its cassette, and the report says it failed", async () => {
    const file = cassettePath();
    const reports = path.join(dir, `reports-${counter}`);
    process.env.REINCARN8_REPORT_DIR = reports;
    const at = keyless();
    const ok = await cassetteTest({ reincarn8: at, cassette: file, run: weatherAgent(at).run, record: "all", expect: [toolCalled("get_weather")] });
    assert.equal(ok.recorded, true);

    const error = await failure(
      cassetteTest({ reincarn8: at, cassette: file, name: "recorded check", run: weatherAgent(at).run, record: "all", expect: [toolNotCalled("get_weather")] }),
    );
    assert.match(error.message, /the recorded run \(.* was written\) does not meet its expectations \(the tool "get_weather" is not called\)/);
    assert.equal(existsSync(file), true);
    const report = JSON.parse(readFileSync(path.join(reports, "recorded_check-617919d6.json"), "utf8"));
    assert.equal(report.status, "failed");
    assert.match(report.failure, /^expect: the tool "get_weather" is not called/);
  });

  test("a tool inside another tool counts in neither mode: a replay never runs it", async () => {
    const file = cassettePath();
    const at = keyless();
    const inner = at.wrap(async (city: string) => `${city}: rain`, { name: "fetch_forecast", kind: "tool" });
    const outer = at.wrap(async (city: string) => inner(city), { name: "get_weather", kind: "tool" });
    const run = () => at.trace("agent", async () => ({ answer: await outer("Oslo") }));
    const seen: Array<readonly string[]> = [];
    for (const record of ["all", "none"] as const) {
      await cassetteTest({
        reincarn8: at,
        cassette: file,
        run,
        record,
        // As in docs/TESTING.md: satisfies' value is untyped unless named.
        expect: [
          toolCalled("get_weather", { times: 1 }),
          toolNotCalled("fetch_forecast"),
          satisfies("sees the tools", ({ value, toolCalls }) => {
            seen.push(toolCalls);
            return value.answer.startsWith("Oslo");
          }),
        ],
      });
    }
    assert.deepEqual(seen, [["get_weather"], ["get_weather"]]);
  });
});
