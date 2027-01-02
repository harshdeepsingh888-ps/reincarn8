import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test, type TestContext } from "node:test";

import { createAlertChecks } from "../src/modules/alerts/alert-checks";
import { MAX_ALERTS, type ListedAlert } from "../src/modules/alerts/alerts.service";
import { createWebhooks } from "../src/modules/alerts/webhooks";
import { fieldsOf, start, TEST_DATABASE_URL, type Browser, type Harness } from "./helpers/account-server";

/** Messages when runs fail or cost too much, on PostgreSQL. */

const SLACK = "https://hooks.slack.com/services/T0AB/B0CD/x1Y2z3";
const FORM = { metric: "failed", atLeast: "2", per: "hour", agent: "", webhookUrl: SLACK };
const MINUTE = 60_000;

interface Site extends Harness {
  asha: Browser;
  workspace: string;
  projectId: string;
  /** A run that ended so many minutes ago; its id. */
  record: (minutesAgo: number, more?: object) => Promise<string>;
  /** As a check in code does. */
  score: (traceId: string, good: boolean, name?: string) => Promise<void>;
  make: (more?: object) => Promise<ListedAlert>;
  alerts: () => Promise<ListedAlert[]>;
  /** What the chat got since the last time. */
  got: () => string[];
}

async function site(t: TestContext): Promise<Site> {
  const harness = await start(t);
  const asha = await harness.owner();
  const workspace = await asha.workspace();
  const { project } = (await asha.send("POST", `${workspace}/projects`, { name: "bot" })).body as unknown as { project: { id: string } };
  const { key } = (await asha.send("POST", `/api/projects/${project.id}/keys`, { name: "ci" })).body as unknown as { key: string };
  return {
    ...harness,
    asha,
    workspace,
    projectId: project.id,
    record: async (minutesAgo, more = {}) => {
      const traceId = randomBytes(16).toString("hex");
      const end = Date.now() - minutesAgo * MINUTE;
      const span = {
        traceId,
        spanId: "0".repeat(15) + "1",
        name: "support agent",
        kind: "agent",
        status: "error",
        error: { type: "Error", message: "no" },
        startTime: new Date(end - 1000).toISOString(),
        endTime: new Date(end).toISOString(),
        ...more,
      };
      const { status, body } = await harness.browser().send("POST", "/v1/spans", { spans: [span] }, { authorization: `Bearer ${key}` });
      assert.equal(status, 200, JSON.stringify(body));
      return traceId;
    },
    score: async (traceId, good, name = "right city") => {
      const { status, body } = await harness.browser().send("POST", `/v1/traces/${traceId}/scores`, { name, good }, { authorization: `Bearer ${key}` });
      assert.equal(status, 200, JSON.stringify(body));
    },
    make: async (more) => {
      const made = await asha.send("POST", `/api/projects/${project.id}/alerts`, { ...FORM, ...more }, { origin: harness.url });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      return made.body.alert as ListedAlert;
    },
    alerts: async () => (await asha.send("GET", `${workspace}/alerts`)).body.alerts as ListedAlert[],
    got: () => harness.chats.sent.splice(0).map(({ body }) => String(body.text ?? body.content)),
  };
}

const OK = { status: "ok", error: null };

