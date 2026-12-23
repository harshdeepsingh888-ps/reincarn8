import assert from "node:assert/strict";
import { test } from "node:test";

import { failurePoint } from "../src/replay/failure-point";
import { defaultCandidates, replayableSpans, toolCallsOf } from "../src/replay/find-break";
import { missingCallMessage } from "../src/replay/messages";
import { missingCall, siblingPositions, type SourceNode } from "../src/replay/session";
import type { Cassette, CassetteSpan, ReplayStep } from "../src/replay/types";
import type { Reincarn8 } from "../src/types";
import { toCassette } from "./helpers/cassette";
import { STRICT_PERF, scaling } from "./helpers/scaling";
import { createTestTrace } from "./helpers/test-trace";

/*
 * Large recordings. Three passes were quadratic and are now linear; the
 * old algorithms are kept below, as they were, and must agree with the new
 * ones on generated trees:
 * - the missing-call message at the end of a replay (session.ts), which
 *   filtered and sorted a node's siblings for every missed call;
 * - findBreak's default candidates and top-level tool calls
 *   (find-break.ts), which walked every span's ancestors.
 * Then how they grow (helpers/scaling.ts): a replay that diverges at step
 * 3, at 2,500 and 10,000 steps (at most 10× slower at 4×), and a
 * recording's candidates at 3,000 and 24,000 deep (at most 40× at 8×).
 * With REINCARN8_PERF=1, on a quiet machine, also the absolute bounds: 1 s
 * at 10,000 steps and 200 ms at 3,000 deep.
 */

/** A small, seeded generator, so a failure names the seed that made it. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KINDS = ["llm", "tool", "retrieval", "agent", "function"] as const;
const id = (n: number) => n.toString(16).padStart(16, "0");
const time = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();

/**
 * Random spans: each under an earlier one or a root, kinds and names from
 * small sets so groups have several members, some failed, sequences
 * shuffled relative to creation so the sort matters.
 */
function randomSpans(seed: number, roots = 1): CassetteSpan[] {
  const next = random(seed);
  const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)] as T;
  const count = 2 + Math.floor(next() * 60);
  const spans: CassetteSpan[] = [];
  for (let index = 0; index < count; index += 1) {
    const parent = index < roots ? null : (spans[Math.floor(next() * spans.length)] as CassetteSpan).spanId;
    const start = index * 10 + Math.floor(next() * 5);
    const failed = next() < 0.3;
    spans.push({
      spanId: id(index + 1),
      parentSpanId: parent,
      sequence: index,
      name: pick(["chat", "search", "read"]),
      kind: pick(KINDS),
      status: failed ? "error" : "ok",
      startTime: time(start),
      endTime: time(start + 1 + Math.floor(next() * 30)),
      ...(failed ? { error: { type: "Error", message: "boom" } } : {}),
    } as unknown as CassetteSpan);
  }
  return spans;
}

/** Source nodes as ReplaySession builds them: spans by sequence, children appended in that order, grouped by kind and name. */
function buildNodes(spans: readonly CassetteSpan[]): SourceNode[] {
  const ordered = [...spans].sort((a, b) => a.sequence - b.sequence);
  const byId = new Map<string, SourceNode>();
  const nodes: SourceNode[] = [];
  for (const span of ordered) {
    const parent = span.parentSpanId === null ? undefined : byId.get(span.parentSpanId);
    const node: SourceNode = { span, parent, children: [], groups: new Map(), consumed: false, ran: false, hash: undefined };
    byId.set(span.spanId, node);
    nodes.push(node);
    if (parent !== undefined) {
      parent.children.push(node);
      const key = `${span.kind}\u0000${span.name}`;
      const group = parent.groups.get(key) ?? { nodes: [], next: 0, byHash: undefined };
      group.nodes.push(node);
      parent.groups.set(key, group);
    }
  }
  return nodes;
}

// ---- The old missing-call message (session.ts), verbatim but for its name. ----
function oldMissingCall(node: SourceNode, nodes: readonly SourceNode[]): string {
  const { kind, name, spanId } = node.span;
  const siblings = (node.parent?.children ?? nodes.filter((other) => other.parent === undefined))
    .filter((other) => other.span.kind === kind && other.span.name === name)
    .sort((a, b) => a.span.sequence - b.span.sequence);
  const index = siblings.indexOf(node);
  const retry = index >= 1 && siblings[index - 1]?.span.status === "error";
  return missingCallMessage(kind, name, spanId, Math.max(index, 0) + 1, retry);
}

