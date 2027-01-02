import assert from "node:assert/strict";
import test from "node:test";

import { createReincarn8 } from "../src/index";
import { STARTING_BUDGET_MS } from "../src/post";
import type { Score } from "../src/types";
import { settle } from "./helpers/fake-clock";
import { reply } from "./helpers/fake-fetch";
import { createTestTrace } from "./helpers/test-trace";

const RUN = "4bf92f3577b34da6a3ce929d0e0e4736";
const SCORES_URL = `http://reincarn8.test/v1/traces/${RUN}/scores`;

test("score() sends the run's spans, then the score, with the key", async () => {
  const { at, transport, problems } = createTestTrace();
  let run = "";
  await at.trace("refund agent", (span) => {
    run = span.traceId;
  });

  assert.equal(await at.score(run, { name: "right-amount", good: false, value: 0.2, note: "Refunded 20 of 40" }), true);

  const [spans, score] = transport.requests;
  assert.equal(transport.requests.length, 2);
  assert.equal(spans?.url, "http://reincarn8.test/v1/spans");
  assert.equal(score?.url, `http://reincarn8.test/v1/traces/${run}/scores`);
  assert.equal(score?.headers.Authorization, "Bearer at_test_key");
  assert.equal(score?.headers["Content-Type"], "application/json");
  assert.match(score?.headers["User-Agent"] ?? "", /^reincarn8-sdk-js\//);
  assert.equal(score?.text, '{"name":"right-amount","good":false,"value":0.2,"note":"Refunded 20 of 40"}');
  assert.deepEqual(problems, []);
});

test("a run that was sent earlier is scored without sending anything else, also after shutdown()", async () => {
  const { at, transport } = createTestTrace();
  await at.shutdown();
  assert.equal(await at.score(RUN, { name: "tone", good: true }), true);
  assert.deepEqual(
    transport.requests.map(({ url, text }) => [url, text]),
    [[SCORES_URL, '{"name":"tone","good":true}']],
  );
});

test("the mask is applied to the note, and only to it", async () => {
  const paths: string[][] = [];
  const mask = (text: string, path: readonly string[]) => {
    paths.push([...path]);
    return text.replace("ana@example.com", "[masked]");
  };
  const { at, transport } = createTestTrace({ mask });
  await at.score(RUN, { name: "ana@example.com", good: false, note: "Mailed ana@example.com twice" });
  assert.equal(transport.requests[0]?.text, '{"name":"ana@example.com","good":false,"note":"Mailed [masked] twice"}');
  assert.deepEqual(paths, [["note"]]);
});

test("what the server refuses is reported in its words, and resolves to false", async () => {
  const { at, transport, problems } = createTestTrace();
  transport.thenReply(reply(400, '{"error":{"message":"name must be at most 80 characters"}}'));
  assert.equal(await at.score(RUN, { name: "x".repeat(81), good: true }), false);
  assert.equal(transport.requests.length, 1);
  assert.deepEqual(
    problems.map(({ type }) => type),
    ["score_failed"],
  );
  assert.match(problems[0]?.message ?? "", new RegExp(`run ${RUN}: HTTP 400: .*at most 80 characters`));
});

test("a run the server does not have, a wrong key: each says what to do", async () => {
  const { at, transport, problems } = createTestTrace();
  transport.thenReply(reply(404, "{}"), reply(401));
  assert.equal(await at.score(RUN, { name: "tone", good: true }), false);
  assert.equal(await at.score(RUN, { name: "tone", good: true }), false);
  assert.equal(transport.requests.length, 2);
  assert.match(problems[0]?.message ?? "", /no such run \(404\)\. Score it once it has ended/);
  assert.match(problems[1]?.message ?? "", /rejected the API key \(401\); check REINCARN8_API_KEY/);
});

test("an answer that got lost is tried again: three times, and no longer", async () => {
  const { at, transport, clock, problems } = createTestTrace();
  transport.fallback = new Error("socket hang up");
  const scored = at.score(RUN, { name: "tone", good: true });
  await settle();
  // Whoever asked waits for it, so the wait keeps the process alive.
  assert.equal(clock.allUnrefed(), false);
  await clock.advance(60_000);
  assert.equal(await scored, false);
  assert.equal(transport.requests.length, 3);
  assert.match(problems[0]?.message ?? "", /Error: socket hang up, after 3 attempts$/);
});

test("a server that is starting is waited for, and a report says so", async () => {
  const { at, transport, clock, problems } = createTestTrace();
  transport.thenReply(...Array.from({ length: 6 }, () => reply(502)));
  const scored = at.score(RUN, { name: "tone", good: true });
  await settle();
  await clock.advance(STARTING_BUDGET_MS);
  assert.equal(await scored, true);
  assert.equal(transport.requests.length, 7);
  assert.deepEqual(
    problems.map(({ type }) => type),
    ["server_unavailable"],
  );
  assert.match(problems[0]?.message ?? "", /answered HTTP 502.*Scoring the run is tried again for up to 60 s$/);
});

test("score() never rejects: a score that is no score, a fetch that throws", async () => {
  const { at, problems, transport } = createTestTrace();
  const circular: Record<string, unknown> = { name: "tone", good: true };
  circular.value = circular;
  for (const score of [undefined, null, circular, { name: "tone", good: true, value: 1n }]) {
    assert.equal(await at.score(RUN, score as unknown as Score), false);
  }
  assert.equal(transport.requests.length, 0);
  assert.ok(problems.every(({ type, message }) => type === "score_failed" && /written as JSON$/.test(message)));
  assert.equal(problems.length, 4);
});

test("where nothing is recorded there is nothing to score: false, with the reason once", async () => {
  const problems: string[] = [];
  const off = createReincarn8({ enabled: false, logger: ({ type }) => problems.push(type) });
  let run = "";
  await off.trace("agent", (span) => {
    run = span.traceId;
  });
  assert.equal(await off.score(run, { name: "tone", good: true }), false);
  assert.equal(await off.score(run, { name: "tone", good: true }), false);
  assert.deepEqual(problems, ["disabled"]);

  // A run of an active client that was not recorded: the zero id of a handle after shutdown().
  const { at, transport } = createTestTrace();
  assert.equal(await at.score("0".repeat(32), { name: "tone", good: true }), false);
  assert.equal(transport.requests.length, 0);
});
