import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test, type TestContext } from "node:test";

import type { Plan } from "../src/modules/billing/plans.service";
import { startRetention } from "../src/modules/retention/retention";
import type { WorkspaceUsage } from "../src/modules/usage/usage.service";
import { start, TEST_DATABASE_URL, type Browser, type Harness } from "./helpers/account-server";
import { person } from "./helpers/fake-github";
import { sign } from "./helpers/fake-polar";

/** A paid plan, on PostgreSQL and a Polar of our own: paying, what it gives, and what ends it. */

const ASHA = person(1, "asha", "Asha");
const DEV = person(2, "dev", "Dev");

const FREE = { steps: 3, bytes: 50_000_000 };
const PAID = { steps: 8, bytes: null };
const DAY = 24 * 60 * 60 * 1000;

interface Site extends Harness {
  asha: Browser;
  workspace: string;
  usage: (who?: Browser, workspace?: string) => Promise<WorkspaceUsage>;
  plan: (who?: Browser) => Promise<Plan>;
  /** Asha goes to pay, and pays. Polar says nothing yet. */
  pay: () => Promise<string>;
  /** Polar's message about Asha comes. */
  hear: (options?: { at?: Date; type?: string }) => Promise<number>;
  record: (steps: number, daysAgo?: number) => Promise<{ status: number; code?: string | undefined }>;
}

async function site(t: TestContext, keeping: { keptDays?: number; paidKeptDays?: number } = {}): Promise<Site> {
  const harness = await start(t, { signUp: "open", limits: FREE, paidLimits: PAID, ...keeping });
  const { browser, polar, url } = harness;
  const asha = browser();
  await asha.throughGitHub(ASHA);
  const workspace = await asha.workspace();
  const { projects } = (await asha.send("GET", "/api/workspaces")).body as unknown as { projects: Array<{ id: string }> };
  const { key } = (await asha.send("POST", `/api/projects/${projects[0]?.id}/keys`, { name: "ci" })).body as unknown as { key: string };
  return {
    ...harness,
    asha,
    workspace,
    usage: async (who = asha, of = workspace) => (await who.send("GET", `${of}/usage`)).body as unknown as WorkspaceUsage,
    plan: async (who = asha) => (await who.send("GET", "/api/plan")).body as unknown as Plan,
    pay: async () => {
      const { body, status } = await asha.send("POST", "/api/plan/checkout");
      assert.equal(status, 200, JSON.stringify(body));
      return polar.pay(String(body.url));
    },
    hear: async (options) => {
      const [customer] = polar.customers;
      assert.ok(customer !== undefined);
      return (await fetch(`${url}/webhooks/polar`, { method: "POST", ...polar.message(customer, options) })).status;
    },
    record: async (steps, daysAgo = 0) => {
      const traceId = randomBytes(16).toString("hex");
      const at = new Date(Date.now() - daysAgo * DAY).toISOString();
      const spans = Array.from({ length: steps }, (_, index) => ({ traceId, spanId: randomBytes(8).toString("hex"), name: `step ${index}`, kind: "tool", status: "ok", startTime: at, endTime: at }));
      const { status, body } = await browser().send("POST", "/v1/spans", { spans }, { authorization: `Bearer ${key}` });
      return { status, code: body.error?.code };
    },
  };
}