describe("alerts, on PostgreSQL", { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set: skipping the PostgreSQL tests of alerts" : false }, () => {
  test("one message once enough runs failed, with a link to the last one, and no second about the same hour", async (t) => {
    const { url, record, make, alerts, got, alertChecks } = await site(t);
    const alert = await make();
    assert.deepEqual(got(), ["Reincarn8 will write here when 2 or more runs fail in an hour, in the project bot. At most one message an hour."]);
    assert.deepEqual(
      { ...alert, id: "", projectId: "", createdAt: "" },
      { id: "", projectId: "", project: "bot", metric: "failed", atLeast: 2, per: "hour", agent: null, sendsTo: "Slack", createdAt: "", lastSentAt: null, problem: null },
    );

    // Too long ago, or not failed; and one that began long before the hour did.
    await record(61);
    await record(5, OK);
    await record(10, { startTime: new Date(Date.now() - 300 * MINUTE).toISOString() });
    await alertChecks.check();
    assert.deepEqual(got(), []);

    const last = await record(1);
    await alertChecks.check();
    assert.deepEqual(got(), [`Reincarn8: 2 runs failed in the last hour, in the project bot. The last one:\n${url}/traces/${last}`]);
    assert.notEqual((await alerts())[0]?.lastSentAt, null);

    await record(0);
    await alertChecks.check();
    assert.deepEqual(got(), []);
  });

  test("an hour later it can send again, and only if it is reached by then", async (t) => {
    const { pool, chats, record, make, got } = await site(t);
    await make();
    await record(0);
    await record(0);
    got();
    const checkIn = async (minutes: number) => {
      const checks = createAlertChecks({ pool, webhooks: createWebhooks({ fetchImpl: chats.fetch }), now: () => new Date(Date.now() + minutes * MINUTE) });
      const { rows } = await pool.query<{ id: string }>("SELECT id FROM projects");
      rows.forEach(({ id }) => checks.noticed(id));
      await checks.check();
      checks.stop();
      return got().length;
    };
    assert.deepEqual([await checkIn(1), await checkIn(30), await checkIn(62)], [1, 0, 0]);
    // These end within the hour before minute 62.
    await record(-10);
    await record(-20);
    assert.deepEqual([await checkIn(62), await checkIn(63)], [1, 0]);
  });

  test("two servers that check at once send one message", async (t) => {
    const { pool, chats, record, make, got, projectId } = await site(t);
    await make({ atLeast: "1" });
    await record(0);
    got();
    const servers = [1, 2, 3].map(() => createAlertChecks({ pool, webhooks: createWebhooks({ fetchImpl: chats.fetch }) }));
    servers.forEach((server) => server.noticed(projectId));
    await Promise.all(servers.map((server) => server.check()));
    servers.forEach((server) => server.stop());
    assert.equal(got().length, 1);
  });

  test("of one agent, of a share, and of the cost of a day; replays count in none", async (t) => {
    const { url, record, make, got, alertChecks } = await site(t);
    await make({ atLeast: "1", agent: "trip planner" });
    await make({ metric: "failedShare", atLeast: "10" });
    await make({ metric: "cost", per: "day", atLeast: "0.5" });
    got();
    const source = await record(300, { ...OK, costUsd: 0.2 });
    for (let run = 0; run < 8; run += 1) {
      await record(2, OK);
    }
    await record(1);
    await record(1, { attributes: { "reincarn8.replay.source_trace_id": source, "reincarn8.replay.from_span_id": "0".repeat(15) + "1" }, costUsd: 9 });
    await alertChecks.check();
    // Nine runs in the hour are too few for a share.
    assert.deepEqual(got(), []);
    const dear = await record(120, { ...OK, costUsd: 0.31 });
    const failed = await record(0, { name: "trip planner" });
    await alertChecks.check();
    assert.deepEqual(got().sort(), [
      `Reincarn8: 1 run of trip planner failed in the last hour, in the project bot. The last one:\n${url}/traces/${failed}`,
      `Reincarn8: 20% of the runs failed in the last hour, in the project bot. That is 2 of 10. The last one:\n${url}/traces/${failed}`,
      `Reincarn8: The runs cost $0.51 in the last day, in the project bot. The one that cost most:\n${url}/traces/${dear}`,
    ]);
  });

  test("runs scored bad: by when that was said, not by when they ran, and each run once", async (t) => {
    const { url, pool, chats, asha, projectId, record, score, make, got } = await site(t);
    await make({ metric: "bad", atLeast: "2" });
    await make({ metric: "bad", atLeast: "1", agent: "trip planner" });
    assert.match(got()[0] ?? "", /^Reincarn8 will write here when 2 or more runs are scored bad in an hour, in the project bot\./);
    const checkIn = async (minutes: number) => {
      const checks = createAlertChecks({ pool, webhooks: createWebhooks({ fetchImpl: chats.fetch }), now: () => new Date(Date.now() + minutes * MINUTE) });
      checks.noticed(projectId);
      await checks.check();
      checks.stop();
      return got();
    };
    const say = async (traceId: string, good: boolean) =>
      assert.equal((await asha.send("PUT", `/api/projects/${projectId}/traces/${traceId}/review`, { good })).status, 200);

    // It ran two days ago. A failed run is not a bad one, and a replay or a good one counts in neither.
    const old = await record(2 * 24 * 60, OK);
    await record(1);
    const replay = await record(1, { ...OK, attributes: { "reincarn8.replay.source_trace_id": old, "reincarn8.replay.from_span_id": "0".repeat(15) + "1" } });
    const fine = await record(1, OK);
    await score(old, false);
    await score(replay, false);
    await score(fine, false);
    await say(fine, true);
    assert.deepEqual(await checkIn(0), []);

    const trip = await record(1, { ...OK, name: "trip planner" });
    await say(trip, false);
    assert.deepEqual((await checkIn(0)).sort(), [
      `Reincarn8: 1 run of trip planner was scored bad in the last hour, in the project bot. The last one:\n${url}/traces/${trip}`,
      `Reincarn8: 2 runs were scored bad in the last hour, in the project bot. The last one:\n${url}/traces/${trip}`,
    ]);

    // An hour on, another check calls both bad again: nobody hears of them twice.
    await pool.query("UPDATE scores SET scored_at = scored_at - interval '61 minutes'");
    await pool.query("UPDATE alerts SET next_at = now()");
    await score(old, false, "polite");
    await score(trip, false, "polite");
    assert.deepEqual(await checkIn(0), []);
  });

  test("a score is noticed, whoever gives it", async (t) => {
    const { asha, projectId, record, score, make, got, alertChecks } = await site(t);
    await make({ metric: "bad", atLeast: "1" });
    const run = await record(0, OK);
    got();
    await alertChecks.check();
    assert.deepEqual(got(), []);
    // No run comes in from here on.
    await score(run, false);
    await asha.send("PUT", `/api/projects/${projectId}/traces/${run}/review`, { good: true });
    await alertChecks.check();
    assert.deepEqual(got(), []);
    await asha.send("DELETE", `/api/projects/${projectId}/traces/${run}/review`);
    await alertChecks.check();
    assert.equal(got().length, 1);
  });

  test("a message that does not get there: said in Settings, and tried again when that can help", async (t) => {
    const { pool, chats, record, make, alerts, got, projectId } = await site(t);
    await make({ atLeast: "1" });
    await record(0);
    got();
    let minutes = 0;
    const checks = createAlertChecks({ pool, webhooks: createWebhooks({ fetchImpl: chats.fetch }), now: () => new Date(Date.now() + minutes * MINUTE) });
    t.after(() => checks.stop());
    chats.answer = 503;
    checks.noticed(projectId);
    await checks.check();
    assert.equal((await alerts())[0]?.problem, "Slack answered 503.");
    // Without a new run.
    minutes = 2;
    chats.answer = 200;
    got();
    await checks.check();
    assert.equal(got().length, 1);
    assert.deepEqual([(await alerts())[0]?.problem, (await alerts())[0]?.lastSentAt === null], [null, false]);

    // Slack's own "that channel is gone".
    minutes = 70;
    chats.answer = 404;
    await record(-20);
    checks.noticed(projectId);
    await checks.check();
    assert.match((await alerts())[0]?.problem ?? "", /^Slack no longer takes messages/);
    got();
    minutes = 75;
    await checks.check();
    assert.deepEqual(got(), []);
  });

  test("an alert is made only if its first message gets there, to an address that messages may go to", async (t) => {
    const { asha, projectId, chats, alerts, got } = await site(t);
    const refused = async (more: object) => {
      const reply = await asha.send("POST", `/api/projects/${projectId}/alerts`, { ...FORM, ...more });
      assert.equal(reply.status, 400, JSON.stringify(reply.body));
      return [fieldsOf(reply), reply.body.error?.message];
    };
    assert.deepEqual(await refused({ webhookUrl: "http://169.254.169.254/latest/meta-data/" }), [
      ["webhookUrl"],
      "Paste the whole address. It begins with https://hooks.slack.com/services/, https://discord.com/api/webhooks/ or https://chat.example.com.",
    ]);
    assert.deepEqual(got(), []);
    chats.answer = 404;
    assert.deepEqual(await refused({}), [["webhookUrl"], "The first message did not get there: Slack no longer takes messages at that address (it answered 404)."]);
    chats.answer = 200;
    assert.deepEqual((await refused({ metric: "x", per: "week", atLeast: "0", agent: null, webhookUrl: "" }))[0], ["metric", "per", "atLeast", "agent", "webhookUrl"]);
    for (const [metric, atLeast] of [["failed", "1.5"], ["bad", "1.5"], ["failedShare", "101"], ["cost", "-1"], ["cost", "1e3"], ["cost", ""]]) {
      assert.deepEqual((await refused({ metric, atLeast }))[0], ["atLeast"], `${metric} ${atLeast}`);
    }
    assert.deepEqual(await alerts(), []);
  });

  test("the owner makes and deletes them, a member sees them, and nobody is shown the address", async (t) => {
    const { asha, member, workspace, projectId, make, alerts, pool } = await site(t);
    const alert = await make();
    const dev = await member(asha, "Dev");
    const seen = await dev.send("GET", `${workspace}/alerts`);
    assert.deepEqual((seen.body.alerts as ListedAlert[]).map(({ id }) => id), [alert.id]);
    assert.ok(!JSON.stringify(seen.body).includes("x1Y2z3"));
    assert.equal((await dev.send("POST", `/api/projects/${projectId}/alerts`, FORM)).status, 403);
    assert.equal((await dev.send("DELETE", `/api/alerts/${alert.id}`)).status, 403);
    assert.equal((await alerts()).length, 1);
    assert.equal((await asha.send("DELETE", `/api/alerts/${alert.id}`)).status, 204);
    assert.equal((await asha.send("DELETE", `/api/alerts/${alert.id}`)).status, 404);

    await pool.query("INSERT INTO alerts (project_id, metric, at_least, per, webhook_url) SELECT $1, 'failed', 1, 'hour', $2 FROM generate_series(1, $3)", [projectId, SLACK, MAX_ALERTS]);
    const full = await asha.send("POST", `/api/projects/${projectId}/alerts`, FORM);
    assert.deepEqual([full.status, full.body.error?.code], [409, "TOO_MANY_ALERTS"]);
    await pool.query("DELETE FROM alerts");
    const statuses = [];
    for (let i = 0; i < 6; i += 1) {
      statuses.push((await asha.send("POST", `/api/projects/${projectId}/alerts`, FORM)).status);
    }
    // One was made above.
    assert.deepEqual(statuses, [201, 201, 201, 201, 429, 429]);
  });
});
