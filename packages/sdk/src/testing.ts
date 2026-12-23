import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { writeFileAtomic } from "./atomic-write";
import { canonicalJson } from "./canonical";
import { TraceRecorder } from "./record";
import { validateCassette } from "./replay/cassette";
import { ReplayBlockedError, ReplayDivergenceError, ReplaySetupError } from "./replay/errors";
import { cassetteFileName } from "./replay/file-name";
import { callLabel, divergenceCause, expectationsCause, stoppedLine } from "./replay/messages";
import { outermostServedAncestors } from "./replay/served-ancestors";
import type { Cassette, CassetteSpan, ReplayDivergence, ReplayResult } from "./replay/types";
import { describeError, toJsonValue } from "./serialize";
import { tracerOf } from "./tracer";
import type { Reincarn8, JsonValue } from "./types";

/**
 * Traces as tests: record a run once into a cassette file, then replay it
 * offline on every test run and fail when the agent no longer does what
 * it did. Works under any test runner (node:test, vitest, jest): a failed
 * check throws CassetteTestError. See docs/TESTING.md.
 */

/**
 * When cassetteTest records rather than replays:
 * - "none": never; the cassette file must exist;
 * - "missing": when the cassette file does not exist yet;
 * - "all": always, overwriting the cassette file.
 */
export type RecordMode = "none" | "missing" | "all";

export interface CassetteTestOptions<T> {
  /** The Reincarn8 the run is recorded and replayed with. It needs no API key. */
  reincarn8: Reincarn8;
  /** Path of the cassette file, such as "test/cassettes/weather.cassette.json". */
  cassette: string;
  /** Runs the agent: the first trace it starts is the one recorded. */
  run: () => T | Promise<T>;
  /** Names the test in errors and reports. Default: the cassette file's name. */
  name?: string;
  /** Default: the REINCARN8_RECORD environment variable, else "none". */
  record?: RecordMode;
  /** Replays from this span rather than the whole run: it and what follows run live. */
  fromSpanId?: string;
  /** Tools allowed to run live after fromSpanId, as in r8.replay. */
  liveTools?: "all" | readonly string[];
  /**
   * Also fail when the run returns another value than it recorded. Default
   * true, or false when `expect` is given: then the expectations decide.
   */
  compareOutput?: boolean;
  /**
   * Outcome checks, instead of the exact output: what the run returned and
   * which tools it called. Each one that fails is listed. They run on a
   * recorded run too. A divergence before the replay point and another
   * outcome than recorded (one succeeded, the other failed) still fail.
   */
  expect?: ReadonlyArray<OutcomeMatcher<Awaited<T>>>;
}

/** What a run did, as an outcome matcher sees it. */
export interface RunOutcome<T> {
  /** What run returned. */
  value: T;
  /**
   * That value as JSON, the way the SDK records an output. It is what run
   * returned, not the root span's recorded output, which setOutput changes.
   */
  output: JsonValue | undefined;
  /**
   * The tool calls the run made, served or live, by span name, in the order
   * they started. A tool called inside another tool, LLM or retrieval call
   * is not counted: a replay serves that call whole and never runs what is
   * inside it, so a recording and its replay count the same calls.
   */
  toolCalls: readonly string[];
}


/** The names of tool spans with no llm, tool or retrieval ancestor, in the order given. */
function topLevelTools(spans: ReadonlyArray<{ spanId: string; parentSpanId: string | null; name: string; kind: string }>): string[] {
  const outermost = outermostServedAncestors(spans);
  return spans.filter((span) => span.kind === "tool" && outermost.get(span.spanId) === undefined).map((span) => span.name);
}

/** One expectation about a run's outcome: see outputEquals, outputMatches, toolCalled, toolNotCalled and satisfies. */
export interface OutcomeMatcher<T = unknown> {
  /** Names the check in a failure. */
  readonly description: string;
  /** Undefined when it holds, else why not. */
  check(run: RunOutcome<T>): string | undefined | Promise<string | undefined>;
}

function outputText(output: JsonValue | undefined): string {
  if (output === undefined) {
    return "";
  }
  return typeof output === "string" ? output : JSON.stringify(output);
}