describe("a paid plan, on PostgreSQL", { skip: TEST_DATABASE_URL === undefined && "TEST_DATABASE_URL is not set" }, () => {
  test("whoever pays gets more in every workspace they own, once Polar says so", async (t) => {
    const { asha, usage, plan, pay, hear, record, polar } = await site(t);
    assert.deepEqual(await plan(), {
      paid: false,
      renewsAt: null,
      ends: false,
      keptUntil: null,
      offer: { name: "Reincarn8 Pro", price: { amount: 900, currency: "usd", per: "month", every: 1 }, limits: PAID, keptDays: null },
    });
    assert.equal((await record(3)).status, 200);
    assert.deepEqual(await record(1), { status: 403, code: "STEPS_USED_UP" });

    assert.equal(await pay(), "https://app.example.com/settings/usage?paid");
    assert.equal((await usage()).paid, false, "coming back proves nothing");
    assert.equal(await hear(), 202);
    const after = await usage();
    assert.equal(after.paid, true);
    assert.deepEqual(after.limits, PAID);
    assert.equal((await plan()).renewsAt, "2027-01-28T10:00:00.000Z");
    assert.equal((await record(5)).status, 200);
    assert.deepEqual(await record(1), { status: 403, code: "STEPS_USED_UP" }, "the paid limit is one, too");

    const { workspace: second } = (await asha.send("POST", "/api/workspaces", { name: "Second" })).body as unknown as { workspace: { id: string } };
    assert.deepEqual((await usage(asha, `/api/workspaces/${second.id}`)).limits, PAID);

    // The payment failed, or it ran out.
    polar.customers[0]!.subscriptions.length = 0;
    assert.equal(await hear(), 202);
    assert.deepEqual((await usage()).limits, FREE);
  });

  test("a plan can keep runs for longer, and what it kept stays a month after it", async (t) => {
    const { pool, usage, plan, pay, hear, record, polar } = await site(t, { keptDays: 14, paidKeptDays: 90 });
    const { sweep, stop } = startRetention({ pool, days: 14, paidDays: 90, log: () => undefined });
    t.after(stop);
    /** The ages, in days, of the runs and of the test runs that a sweep leaves. */
    const left = async () => {
      await sweep();
      const { rows } = await pool.query<{ runs: number[] | null; tests: number[] | null }>(
        `SELECT (SELECT array_agg(now()::date - started_at::date ORDER BY started_at DESC) FROM traces) AS runs,
                (SELECT array_agg(now()::date - created_at::date ORDER BY created_at DESC) FROM test_runs) AS tests`,
      );
      return [rows[0]?.runs ?? [], rows[0]?.tests ?? []];
    };
    const ages = async (...days: number[]) => {
      for (const age of days) {
        assert.equal((await record(1, age)).status, 200);
        await pool.query("INSERT INTO test_runs (project_id, created_at, passed, failed, tests, size) SELECT id, now() - make_interval(days => $1), 1, 0, '[]', 2 FROM projects", [age]);
      }
    };
    await ages(1, 20);
    assert.deepEqual([(await usage()).keptDays, (await plan()).offer.keptDays], [14, 90]);
    assert.deepEqual(await left(), [[1], [1]]);

    await pay();
    await hear();
    await ages(20, 89, 91);
    assert.equal((await usage()).keptDays, 90);
    assert.deepEqual(await left(), [[1, 20, 89], [1, 20, 89]]);

    // The card failed, and Polar says so twice.
    polar.customers[0]!.subscriptions.length = 0;
    await hear({ at: new Date(Date.now() + 1000) });
    const { paid, keptUntil } = await plan();
    assert.equal(paid, false);
    assert.ok(Math.abs(Date.parse(keptUntil ?? "") - Date.now() - 30 * DAY) < 60_000, String(keptUntil));
    await pool.query("UPDATE plans SET stopped_at = stopped_at - interval '29 days'");
    await hear({ at: new Date(Date.now() + 2000) });
    assert.deepEqual([(await usage()).paid, (await usage()).keptDays], [false, 90]);
    assert.deepEqual(await left(), [[1, 20, 89], [1, 20, 89]]);

    await pool.query("UPDATE plans SET stopped_at = stopped_at - interval '2 days'");
    assert.deepEqual([(await usage()).keptDays, (await plan()).keptUntil], [14, null]);
    assert.deepEqual(await left(), [[1], [1]]);
  });

  test("a plan keeps nobody else's runs longer, and nobody's on a server that sells no longer", async (t) => {
    const { pool, browser, pay, hear, record } = await site(t, { keptDays: 14, paidKeptDays: 90 });
    const dev = browser();
    await dev.throughGitHub(DEV);
    const { projects } = (await dev.send("GET", "/api/workspaces")).body as unknown as { projects: Array<{ id: string }> };
    await pay();
    await hear();
    assert.equal((await record(1, 20)).status, 200);
    const devs = "d".repeat(32);
    await pool.query(
      `INSERT INTO traces (project_id, trace_id, status, started_at, ended_at, span_count, error_count)
       SELECT $1, $2, status, started_at, ended_at, 1, 0 FROM traces`,
      [projects[0]?.id, devs],
    );
    const sweepWith = async (paidDays: number | null) => {
      const { sweep, stop } = startRetention({ pool, days: 14, paidDays, log: () => undefined });
      stop();
      return (await sweep())?.traces;
    };
    assert.equal(await sweepWith(90), 1);
    assert.deepEqual((await pool.query("SELECT 1 FROM traces WHERE trace_id = $1", [devs])).rows, []);
    assert.equal(await sweepWith(null), 1);
  });

  test("messages that come late, twice or about something else change nothing", async (t) => {
    const { usage, pay, hear } = await site(t);
    await pay();
    const paidAt = new Date();
    assert.equal(await hear({ at: paidAt, type: "order.paid" }), 202);
    assert.equal((await usage()).paid, false);
    assert.equal(await hear({ at: paidAt }), 202);
    assert.equal(await hear({ at: paidAt }), 202);
    assert.equal((await usage()).paid, true);
  });

  test("an older message does not take back what a newer one gave", async (t) => {
    const { usage, pay, hear, polar } = await site(t);
    await pay();
    const [customer] = polar.customers;
    const { subscriptions } = customer!;
    assert.equal(await hear({ at: new Date() }), 202);
    customer!.subscriptions = [];
    assert.equal(await hear({ at: new Date(Date.now() - 60_000) }), 202);
    assert.equal((await usage()).paid, true);
    customer!.subscriptions = subscriptions;
  });

  test("nobody but Polar can say that someone paid", async (t) => {
    const { url, usage, pay, polar } = await site(t);
    t.mock.method(console, "warn", () => undefined);
    await pay();
    const { body, headers } = polar.message(polar.customers[0]!);
    const post = async (init: RequestInit) => (await fetch(`${url}/webhooks/polar`, { method: "POST", ...init })).status;
    assert.equal(await post({ body, headers: { "content-type": "application/json" } }), 403);
    assert.equal(await post({ body: body.replace('"cancel_at_period_end":false', '"cancel_at_period_end":true'), headers }), 403);
    assert.equal(await post({ body, headers: sign(body, { key: Buffer.from("another key, of 32 bytes or so..") }).headers }), 403);
    assert.equal(await post({ body, headers: sign(body, { at: Date.now() - 3_600_000 }).headers }), 403);
    assert.equal(await post({ headers }), 403);
    assert.equal(await post(sign("not JSON")), 400);
    assert.equal(await post(sign(JSON.stringify({ text: "x".repeat(300_000) }))), 413);
    assert.equal((await usage()).paid, false);
    assert.equal(await post({ body, headers }), 202);
    assert.equal((await usage()).paid, true);
  });

  test("someone back from paying asks Polar themselves, before its message comes", async (t) => {
    const { asha, pay, plan, polar } = await site(t);
    assert.equal(((await asha.send("POST", "/api/plan/check")).body as unknown as Plan).paid, false);
    assert.ok(!polar.asked.some((route) => route.endsWith("/state")), "Polar does not know them yet");
    await pay();
    assert.equal(((await asha.send("POST", "/api/plan/check")).body as unknown as Plan).paid, true);
    assert.equal((await plan()).paid, true);
  });

  test("nobody pays twice, and only who has a plan manages one", async (t) => {
    const { asha, pay, polar, plan } = await site(t);
    const none = await asha.send("POST", "/api/plan/portal");
    assert.deepEqual([none.status, none.body.error?.code], [409, "PAYS_NOTHING"]);
    await pay();
    // Polar's message has not come: this asks first.
    const again = await asha.send("POST", "/api/plan/checkout");
    assert.deepEqual([again.status, again.body.error?.code], [409, "PAYS_ALREADY"]);
    assert.equal((await plan()).paid, true);
    assert.equal(polar.customers.length, 1);
    const { body } = await asha.send("POST", "/api/plan/portal");
    assert.equal(body.url, `https://sandbox.polar.sh/portal?customer_session_token=of-${polar.customers[0]!.id}&back=https://app.example.com/settings/usage`);
  });

  test("a plan is its owner's: another member sees only that the workspace has it", async (t) => {
    const { asha, workspace, browser, pay, hear, plan, usage } = await site(t);
    await pay();
    await hear();
    const dev = browser();
    await dev.throughGitHub(DEV, String((await asha.send("POST", `${workspace}/invites`)).body.token));
    assert.equal((await usage(dev)).paid, true);
    assert.equal((await plan(dev)).paid, false);
    assert.equal((await dev.send("POST", "/api/plan/portal")).status, 409);
    // Dev came with the invite, and owns nothing that a plan would count for.
    const nothing = await dev.send("POST", "/api/plan/checkout");
    assert.deepEqual([nothing.status, nothing.body.error?.code], [409, "OWNS_NOTHING"]);
    for (const [method, route] of [["GET", ""], ["POST", "/check"], ["POST", "/checkout"], ["POST", "/portal"]] as const) {
      assert.equal((await browser().send(method, `/api/plan${route}`)).status, 401, route);
    }
  });

  test("an account with a plan that would go on is not deleted, nor its last workspace; one that ends by itself is", async (t) => {
    const { asha, workspace, browser, pay, hear, polar } = await site(t);
    await pay();
    await hear();
    const refused = await asha.send("DELETE", "/api/account");
    assert.deepEqual([refused.status, refused.body.error?.code], [409, "PAYS"]);
    assert.match(refused.body.error?.message ?? "", /Cancel it first/);

    const dev = browser();
    await dev.throughGitHub(DEV);
    const { token } = (await dev.send("POST", `${await dev.workspace()}/invites`)).body;
    assert.equal((await asha.send("POST", "/api/join", { token })).status, 200);
    const last = await asha.send("DELETE", workspace);
    assert.deepEqual([last.status, last.body.error?.code], [409, "PAYS"]);

    polar.customers[0]!.subscriptions[0]!.cancel_at_period_end = true;
    await hear({ at: new Date(Date.now() + 1000) });
    assert.equal((await asha.send("DELETE", "/api/account")).status, 204);

    // They come back, with another account and the same address, which Polar knows.
    polar.customers[0]!.subscriptions.length = 0;
    const back = browser();
    await back.throughGitHub(ASHA);
    assert.equal((await back.send("POST", "/api/plan/checkout")).status, 200);
    assert.equal(polar.customers.length, 1);
  });

  test("an address that another account pays with opens nothing of theirs", async (t) => {
    const { browser, pay, polar } = await site(t);
    await pay();
    const other = browser();
    await other.throughGitHub(person(3, "zoya", "Zoya", ASHA.emails[0]?.email));
    const refused = await other.send("POST", "/api/plan/checkout");
    assert.deepEqual([refused.status, refused.body.error?.code], [409, "ADDRESS_TAKEN"]);
    assert.equal((await other.send("POST", "/api/plan/portal")).status, 409);
    assert.equal(polar.customers.length, 1);
  });

  test("while Polar is down people keep what they paid for, and read that it is", async (t) => {
    const { asha, pay, hear, plan, usage, polar } = await site(t);
    const logged = t.mock.method(console, "error", () => undefined);
    await pay();
    await hear();
    polar.down = () => new Response('{"error":"Unauthorized"}', { status: 401 });
    assert.equal((await usage()).paid, true);
    const now = await plan();
    assert.deepEqual([now.paid, now.offer.price], [true, null]);
    const refused = await asha.send("POST", "/api/plan/portal");
    assert.deepEqual([refused.status, refused.body.error?.code], [502, "UNAVAILABLE"]);
    assert.ok(!JSON.stringify(refused.body).includes("Unauthorized"), "that is for whoever runs the server");
    assert.match(String(logged.mock.calls.at(-1)?.arguments[0]), /customer-sessions\/: 401/);
  });

  test("a renewal or an end whose message never came is asked for", async (t) => {
    const { pay, hear, usage, polar, plans, pool } = await site(t);
    await pay();
    await hear();
    await plans.checkOverdue();
    assert.ok(!polar.asked.some((route) => route.endsWith("/state") && polar.asked.indexOf(route) > polar.asked.lastIndexOf("POST /v1/checkouts/")), "nothing is overdue");
    await pool.query("UPDATE plans SET renews_at = now() - interval '2 days', as_of = now() - interval '30 days'");
    polar.customers[0]!.subscriptions.length = 0;
    await plans.checkOverdue();
    assert.equal((await usage()).paid, false);
  });

  test("one customer that Polar has no answer for doesn't keep it from asking about the others", async (t) => {
    const { browser, pay, hear, usage, polar, plans, pool } = await site(t);
    const logged = t.mock.method(console, "error", () => undefined);
    await browser().throughGitHub(DEV);
    await pool.query("INSERT INTO plans (user_id, customer_id, paid, renews_at) SELECT id, 'deleted-at-polar', true, now() - interval '3 days' FROM users WHERE name = 'Dev'");
    await pay();
    await hear();
    await pool.query("UPDATE plans SET renews_at = now() - interval '2 days', as_of = now() - interval '30 days' WHERE customer_id <> 'deleted-at-polar'");
    polar.customers[0]!.subscriptions.length = 0;
    await plans.checkOverdue();
    assert.deepEqual(polar.asked.slice(-2), ["deleted-at-polar", polar.customers[0]!.id].map((id) => `GET /v1/customers/${id}/state`), "the one without an answer came first");
    assert.equal((await usage()).paid, false);
    assert.match(String(logged.mock.calls.at(-1)?.arguments[0]), /deleted-at-polar still pays failed: .*404/);
  });

  test("Polar's customer whose account is gone is in the log, for whoever can cancel it", async (t) => {
    const { pay, hear, pool } = await site(t);
    const warned = t.mock.method(console, "warn", () => undefined);
    await pay();
    await pool.query("DELETE FROM plans");
    assert.equal(await hear(), 202);
    assert.match(String(warned.mock.calls[0]?.arguments[0]), /has no account here/);
  });
});

test("a server that sells nothing has no plan and takes no messages", { skip: TEST_DATABASE_URL === undefined }, async (t) => {
  const { browser, url } = await start(t, { signUp: "open", limits: FREE });
  const asha = browser();
  await asha.throughGitHub(ASHA);
  assert.equal((await asha.send("GET", "/api/plan")).status, 404);
  assert.equal(((await asha.send("GET", `${await asha.workspace()}/usage`)).body as unknown as WorkspaceUsage).paid, null);
  assert.equal((await fetch(`${url}/webhooks/polar`, { method: "POST", ...sign("{}") })).status, 404);
});
