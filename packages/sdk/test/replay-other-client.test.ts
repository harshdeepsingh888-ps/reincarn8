import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { noOwnSpanMessage, nothingRecordedMessage, otherClientMessage } from "../src/replay/messages";
import type { Cassette } from "../src/replay/types";
import { cassetteTest } from "../src/testing";
import { createReincarn8With } from "../src/tracer";
import type { Reincarn8 } from "../src/types";

/**
 * A replay run by one Reincarn8 client while the agent is traced with
 * another (#77), as python/tests/test_replay_other_client.py. Each client
 * sees only its own replay, so an agent traced with its module's client and
 * replayed by a new one makes every call live. The replaying client says so:
 * a warning at the first span another client opens, and, if the replay
 * diverges, an other_client divergence first, which names the fix.
 */

const dir = mkdtempSync(path.join(tmpdir(), "reincarn8-other-client-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** A disabled client whose problems land in `problems`. */
function client(problems: string[] = []): Reincarn8 {
  return createReincarn8With(
    { enabled: false, logger: (problem) => problems.push(`${problem.type}: ${problem.message}`) },
    { env: {}, onBeforeExit: () => () => {} },
  );
}

/** A weather agent traced with `r8`: a trace with one tool call. */
function makeAgent(r8: Reincarn8): () => Promise<string> {
  const getWeather = r8.wrap((city: string) => ({ city, sky: "rain" }), { name: "get_weather", kind: "tool" });
  return () => r8.trace("weather-agent", () => getWeather("Oslo").sky);
}

async function record(r8: Reincarn8, fn: () => unknown): Promise<Cassette> {
  const result = await r8.record(fn);
  return result.cassette;
}

const warnings = (problems: string[]) => problems.filter((each) => each.startsWith("other_client: "));

test("a replay by another client than the agent's says so first", async () => {
  const agentsR8 = client();
  const agent = makeAgent(agentsR8);
  const cassette = await record(agentsR8, agent);
  const problems: string[] = [];

  const result = await client(problems).replay({ cassette }, agent);

  assert.deepEqual(result.calls, { cached: 0, live: 0, blocked: 0 });
  assert.equal(result.divergences[0]?.kind, "other_client");
  assert.ok(result.divergences.some((d) => d.kind === "missing_call"));
  // The agent's client is disabled, so each of its calls is a root span: the trace, then the tool.
  assert.equal(result.divergences[0]?.message, otherClientMessage("agent", "weather-agent", 1));
  assert.equal(warnings(problems).length, 1);
});

test("the agent's own client replays with no warning", async () => {
  const problems: string[] = [];
  const r8 = client(problems);
  const agent = makeAgent(r8);
  const cassette = await record(r8, agent);

  const result = await r8.replay({ cassette }, agent);

  assert.deepEqual(result.divergences, []);
  assert.equal(result.calls.cached, 1);
  assert.deepEqual(warnings(problems), []);
});

test("a second client used on purpose leaves a matching replay clean", async () => {
  const problems: string[] = [];
  const r8 = client(problems);
  const audit = client().wrap((_event: string) => null, { name: "audit", kind: "tool" });
  const inner = makeAgent(r8);
  const agent = async () => {
    audit("start"); // Another project's client: its call runs live, and the replay is not about it.
    return inner();
  };
  const cassette = await record(r8, agent);

  const result = await r8.replay({ cassette }, agent);

  assert.deepEqual(result.divergences, []);
  assert.equal(warnings(problems).length, 1);
});

test("a function that opens no span gets the hint", async () => {
  const r8 = client();
  const cassette = await record(r8, makeAgent(r8));

  const result = await r8.replay({ cassette }, () => "rain");

  assert.deepEqual(
    result.divergences.map((d) => d.kind),
    ["other_client", "missing_call"],
  );
  assert.equal(result.divergences[0]?.message, noOwnSpanMessage());
  assert.equal(result.divergences[0]?.sourceSpanId, cassette.spans[0]?.spanId);
});

test("nested replays restore the outer one", async () => {
  const outerR8 = client();
  const innerR8 = client();
  const outerCassette = await record(outerR8, makeAgent(outerR8));
  const innerAgent = makeAgent(innerR8);
  const innerCassette = await record(innerR8, innerAgent);
  const stray = client().wrap(() => null, { name: "stray", kind: "tool" });
  let innerDivergences: unknown[] = ["unset"];

  const result = await outerR8.replay({ cassette: outerCassette }, async () => {
    innerDivergences = (await innerR8.replay({ cassette: innerCassette }, innerAgent)).divergences;
    stray(); // After the inner replay: the outer one is in progress again.
  });

  assert.deepEqual(innerDivergences, []); // The inner client's own spans are not another client's to it.
  assert.equal(result.divergences[0]?.message, otherClientMessage("tool", "stray", 0));
});

test("a throw inside fn leaves no replay in progress", async () => {
  const r8 = client();
  const cassette = await record(r8, makeAgent(r8));
  const problems: string[] = [];
  const later = client(problems).wrap(() => null, { name: "later", kind: "tool" });

  const result = await r8.replay({ cassette }, () => {
    throw new Error("boom");
  });
  later(); // No replay runs now: nothing to warn about.

  assert.equal(result.outcome.ok, false);
  assert.deepEqual(warnings(problems), []);
});

test("concurrent async calls carry the replay to another client's spans", async () => {
  const agentsR8 = client();
  const getWeather = agentsR8.wrap(async (city: string) => `rain in ${city}`, { name: "get_weather", kind: "tool" });
  const replayer = client();
  const cassette = await record(replayer, makeAgent(replayer));

  const result = await replayer.replay({ cassette }, async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    return Promise.all([getWeather("Oslo"), getWeather("Bergen")]);
  });

  assert.equal(result.divergences[0]?.message, otherClientMessage("tool", "get_weather", 1));
});

test("recording through another client fails with the hint and writes no cassette", async () => {
  const agent = makeAgent(client());
  const file = path.join(dir, "empty", "weather.cassette.json");

  await assert.rejects(
    cassetteTest({ reincarn8: client(), cassette: file, run: agent, record: "all" }),
    (error: Error) => error.message.includes(nothingRecordedMessage()),
  );
  assert.equal(existsSync(file), false);
});

test("a cassette test replayed through another client fails with the fix, without the re-record hint", async () => {
  const agentsR8 = client();
  const agent = makeAgent(agentsR8);
  const file = path.join(dir, "other", "weather.cassette.json");
  await cassetteTest({ reincarn8: agentsR8, cassette: file, run: agent, record: "all" });

  await assert.rejects(cassetteTest({ reincarn8: client(), cassette: file, run: agent, record: "none" }), (error: Error) => {
    assert.ok(error.message.includes(otherClientMessage("agent", "weather-agent", 1)));
    assert.ok(!error.message.includes("record the cassette again"));
    return true;
  });
});

test("a cassette test that diverges otherwise keeps the re-record hint", async () => {
  const r8 = client();
  const file = path.join(dir, "kept", "weather.cassette.json");
  await cassetteTest({ reincarn8: r8, cassette: file, run: makeAgent(r8), record: "all" });
  const other = r8.wrap(() => null, { name: "other", kind: "tool" });

  await assert.rejects(cassetteTest({ reincarn8: r8, cassette: file, run: () => other(), record: "none" }), (error: Error) => {
    assert.ok(!error.message.includes("other_client"));
    assert.ok(error.message.includes("record the cassette again"));
    return true;
  });
});