/** The run returned this value, compared as canonical JSON (key order does not matter). */
export function outputEquals(expected: unknown): OutcomeMatcher {
  const want = toJsonValue(expected);
  return {
    description: "the output equals the expected value",
    check: ({ output }) => {
      const same =
        want === undefined || output === undefined ? want === output : canonicalJson(want) === canonicalJson(output);
      if (same) {
        return undefined;
      }
      return ["the output differs (- expected, + returned)", ...lineDiff(prettyCanonical(want), prettyCanonical(output))].join("\n");
    },
  };
}

/**
 * The run's output contains this text, or matches this regular
 * expression. An output that is not a string is matched as its JSON text.
 */
export function outputMatches(pattern: string | RegExp): OutcomeMatcher {
  const shown = typeof pattern === "string" ? JSON.stringify(pattern) : String(pattern);
  return {
    description: `the output ${typeof pattern === "string" ? "contains" : "matches"} ${shown}`,
    check: ({ output }) => {
      const text = outputText(output);
      const found = typeof pattern === "string" ? text.includes(pattern) : new RegExp(pattern.source, pattern.flags.replace("g", "")).test(text);
      return found ? undefined : `it does not: ${JSON.stringify(text.length > 200 ? `${text.slice(0, 200)}...` : text)}`;
    },
  };
}

function toolsText(toolCalls: readonly string[]): string {
  return toolCalls.length === 0 ? "no tools" : toolCalls.map((name) => JSON.stringify(name)).join(", ");
}

/** The run called the tool with this span name: at least once, or exactly `times` times. */
export function toolCalled(name: string, options: { times?: number } = {}): OutcomeMatcher {
  const { times } = options;
  return {
    description: times === undefined ? `the tool ${JSON.stringify(name)} is called` : `the tool ${JSON.stringify(name)} is called ${times} time${times === 1 ? "" : "s"}`,
    check: ({ toolCalls }) => {
      const count = toolCalls.filter((call) => call === name).length;
      const holds = times === undefined ? count > 0 : count === times;
      return holds ? undefined : `it was called ${count} time${count === 1 ? "" : "s"}; the run called ${toolsText(toolCalls)}`;
    },
  };
}

/** The run never called the tool with this span name. */
export function toolNotCalled(name: string): OutcomeMatcher {
  return {
    description: `the tool ${JSON.stringify(name)} is not called`,
    check: ({ toolCalls }) => {
      const count = toolCalls.filter((call) => call === name).length;
      return count === 0 ? undefined : `it was called ${count} time${count === 1 ? "" : "s"}`;
    },
  };
}

/**
 * Your own check: `predicate` gets the run (value, output, toolCalls) and
 * returns true when it holds. It may be async; a throw fails the check.
 * `value` is untyped unless you name its type: satisfies<MyResult>(...).
 */
export function satisfies<T = any>(
  description: string,
  predicate: (run: RunOutcome<T>) => boolean | Promise<boolean>,
): OutcomeMatcher<T> {
  return {
    description,
    check: async (run) => ((await predicate(run)) ? undefined : "it does not hold"),
  };
}

/** A failed check's line, and its description for the message's header. */
interface ExpectFailure {
  line: string;
  description: string;
}

async function checkExpectations<T>(matchers: ReadonlyArray<OutcomeMatcher<T>>, run: RunOutcome<T>): Promise<ExpectFailure[]> {
  const failures: ExpectFailure[] = [];
  for (const matcher of matchers) {
    let reason: string | undefined;
    try {
      reason = await matcher.check(run);
    } catch (error) {
      reason = `the check threw ${errorText(error)}`;
    }
    if (reason !== undefined) {
      failures.push({
        line: `expect: ${matcher.description}: ${reason.split("\n").join("\n    ")}`,
        description: matcher.description,
      });
    }
  }
  return failures;
}

export interface CassetteTestResult<T> {
  /** What run returned. */
  value: T;
  /** How the replay went; absent when the run was recorded. */
  replay?: ReplayResult<T>;
  /** Whether the run was recorded (and the cassette file written). */
  recorded: boolean;
}

/** Thrown by cassetteTest when a replay differs from its cassette, or a cassette is missing. */
export class CassetteTestError extends Error {
  override readonly name = "CassetteTestError";
  /** One line per difference. */
  readonly failures: readonly string[];
  /** The replay that differed, if it ran. */
  readonly replay: ReplayResult<unknown> | undefined;