test("on 500 generated trees, every node's missing-call message equals the old algorithm's", () => {
  for (let seed = 1; seed <= 500; seed += 1) {
    const nodes = buildNodes(randomSpans(seed, 1 + (seed % 3)));
    const positions = siblingPositions(nodes);
    for (const node of nodes) {
      assert.equal(missingCall(node, positions), oldMissingCall(node, nodes), `seed ${seed}, ${node.span.spanId}`);
    }
  }
});

// ---- The old findBreak ancestor checks (find-break.ts), verbatim but for their names. ----
const SERVED = new Set(["llm", "tool", "retrieval"]);
const DEFAULT = new Set(["llm", "tool"]);

function oldInsideServed(span: CassetteSpan, byId: ReadonlyMap<string, CassetteSpan>): boolean {
  const seen = new Set<string>();
  for (let parent = span.parentSpanId; parent !== null && !seen.has(parent); ) {
    seen.add(parent);
    const ancestor = byId.get(parent);
    if (ancestor === undefined) {
      return false;
    }
    if (SERVED.has(ancestor.kind)) {
      return true;
    }
    parent = ancestor.parentSpanId;
  }
  return false;
}

function oldReachable(span: CassetteSpan, byId: ReadonlyMap<string, CassetteSpan>): CassetteSpan {
  let outermost = span;
  const seen = new Set<string>();
  for (let parent = span.parentSpanId; parent !== null && !seen.has(parent); ) {
    seen.add(parent);
    const ancestor = byId.get(parent);
    if (ancestor === undefined) {
      break;
    }
    if (SERVED.has(ancestor.kind)) {
      outermost = ancestor;
    }
    parent = ancestor.parentSpanId;
  }
  return outermost;
}

function oldIsInside(span: CassetteSpan, ancestor: CassetteSpan, byId: ReadonlyMap<string, CassetteSpan>): boolean {
  const seen = new Set<string>();
  for (let parent = span.parentSpanId; parent !== null && !seen.has(parent); ) {
    if (parent === ancestor.spanId) {
      return true;
    }
    seen.add(parent);
    parent = byId.get(parent)?.parentSpanId ?? null;
  }
  return false;
}

function oldDefaultCandidates(
  spans: readonly CassetteSpan[],
  byId: ReadonlyMap<string, CassetteSpan>,
): { candidates: CassetteSpan[]; fullReplay: string | undefined } {
  const point = failurePoint(spans);
  const failure = point === undefined ? undefined : oldReachable(point, byId);
  const candidates = spans.filter(
    (span) =>
      !oldInsideServed(span, byId) &&
      DEFAULT.has(span.kind) &&
      (failure === undefined || span.sequence <= failure.sequence || oldIsInside(span, failure, byId)),
  );
  if (failure === undefined || SERVED.has(failure.kind)) {
    return { candidates, fullReplay: undefined };
  }
  candidates.push(failure);
  const madeCalls = spans.some((span) => SERVED.has(span.kind) && oldIsInside(span, failure, byId));
  return { candidates, fullReplay: madeCalls ? failure.spanId : undefined };
}

function oldToolCallsOf(steps: readonly ReplayStep[]): string[] {
  const ran = steps.filter((replayed) => replayed.mode !== "blocked");
  const byId = new Map(ran.map((replayed) => [replayed.spanId, replayed]));
  return ran
    .filter((replayed) => {
      if (replayed.kind !== "tool") {
        return false;
      }
      const seen = new Set<string>();
      for (let parent = replayed.parentSpanId; parent !== null && !seen.has(parent); ) {
        seen.add(parent);
        const ancestor = byId.get(parent);
        if (ancestor === undefined) {
          break;
        }
        if (SERVED.has(ancestor.kind)) {
          return false;
        }
        parent = ancestor.parentSpanId;
      }
      return true;
    })
    .map((replayed) => replayed.name);
}

const asCassette = (spans: readonly CassetteSpan[]) => ({ spans }) as unknown as Cassette;

