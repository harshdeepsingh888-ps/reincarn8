import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { cassetteFileName } from "../src/replay/file-name";
import {
  cassetteTest,
  outputEquals,
  outputMatches,
  toolCalled,
  toolNotCalled,
  type OutcomeMatcher,
  type RecordMode,
} from "../src/testing";
import { createReincarn8With } from "../src/tracer";
import type { Reincarn8, SpanKind } from "../src/types";

/**
 * fixtures/contract/cassette-reports.json: the cassette test's report, field
 * for field the same in both SDKs (python/tests/test_report_parity.py runs the
 * same cases through cassette_test). Each case replays its cassette with a
 * small agent that follows a script, through the real cassetteTest, and the
 * report it writes must equal the case's expected one, durationMs aside. The
 * fixture's description says how a script runs.
 */
const FIXTURE = path.join(__dirname, "..", "..", "..", "fixtures", "contract", "cassette-reports.json");

interface ErrorSpec {
  type: string;
  message: string;
}
interface Step {
  kind: SpanKind;
  name: string;
  input: unknown;
  returns?: unknown;
  throws?: ErrorSpec;
  catch?: boolean;
}
interface Script {
  calls: Step[];
  end: { returns: unknown } | { throws: ErrorSpec };
}
type Check =
  | { outputMatches: string }
  | { outputEquals: unknown }
  | { toolCalled: string; times?: number }
  | { toolNotCalled: string };
interface Case {
  name: string;
  cassette: unknown;
  script: Script;
  options?: { compareOutput?: boolean; expect?: Check[]; record?: RecordMode };
  expected: Record<string, unknown>;
}

const cases = (JSON.parse(readFileSync(FIXTURE, "utf8")) as { cases: Case[] }).cases;
/** The report fields both SDKs write and the fixture pins. */
const COMPARED = ["status", "failure", "calls", "divergences", "divergenceCount"];

/** An Error named spec.type: both SDKs record and describe an error by its name and message. */
function makeError(spec: ErrorSpec): Error {
  return Object.assign(new Error(spec.message), { name: spec.type });
}

/** The agent a script describes: one root span, "agent", making its calls in order, then returning or throwing. */
function scriptedAgent(at: Reincarn8, script: Script): () => Promise<unknown> {
  const call = async (step: Step): Promise<unknown> => {
    const traced = at.wrap(
      async (_input: unknown) => {
        if (step.throws !== undefined) {
          throw makeError(step.throws);
        }
        return step.returns ?? null;
      },
      { name: step.name, kind: step.kind },
    );
    if (step.catch === true) {
      try {
        return await traced(step.input);
      } catch {
        return null;
      }
    }
    return traced(step.input);
  };
  // A wrapped function, as Python's @r8.trace("agent") is: its recorded input is its argument list, [].
  return at.wrap(
    async () => {
      for (const step of script.calls) {
        await call(step);
      }
      if ("throws" in script.end) {
        throw makeError(script.end.throws);
      }
      return script.end.returns;
    },
    { name: "agent", kind: "agent" },
  );
}

function matchers(checks: Check[]): OutcomeMatcher[] {
  return checks.map((check) => {
    if ("outputMatches" in check) {
      return outputMatches(check.outputMatches);
    }
    if ("outputEquals" in check) {
      return outputEquals(check.outputEquals);
    }
    if ("toolCalled" in check) {
      return toolCalled(check.toolCalled, check.times === undefined ? {} : { times: check.times });
    }
    return toolNotCalled(check.toolNotCalled);
  });
}

const dir = mkdtempSync(path.join(tmpdir(), "reincarn8-report-parity-"));
const saved = { record: process.env.REINCARN8_RECORD, reports: process.env.REINCARN8_REPORT_DIR };
after(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of [
    ["REINCARN8_RECORD", saved.record],
    ["REINCARN8_REPORT_DIR", saved.reports],
  ] as const) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

cases.forEach((each, index) => {
  test(`cassette report, ${each.name}`, async () => {
    const caseDir = path.join(dir, `case-${index}`);
    const reports = path.join(caseDir, "reports");
    const cassette = path.join(caseDir, "case.cassette.json");
    process.env.REINCARN8_REPORT_DIR = reports;
    delete process.env.REINCARN8_RECORD;
    if (each.cassette !== null) {
      // The directory first: cassetteTest makes it only when it records.
      mkdirSync(caseDir, { recursive: true });
      writeFileSync(cassette, JSON.stringify(each.cassette));
    }
    // No API key: nothing is sent anywhere.
    const at = createReincarn8With({ logger: () => {} }, { env: {}, onBeforeExit: () => () => {} });
    const options = each.options ?? {};
    try {
      await cassetteTest({
        reincarn8: at,
        cassette,
        run: scriptedAgent(at, each.script),
        name: each.name,
        record: options.record ?? "none",
        ...(options.compareOutput === undefined ? {} : { compareOutput: options.compareOutput }),
        ...(options.expect === undefined ? {} : { expect: matchers(options.expect) }),
      });
    } catch {
      // A failing case fails its test; the report is what is compared.
    }
    const report = JSON.parse(readFileSync(path.join(reports, `${cassetteFileName(each.name)}.json`), "utf8")) as Record<
      string,
      unknown
    >;
    assert.deepEqual(Object.fromEntries(COMPARED.map((field) => [field, report[field] ?? null])), each.expected);
  });
});

test("cassette reports: every case has a unique name", () => {
  assert.equal(new Set(cases.map((each) => each.name)).size, cases.length);
});