  constructor(message: string, failures: readonly string[], replay?: ReplayResult<unknown>, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.failures = failures;
    this.replay = replay;
  }
}

const RECORD_MODES: readonly RecordMode[] = ["none", "missing", "all"];

/** Reads and checks a cassette file; throws ReplaySetupError invalid_cassette if it is not one. */
export function loadCassette(file: string): Cassette {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ReplaySetupError("invalid_cassette", `Cannot read the cassette ${file}: ${reason}`);
  }
  return validateCassette(parsed);
}

/**
 * Writes a cassette file: pretty JSON, LF line endings, a final newline.
 * Creates its directory. Written beside the file and renamed over it, so a
 * write that fails part-way leaves the cassette that was there whole.
 */
export function saveCassette(file: string, cassette: Cassette): void {
  validateCassette(cassette);
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  writeFileAtomic(file, (write) => write(`${JSON.stringify(cassette, null, 2)}\n`));
}

function recordMode(option: RecordMode | undefined): RecordMode {
  if (option !== undefined) {
    if (!RECORD_MODES.includes(option)) {
      throw new CassetteTestError(`cassetteTest: record must be "none", "missing" or "all"`, []);
    }
    return option;
  }
  const fromEnv = process.env.REINCARN8_RECORD;
  if (fromEnv === undefined || fromEnv === "") {
    return "none";
  }
  const mode = RECORD_MODES.find((candidate) => candidate === fromEnv);
  if (mode === undefined) {
    throw new CassetteTestError(`cassetteTest: REINCARN8_RECORD must be "none", "missing" or "all", not ${JSON.stringify(fromEnv)}`, []);
  }
  return mode;
}

function defaultName(file: string): string {
  return path.basename(file).replace(/\.cassette\.json$|\.json$/, "");
}

interface Report {
  name: string;
  cassette: string;
  status: "passed" | "failed" | "recorded";
  durationMs: number;
  calls: { cached: number; live: number; blocked: number } | null;
  divergences: Array<Pick<ReplayDivergence, "kind" | "region" | "name" | "message" | "path" | "recorded" | "replayed">>;
  failure: string | null;
}

/** The divergences a report lists; divergenceCount says how many there were. The same cap as the Python SDK's. */
const MAX_REPORTED_DIVERGENCES = 50;

/**
 * Writes `<REINCARN8_REPORT_DIR>/<name>.json` when that variable is set,
 * named by cassetteFileName (as the Python SDK names its reports), with the
 * first MAX_REPORTED_DIVERGENCES divergences and their count.
 */
function writeReport(report: Report): void {
  const dir = process.env.REINCARN8_REPORT_DIR;
  if (dir === undefined || dir === "") {
    return;
  }
  const { divergences, ...rest } = report;
  const written = {
    format: "reincarn8.cassette-report",
    version: 1,
    ...rest,
    divergences: divergences.slice(0, MAX_REPORTED_DIVERGENCES),
    divergenceCount: divergences.length,
  };
  mkdirSync(dir, { recursive: true });
  // Whole or not at all, as cassettes are: the Action reads these.
  writeFileAtomic(path.join(dir, `${cassetteFileName(report.name)}.json`), (write) => write(`${JSON.stringify(written, null, 2)}\n`));
}

/** The names of the errors a replay raises, for one raised by the SDK's other build (see shared-state.ts). */
const REPLAY_ERRORS: ReadonlySet<string> = new Set(["ReplayDivergenceError", "ReplayBlockedError", "ReplaySetupError"]);

/** The errors a replay raises to stop a run: a divergence, a blocked tool, a cassette it cannot use. */
function isReplayError(error: unknown): boolean {
  return (
    error instanceof ReplayDivergenceError ||
    error instanceof ReplayBlockedError ||
    error instanceof ReplaySetupError ||
    (error instanceof Error && REPLAY_ERRORS.has(error.name))
  );
}

function errorText(error: unknown): string {
  const described = describeError(error);
  return described.type === undefined ? described.message : `${described.type}: ${described.message}`;
}