test("on 500 generated recordings, findBreak's candidates and top-level tool calls equal the old algorithm's", () => {
  const ids = (result: { candidates: CassetteSpan[]; fullReplay: string | undefined }) => ({
    candidates: result.candidates.map((span) => span.spanId),
    fullReplay: result.fullReplay,
  });
  for (let seed = 1; seed <= 500; seed += 1) {
    const spans = replayableSpans(asCassette(randomSpans(seed)));
    const byId = new Map(spans.map((span) => [span.spanId, span]));
    assert.deepEqual(ids(defaultCandidates(spans)), ids(oldDefaultCandidates(spans, byId)), `seed ${seed}`);

    // Replay steps: the same tree, some blocked (left out of the walk), some parents missing.
    const next = random(seed * 7919);
    const steps = spans.map(
      (span) =>
        ({
          spanId: span.spanId,
          parentSpanId: next() < 0.1 ? id(99_999) : span.parentSpanId,
          name: span.name,
          kind: span.kind,
          mode: next() < 0.2 ? "blocked" : "cached",
        }) as unknown as ReplayStep,
    );
    assert.deepEqual(toolCallsOf(steps), oldToolCallsOf(steps), `seed ${seed}`);
  }
});

/** One chain of `n` spans, each failed with the one below: the failure point is the deepest. */
function deepChain(n: number): CassetteSpan[] {
  const spans: CassetteSpan[] = [];
  for (let index = 0; index < n; index += 1) {
    spans.push({
      spanId: id(index + 1),
      parentSpanId: index === 0 ? null : id(index),
      sequence: index,
      name: index % 2 === 0 ? "step" : "lookup",
      kind: index % 2 === 0 ? "agent" : "function",
      // Each level failed with the one below: the failure point is the deepest.
      status: "error",
      startTime: time(index),
      endTime: time(4 * n - index),
      error: { type: "Error", message: "boom" },
    } as unknown as CassetteSpan);
  }
  return spans;
}

test(`a deep recording's findBreak candidates grow linearly with its depth${STRICT_PERF ? ", 3,000 deep in under 200 ms" : ""}`, async (t) => {
  const chains = new Map([3000, 24_000].map((n) => [n, asCassette(deepChain(n))]));
  const candidates = (n: number) => defaultCandidates(replayableSpans(chains.get(n) as Cassette));
  assert.equal(candidates(24_000).candidates.at(-1)?.spanId, id(24_000));

  // Fast at 3,000 deep (about a millisecond on a quiet machine): 8× the
  // depth, so a pause in one timing does not decide it. The current code
  // measured 15 to 23 at 8× on a loaded PC (each step is linear, but maps of
  // 24,000 spans outgrow the caches), the old quadratic code 154: limit 40.
  const measured = await scaling(3000, candidates, { factor: 8, limit: 40 });
  t.diagnostic(measured.text);
  assert.ok(measured.linear, measured.text);
  if (STRICT_PERF) {
    assert.ok(measured.small < 200, measured.text);
  }
});

/** A flat agent of `n` lookup tools; `changed` gives the step whose input differs. */
function lookupAgent(at: Reincarn8, n: number, changed = -1) {
  const lookup = at.wrap((key: string) => `value ${key}`, { name: "lookup", kind: "tool" });
  return () =>
    at.trace("agent", async () => {
      for (let index = 0; index < n; index += 1) {
        await lookup(index === changed ? "changed" : `key ${index}`);
      }
      return "done";
    });
}

async function recordLookups(n: number): Promise<Cassette> {
  const recording = createTestTrace({ maxQueueSize: 4 * n });
  await lookupAgent(recording.at, n)();
  return toCassette(await recording.sent());
}

test(`a replay that diverges at step 3 grows linearly with the recording, every missed call reported${STRICT_PERF ? "; 10,000 steps in under 1 s" : ""}`, async (t) => {
  const steps = 10_000;
  const cassettes = new Map<number, Cassette>();
  for (const n of [steps / 4, steps]) {
    cassettes.set(n, await recordLookups(n));
  }
  const replay = async (n: number) => {
    const { at } = createTestTrace({ maxQueueSize: 5 * n });
    return at.replay({ cassette: cassettes.get(n) as Cassette }, lookupAgent(at, n, 2));
  };
  const cassette = cassettes.get(steps) as Cassette;
  const lookups = cassette.spans.filter((span) => span.name === "lookup");
  assert.equal(lookups.length, steps);

  const result = await replay(steps);

  assert.equal(result.outcome.ok, false);
  const missing = result.divergences.filter((divergence) => divergence.kind === "missing_call");
  // Steps 1 and 2 were served, step 3 diverged; every later one was never made.
  assert.equal(missing.length, steps - 3);
  assert.equal(missing.at(-1)?.sourceSpanId, lookups.at(-1)?.spanId);
  assert.match(missing.at(-1)?.message ?? "", /\(10000th\)|10000/);

  const measured = await scaling(steps / 4, replay);
  t.diagnostic(measured.text);
  assert.ok(measured.linear, measured.text);
  if (STRICT_PERF) {
    assert.ok(measured.large < 1000, measured.text);
  }
});
