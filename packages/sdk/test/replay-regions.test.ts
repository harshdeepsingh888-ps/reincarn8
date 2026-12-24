import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { validateCassette } from "../src/replay/cassette";
import { ReplaySetupError } from "../src/replay/errors";
import { ReplaySession, type SpanReplay } from "../src/replay/session";
import type { Cassette } from "../src/replay/types";
import type { SpanKind } from "../src/types";

/**
 * fixtures/contract/replay-regions.json: recorded traces, and which spans a
 * replay serves. The viewer's plan is checked against the same cases
 * (packages/web/src/lib/replay-regions.test.ts).
 */
const FIXTURE = join(__dirname, "..", "..", "..", "fixtures", "contract", "replay-regions.json");

type Fate = "served" | "live" | "inside_served" | "not_replayed";

interface RegionSpan {
  spanId: string;
  parentSpanId: string | null;
  name: string;
  kind: SpanKind;
  sequence: number | null;
  replay?: "cache" | "rerun";
  fate?: Fate;
}

interface RegionCase {
  name: string;
  from: string | null;
  code?: string;
  cassette?: 409;
  refused?: string;
  webSkips?: string;
  spans: RegionSpan[];
}

const cases = (JSON.parse(readFileSync(FIXTURE, "utf8")) as { cases: RegionCase[] }).cases;

/** The case's trace as a cassette file holds it; the attributes are every span's. */
function cassetteOf({ spans }: RegionCase, attributes: Record<string, string> = {}): Cassette {
  const times = { startTime: "2026-01-01T00:00:00.000Z", endTime: "2026-01-01T00:00:01.000Z" };
  return validateCassette({
    format: "reincarn8.cassette",
    version: 1,
    exportedAt: "2026-01-01T00:00:02.000Z",
    trace: { traceId: "c".repeat(32), name: "trace", status: "ok", ...times },
    spans: spans.map(({ spanId, parentSpanId, name, kind, sequence }) => ({
      spanId,
      parentSpanId,
      name,
      kind,
      sequence,
      status: "ok",
      ...times,
      output: null,
      attributes,
    })),
  });
}

function sessionOf(cassette: Cassette, { from }: RegionCase): ReplaySession {
  return new ReplaySession(cassette, from ?? undefined, { liveTools: "all", onDivergence: "error", captureContent: true });
}

/** Makes the recorded calls again, in the order they started, as a run that changed nothing would. */
function fatesOf(regionCase: RegionCase): Record<string, Fate> {
  const session = sessionOf(cassetteOf(regionCase), regionCase);
  const replays = new Map<string, SpanReplay>();
  const fates: Record<string, Fate> = {};
  for (const { spanId, parentSpanId, name, kind, replay } of regionCase.spans) {
    const above = parentSpanId === null ? undefined : fates[parentSpanId];
    if (above === "served" || above === "inside_served") {
      fates[spanId] = "inside_served";
      continue;
    }
    // No call leads to an orphan, and the replayed function starts one trace.
    if (parentSpanId === null ? replays.size > 0 : above !== "live") {
      fates[spanId] = "not_replayed";
      continue;
    }
    const parent = parentSpanId === null ? undefined : replays.get(parentSpanId);
    const call = { name, kind, input: undefined, replay, canServe: true };
    const made = session.attach(spanId, parentSpanId ?? undefined, call, parent, { setSdkAttribute: () => undefined });
    assert.equal(made.source?.span.spanId, spanId);
    assert.notEqual(made.action, "throw");
    replays.set(spanId, made);
    fates[spanId] = made.action === "serve" ? "served" : "live";
  }
  const result = session.finish({ ok: true, value: null }, "0".repeat(32));
  // A recorded call the walk did not make would be a missing_call.
  assert.deepEqual(result.divergences, []);
  assert.equal(result.reachedReplayPoint, regionCase.from === null ? null : true);
  return fates;
}

/** The spans the session checks before the run: with no output usable, it names each it would have served. */
function neededOf(regionCase: RegionCase): readonly string[] {
  try {
    sessionOf(cassetteOf(regionCase, { "reincarn8.output.source": "set_output" }), regionCase);
  } catch (error) {
    assert.ok(error instanceof ReplaySetupError);
    assert.equal(error.code, "not_replayable");
    return error.spanIds;
  }
  return [];
}

describe("fixtures/contract/replay-regions.json", () => {
  for (const regionCase of cases) {
    const { name, code, cassette, refused, spans } = regionCase;
    if (refused !== undefined) {
      test(`refused: ${name}`, () => {
        // Where the server gives no cassette, this is the file's own check.
        const expected = cassette === 409 ? "invalid_cassette" : code;
        assert.throws(
          () => sessionOf(cassetteOf(regionCase), regionCase),
          (error) => error instanceof ReplaySetupError && error.code === expected,
        );
      });
      continue;
    }
    test(name, () => {
      assert.deepEqual(fatesOf(regionCase), Object.fromEntries(spans.map(({ spanId, fate }) => [spanId, fate])));
      // The check before the run does not know the options the calls will have.
      if (spans.every(({ replay }) => replay === undefined)) {
        const served = spans.filter(({ fate }) => fate === "served").map(({ spanId }) => spanId);
        assert.deepEqual(neededOf(regionCase), served);
      }
    });
  }

  test("each case has a name of its own, its spans in order, and a fate for each unless it is refused", () => {
    assert.equal(new Set(cases.map(({ name }) => name)).size, cases.length);
    for (const { name, refused, spans } of cases) {
      const ids = spans.map(({ spanId }) => spanId);
      assert.deepEqual(ids, [...ids].sort(), name);
      assert.ok(spans.every(({ fate }) => (fate === undefined) === (refused !== undefined)), name);
    }
  });
});