/** The recorded root span: the first span without a parent. */
function recordedRoot(cassette: Cassette): CassetteSpan | undefined {
  return cassette.spans.find((span) => span.parentSpanId === null);
}

/** Pretty canonical JSON, for a line diff. */
function prettyCanonical(value: JsonValue | undefined): string[] {
  if (value === undefined) {
    return ["(nothing)"];
  }
  return JSON.stringify(JSON.parse(canonicalJson(value)), null, 2).split("\n");
}

/**
 * A compact line diff: changed lines only, "-" as recorded and "+" as
 * replayed, with one line of context, at most `limit` lines.
 */
export function lineDiff(recorded: readonly string[], replayed: readonly string[], limit = 30): string[] {
  const n = recorded.length;
  const m = replayed.length;
  // Longest common subsequence; outputs are small, and a cap keeps it so.
  if (n * m > 1_000_000) {
    return [...recorded.slice(0, limit / 2).map((line) => `- ${line}`), ...replayed.slice(0, limit / 2).map((line) => `+ ${line}`)];
  }
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      const row = lcs[i] as number[];
      row[j] = recorded[i] === replayed[j] ? (lcs[i + 1]?.[j + 1] ?? 0) + 1 : Math.max(lcs[i + 1]?.[j] ?? 0, row[j + 1] ?? 0);
    }
  }
  const ops: Array<{ mark: " " | "-" | "+"; line: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && recorded[i] === replayed[j]) {
      ops.push({ mark: " ", line: recorded[i] as string });
      i += 1;
      j += 1;
    } else if (i < n && (j === m || (lcs[i + 1]?.[j] ?? 0) >= (lcs[i]?.[j + 1] ?? 0))) {
      ops.push({ mark: "-", line: recorded[i] as string });
      i += 1;
    } else {
      ops.push({ mark: "+", line: replayed[j] as string });
      j += 1;
    }
  }
  const keep = ops.map((op, index) =>
    op.mark !== " " || ops[index - 1]?.mark !== undefined && ops[index - 1]?.mark !== " " || (ops[index + 1]?.mark ?? " ") !== " ",
  );
  const lines: string[] = [];
  ops.forEach((op, index) => {
    if (keep[index]) {
      lines.push(`${op.mark} ${op.line}`);
    } else if (keep[index - 1]) {
      lines.push("  ...");
    }
  });
  return lines.length > limit ? [...lines.slice(0, limit), `  ... (${lines.length - limit} more lines)`] : lines;
}

/**
 * Runs `run` against a cassette file. Records it (r8.record) when the
 * record mode says so, writing the file; otherwise replays it offline
 * (r8.replay, the whole run unless fromSpanId is given) and throws
 * CassetteTestError when:
 *
 * - a call before the replay point diverged from the recording;
 * - the run succeeded where the recording failed, or the other way, or
 *   failed with another error name or message;
 * - with compareOutput, the run returned another value (compared as
 *   canonical JSON), shown as a line diff.
 *
 * Otherwise it resolves with what the run returned, or throws what the
 * run threw, as the run itself would.
 */
