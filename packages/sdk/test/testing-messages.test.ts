import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";

import { CassetteTestError, MAX_LISTED_FAILURES, cassetteTest, loadCassette } from "../src/testing";
import { createReincarn8With } from "../src/tracer";
import type { Reincarn8 } from "../src/types";

/*
 * A cassette test's message, as the Python SDK writes it
 * (python/tests/test_testing.py, the same cases): a changed input says where
 * and what; the recorded calls the run never reached are one line; skipped
 * calls keep their own; at most MAX_LISTED_FAILURES lines, after folding.
 * .failures and the report keep everything.
 */

const dir = mkdtempSync(path.join(tmpdir(), "reincarn8-messages-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const savedReportDir = process.env.REINCARN8_REPORT_DIR;
afterEach(() => {
  if (savedReportDir === undefined) {
    delete process.env.REINCARN8_REPORT_DIR;
  } else {
    process.env.REINCARN8_REPORT_DIR = savedReportDir;
  }
});

function keyless(): Reincarn8 {
  return createReincarn8With({ logger: () => {} }, { env: {}, onBeforeExit: () => () => {} });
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

interface Message {
  role: string;
  content: string;
}

/** Ten turns of an llm call and a tool call. From turn `edit` on, the system prompt is edited. */
function chatty(at: Reincarn8, edit = -1) {
  const chat = at.wrap(async (messages: Message[]) => ({ city: `city${messages.length}` }), { name: "chat", kind: "llm" });
  const lookup = at.wrap(async (_city: string) => ({ temp: 20 }), { name: "lookup", kind: "tool" });
  return () =>
    at.trace("agent", async () => {
      const messages: Message[] = [
        { role: "system", content: "You are a helper" },
        { role: "user", content: "Umbrella?" },
      ];
      for (let turn = 0; turn < 10; turn += 1) {
        if (turn === edit) {
          messages[0] = { role: "system", content: "You are a careful helper" };
        }
        const reply = await chat(messages);
        messages.push({ role: "tool", content: String((await lookup(reply.city)).temp) });
      }
      return "done";
    });
}

const CASES = [
  {
    name: "early",
    edit: 1,
    nth: "2nd",
    step: 3,
    missing: 17,
    stopped:
      'the recording\'s 17 later calls were not made (from the 2nd tool "lookup" to the 10th tool "lookup"); all of them are in .failures',
  },
  {
    name: "late",
    edit: 9,
    nth: "10th",
    step: 19,
    missing: 1,
    stopped: 'the recording\'s 1 later call was not made (the 10th tool "lookup"); it is in .failures',
  },
];

for (const { name, edit, nth, step, missing, stopped } of CASES) {
  test(`a changed input says where and what, and folds the calls never reached (${name})`, async () => {
    const file = path.join(dir, `chatty-${name}.cassette.json`);
    const reports = path.join(dir, `reports-${name}`);
    process.env.REINCARN8_REPORT_DIR = reports;
    const recorder = keyless();
    await cassetteTest({ reincarn8: recorder, cassette: file, run: chatty(recorder), record: "all" });

    const at = keyless();
    const error = await failure(cassetteTest({ reincarn8: at, cassette: file, run: chatty(at, edit), name: "chatty" }));
    const first = error.replay?.divergences[0];
    assert.ok(first !== undefined);
    const cause =
      `The ${nth} llm "chat" call (step ${step} of 20, recorded span ${first.sourceSpanId}) has another input than ` +
      'the recording: at [0][0].content, recorded "You are a helper" vs now "You are a careful helper"';
    assert.equal(
      error.message,
      [
        `cassetteTest "chatty": the replay differs from ${file}`,
        `  input_mismatch: ${cause}`,
        `  then the run stopped: ${stopped}`,
        "If the change is intended, record the cassette again with REINCARN8_RECORD=all.",
      ].join("\n"),
    );
    // The error the run threw at that call says the same.
    const outcome = error.replay?.outcome;
    assert.ok(outcome !== undefined && !outcome.ok);
    assert.equal((outcome.error as Error).message, cause);
    assert.deepEqual([first.path, first.recorded, first.replayed], [
      "[0][0].content",
      '"You are a helper"',
      '"You are a careful helper"',
    ]);
    // failures and the report keep every missing call, unfolded.
    const missingLines = error.failures.filter((line) => line.startsWith("missing_call: "));
    assert.equal(missingLines.length, missing);
    assert.equal(missingLines.length, (error.replay?.divergences.length ?? 0) - 1);
    const report = JSON.parse(readFileSync(path.join(reports, "chatty.json"), "utf8"));
    assert.equal(report.divergences.length, error.replay?.divergences.length);
    assert.deepEqual([report.divergences[0].path, report.divergences[0].recorded], ["[0][0].content", '"You are a helper"']);
    assert.equal(report.divergences[1].path, undefined);
    assert.equal(report.failure, `input_mismatch: ${cause}`);
  });
}

test("skipped calls keep their own lines, and the cap applies after folding", async () => {
  const file = path.join(dir, "skips.cassette.json");
  const agent = (at: Reincarn8, skip: boolean) => {
    const lookup = at.wrap(async (step: number) => step, { name: "lookup", kind: "tool" });
    // The replay skips every odd lookup and goes on: each skip is its own
    // missing_call, except the last recorded lookup, which comes after
    // every call the replay made.
    return () =>
      at.trace("agent", async () => {
        let sum = 0;
        for (let step = 0; step < 60; step += 1) {
          if (!(skip && step % 2 === 1)) {
            sum += await lookup(step);
          }
        }
        return sum;
      });
  };
  const recorder = keyless();
  await cassetteTest({ reincarn8: recorder, cassette: file, run: agent(recorder, false), record: "all" });

  const at = keyless();
  const error = await failure(cassetteTest({ reincarn8: at, cassette: file, run: agent(at, true) }));
  assert.equal(error.replay?.divergences.length, 30);
  assert.equal(error.failures.length, 30);
  // 29 skips and the stopped line, listed 20 at most.
  const bullets = error.message.split("\n").filter((line) => line.startsWith("  "));
  assert.equal(bullets.length, MAX_LISTED_FAILURES + 1);
  assert.match(bullets[0] ?? "", /^ {2}missing_call: The recording's 2nd tool "lookup" call \(/);
  assert.match(bullets[19] ?? "", /^ {2}missing_call: The recording's 40th tool "lookup" call \(/);
  assert.equal(bullets.at(-1), "  \u2026 and 10 more (all of them are in .failures)");
  assert.doesNotMatch(error.message, /then the run stopped/); // the 30th line, past the cap
  assert.match(error.failures.at(-1) ?? "", /^missing_call: The recording's 60th tool "lookup" call \(/);
});

test("a replay from a span keeps the region in its lines", async () => {
  const file = path.join(dir, "chatty-from.cassette.json");
  const recorder = keyless();
  await cassetteTest({ reincarn8: recorder, cassette: file, run: chatty(recorder), record: "all" });
  const lastChat = loadCassette(file).spans.filter((span) => span.name === "chat").at(-1);
  assert.ok(lastChat !== undefined);

  const at = keyless();
  const error = await failure(
    cassetteTest({ reincarn8: at, cassette: file, run: chatty(at, 1), fromSpanId: lastChat.spanId }),
  );
  assert.match(error.message, /\n {2}input_mismatch \(before\): The 2nd llm "chat" call \(step 3 of 20, /);
});