export async function cassetteTest<T>(options: CassetteTestOptions<T>): Promise<CassetteTestResult<Awaited<T>>> {
  const started = Date.now();
  const file = options.cassette;
  const name = options.name ?? defaultName(file);
  const mode = recordMode(options.record);
  const r8 = options.reincarn8;
  const tracer = tracerOf(r8);
  if (tracer === undefined) {
    throw new CassetteTestError("cassetteTest: reincarn8 must be a Reincarn8 from createReincarn8()", []);
  }

  if (mode === "all" || (mode === "missing" && !existsSync(file))) {
    const recorded = await r8.record(options.run);
    saveCassette(file, recorded.cassette);
    writeReport({
      name,
      cassette: file,
      status: "recorded",
      durationMs: Date.now() - started,
      calls: null,
      divergences: [],
      failure: recorded.outcome.ok ? null : errorText(recorded.outcome.error),
    });
    if (!recorded.outcome.ok) {
      throw recorded.outcome.error;
    }
    if (options.expect !== undefined && options.expect.length > 0) {
      const value = recorded.outcome.value;
      const toolCalls = topLevelTools(recorded.cassette.spans);
      const checked = await checkExpectations(options.expect, { value, output: toJsonValue(value), toolCalls });
      const failures = checked.map((failure) => failure.line);
      const first = checked[0];
      if (first !== undefined) {
        const cause = expectationsCause(first.description, checked.length - 1);
        const message = [
          `cassetteTest ${JSON.stringify(name)}: the recorded run (${file} was written) does not meet its expectations (${cause})`,
          ...listed(failures),
        ].join("\n");
        writeReport({ name, cassette: file, status: "failed", durationMs: Date.now() - started, calls: null, divergences: [], failure: failures[0] as string });
        throw new CassetteTestError(message, failures);
      }
    }
    return { value: recorded.outcome.value, recorded: true };
  }

  if (!existsSync(file)) {
    const message = `cassetteTest ${JSON.stringify(name)}: no cassette at ${file}. Record it once with REINCARN8_RECORD=missing.`;
    writeReport({ name, cassette: file, status: "failed", durationMs: Date.now() - started, calls: null, divergences: [], failure: message });
    throw new CassetteTestError(message, [message]);
  }
  // A divergence throws at the call (onDivergence "error"), so a changed
  // call never reaches a real model or tool: the test stays offline. The
  // replay's own trace is collected too, to compare its root with the
  // recorded one.
  const replayRecorder = new TraceRecorder();
  let cassette: Cassette;
  let replay: ReplayResult<Awaited<T>>;
  try {
    cassette = loadCassette(file);
    replay = await tracer.replay<T>(
      { cassette, fromSpanId: options.fromSpanId, liveTools: options.liveTools },
      options.run,
      replayRecorder,
    );
  } catch (error) {
    // An unreadable cassette, or a ReplaySetupError: the replay has no
    // result, but the test still gets a report.
    writeReport({ name, cassette: file, status: "failed", durationMs: Date.now() - started, calls: null, divergences: [], failure: errorText(error) });
    throw error;
  }

  const failures: string[] = [];
  const listedDivergences = replay.divergences.filter((divergence) => divergence.region !== "after");
  for (const divergence of listedDivergences) {
    failures.push(divergenceLine(divergence, options.fromSpanId !== undefined));
  }

  // The recorded root span against the replay's: how each ended, and what
  // each returned, recorded the same way. After a divergence the run
  // stopped there, so they say nothing more.
  const root = failures.length === 0 ? recordedRoot(cassette) : undefined;
  if (root !== undefined) {
    const replayedCassette = replayRecorder.cassette(new Date());
    const replayed = replayedCassette === undefined ? undefined : recordedRoot(replayedCassette);
    if (replayed === undefined) {
      failures.push("outcome: the replay started no trace");
    } else if (root.status !== replayed.status) {
      failures.push(
        root.status === "ok"
          ? `outcome: the recording succeeded, the replay failed with ${spanErrorText(replayed)}`
          : `outcome: the recording failed with ${spanErrorText(root)}, the replay succeeded`,
      );
    } else if (root.status === "error") {
      if (root.error?.type !== replayed.error?.type || root.error?.message !== replayed.error?.message) {
        failures.push(`outcome: the recording failed with ${spanErrorText(root)}, the replay with ${spanErrorText(replayed)}`);
      }
    } else if (options.compareOutput ?? (options.expect === undefined || options.expect.length === 0)) {
      compareRecordedOutput(cassette, root, replayed, failures);
    }
  }

  let expectCause: string | null = null;
  if (failures.length === 0 && replay.outcome.ok && options.expect !== undefined && options.expect.length > 0) {
    const value = replay.outcome.value;
    const toolCalls = topLevelTools(replay.steps.filter((step) => step.mode !== "blocked"));
    const checked = await checkExpectations(options.expect, { value, output: toJsonValue(value), toolCalls });
    failures.push(...checked.map((failure) => failure.line));
    const first = checked[0];
    expectCause = first === undefined ? null : expectationsCause(first.description, checked.length - 1);
  }

  // An error the run threw itself, not one the replay raised to stop it:
  // most likely a bug in the code under test, so it comes first, and the
  // divergences after it are what it led to, not changes to record.
  const thrown =
    failures.length > 0 && !replay.outcome.ok && !isReplayError(replay.outcome.error) ? replay.outcome.error : undefined;
  if (thrown !== undefined) {
    failures.unshift(`the run threw ${errorText(thrown)}`);
  }

  const passed = failures.length === 0;
  writeReport({
    name,
    cassette: file,
    status: passed ? "passed" : "failed",
    durationMs: Date.now() - started,
    calls: replay.calls,
    divergences: replay.divergences.map(reportDivergence),
    failure: passed ? null : (failures[0] as string),
  });
  if (!passed) {
    const intended = thrown === undefined && failures.some((failure) => !failure.startsWith("expect: "));
    // What the message lists: the calls the run never reached folded into one line, then at most MAX_LISTED_FAILURES.
    const body = failures.slice(thrown === undefined ? 0 : 1);
    const folded = foldStopped(cassette, replay, listedDivergences, body.slice(0, listedDivergences.length));
    const shown = [...folded.lines, ...body.slice(listedDivergences.length)];
    // What the first listed line is about; none for an outcome or output line.
    const cause = folded.cause ?? expectCause;
    const because = cause === null ? "" : ` (${cause})`;
    const message = [
      ...(thrown === undefined ? [] : [failures[0] as string]),
      thrown !== undefined
        ? `cassetteTest ${JSON.stringify(name)}: replaying ${file}, it led to`
        : intended
        ? `cassetteTest ${JSON.stringify(name)}: the replay differs from ${file}${because}`
        : `cassetteTest ${JSON.stringify(name)}: the replay of ${file} does not meet its expectations${because}`,
      ...listed(shown),
      ...(intended ? ["If the change is intended, record the cassette again with REINCARN8_RECORD=all."] : []),
    ].join("\n");
    throw new CassetteTestError(message, failures, replay, thrown);
  }
  if (!replay.outcome.ok) {
    throw replay.outcome.error;
  }
  return { value: replay.outcome.value, replay, recorded: false };
}

/** Failures listed in a CassetteTestError's message; `failures` and the report keep them all. */
const MAX_LISTED_FAILURES = 20;

/**
 * The lines as a message's indented list: the first MAX_LISTED_FAILURES,
 * then how many more there are. The same rule as the Python SDK's.
 */
function listed(lines: readonly string[]): string[] {
  const shown = lines.slice(0, MAX_LISTED_FAILURES).map((line) => `  ${line}`);
  if (lines.length > MAX_LISTED_FAILURES) {
    shown.push(`  \u2026 and ${lines.length - MAX_LISTED_FAILURES} more (all of them are in .failures)`);
  }
  return shown;
}

/**
 * `kind: message`; with the region in parentheses only for a replay from a
 * span, where it says which side of the replay point the divergence is on.
 * A full replay has no replay point.
 */
function divergenceLine(divergence: ReplayDivergence, fromSpan: boolean): string {
  return fromSpan
    ? `${divergence.kind} (${divergence.region}): ${divergence.message}`
    : `${divergence.kind}: ${divergence.message}`;
}

/** A divergence as the report has it: path, recorded and replayed only where they are set (an input_mismatch). */
function reportDivergence(divergence: ReplayDivergence): Report["divergences"][number] {
  const { kind, region, name, message, path: at, recorded, replayed } = divergence;
  return at === undefined ? { kind, region, name, message } : { kind, region, name, message, path: at, recorded, replayed };
}

/**
 * The divergence lines as the message lists them: the recorded calls a run
 * never reached, because it stopped (threw) or ended first, folded into one
 * stoppedLine. Those are the missing calls recorded after the last recorded
 * call the replay made (served or run, not one blocked at a divergence). A
 * missing call before that (one the run skipped, then went on) keeps its
 * own line. The same rule as the Python SDK's.
 *
 * Also the header's cause: what the first listed line is about
 * (divergenceCause), null when no divergence is listed.
 */
function foldStopped(
  cassette: Cassette,
  replay: ReplayResult<unknown>,
  divergences: readonly ReplayDivergence[],
  lines: readonly string[],
): { lines: string[]; cause: string | null } {
  if (lines.length === 0) {
    return { lines: [], cause: null };
  }
  const spans = new Map(cassette.spans.map((span) => [span.spanId, span]));
  let last = -1;
  for (const step of replay.steps) {
    const made = step.mode === "blocked" || step.sourceSpanId === null ? undefined : spans.get(step.sourceSpanId);
    if (made !== undefined) {
      last = Math.max(last, made.sequence);
    }
  }
  const trailing: number[] = [];
  divergences.forEach((divergence, index) => {
    const span = divergence.sourceSpanId === undefined ? undefined : spans.get(divergence.sourceSpanId);
    if (divergence.kind === "missing_call" && span !== undefined && span.sequence > last) {
      trailing.push(index);
    }
  });
  // Each recorded span's place among its parent's spans of that kind and
  // name, and the recording's calls in order, for the steps.
  const nth = new Map<string, number>();
  const counts = new Map<string, number>();
  const calls = new Map<string, number>();
  for (const span of [...cassette.spans].sort((a, b) => a.sequence - b.sequence)) {
    const key = `${span.parentSpanId ?? ""}\u0000${span.kind}\u0000${span.name}`;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    nth.set(span.spanId, count);
    if (CALL_KINDS.has(span.kind)) {
      calls.set(span.spanId, calls.size + 1);
    }
  }
  const causeOf = (kind: string, divergence: ReplayDivergence): string => {
    const span = divergence.sourceSpanId === undefined ? undefined : spans.get(divergence.sourceSpanId);
    if (span === undefined || kind === "unexpected_call" || kind === "name_mismatch") {
      return divergenceCause(kind, divergence.spanKind, divergence.name, null, null, null);
    }
    return divergenceCause(kind, span.kind, span.name, nth.get(span.spanId) ?? 1, calls.get(span.spanId) ?? null, calls.size);
  };
  const folding = new Set(trailing);
  const firstShown = divergences.findIndex((_, index) => !folding.has(index));
  const firstIndex = trailing[0];
  const lastIndex = trailing.at(-1);
  const cause =
    firstShown !== -1
      ? causeOf((divergences[firstShown] as ReplayDivergence).kind, divergences[firstShown] as ReplayDivergence)
      : causeOf("stopped", divergences[firstIndex as number] as ReplayDivergence);
  if (firstIndex === undefined || lastIndex === undefined) {
    return { lines: [...lines], cause };
  }
  const label = (index: number) => {
    const span = spans.get(divergences[index]?.sourceSpanId ?? "") as CassetteSpan;
    return callLabel(span.kind, span.name, nth.get(span.spanId) ?? 1);
  };
  return {
    lines: [...lines.filter((_, index) => !folding.has(index)), stoppedLine(trailing.length, label(firstIndex), label(lastIndex))],
    cause,
  };
}

/** The recorded calls a step counts: llm, tool and retrieval spans, as an input_mismatch's "step k of N". */
const CALL_KINDS: ReadonlySet<string> = new Set(["llm", "tool", "retrieval"]);

/** The exact-output check: the replayed root's output against the recorded one. */
function compareRecordedOutput(cassette: Cassette, root: CassetteSpan, replayed: CassetteSpan, failures: string[]): void {
  if (!cassetteHasContent(cassette)) {
    return;
  }
  const recordedOutput = outputOf(root);
  const replayedOutput = outputOf(replayed);
  const same =
    recordedOutput === undefined || replayedOutput === undefined
      ? recordedOutput === replayedOutput
      : canonicalJson(recordedOutput) === canonicalJson(replayedOutput);
  if (!same) {
    failures.push(
      [
        "output: the run returned another value than it recorded",
        ...lineDiff(prettyCanonical(recordedOutput), prettyCanonical(replayedOutput)).map((line) => `    ${line}`),
      ].join("\n"),
    );
  }
}

function spanErrorText(span: CassetteSpan): string {
  const error = span.error;
  if (error === undefined) {
    return "an error";
  }
  return error.type === undefined ? error.message : `${error.type}: ${error.message}`;
}

function outputOf(span: CassetteSpan): JsonValue | undefined {
  return Object.prototype.hasOwnProperty.call(span, "output") ? span.output : undefined;
}

/** False for a cassette recorded with captureContent: false: no output to compare. */
function cassetteHasContent(cassette: Cassette): boolean {
  return cassette.spans.some(
    (span) => Object.prototype.hasOwnProperty.call(span, "input") || Object.prototype.hasOwnProperty.call(span, "output"),
  );
}
