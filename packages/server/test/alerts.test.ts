import assert from "node:assert/strict";
import { test } from "node:test";

import { parseAlertOrigins } from "../src/config/security-settings";
import { describeReached, describeRule, isReached, type AlertRule } from "../src/modules/alerts/alert";
import { createWebhooks } from "../src/modules/alerts/webhooks";
import { FakeChats } from "./helpers/account-server";

const SLACK = "https://hooks.slack.com/services/T0AB/B0CD/x1Y2z3";
const DISCORD = "https://discord.com/api/webhooks/1234567890/aB-c_d";

const rule = (more: Partial<AlertRule> = {}): AlertRule => ({ metric: "failed", atLeast: 5, per: "hour", agent: null, ...more });

test("messages go to Slack, Discord and the servers the operator names, and to no other address", () => {
  const { serviceOf, expected } = createWebhooks({ origins: ["https://chat.example.com", "http://10.0.0.5:8065"] });
  for (const [address, name] of [
    [SLACK, "Slack"],
    [DISCORD, "Discord"],
    ["https://discordapp.com/api/webhooks/1/a", "Discord"],
    ["https://chat.example.com/hooks/abc?token=1", "chat.example.com"],
    ["http://10.0.0.5:8065/hooks/abc", "10.0.0.5:8065"],
  ] as const) {
    assert.equal(serviceOf(address), name, address);
  }
  for (const address of [
    "",
    "hooks.slack.com/services/T0AB/B0CD/x",
    "http://hooks.slack.com/services/T0AB/B0CD/x",
    "https://hooks.slack.com:8443/services/T0AB/B0CD/x",
    "https://hooks.slack.com/",
    "https://hooks.slack.com/services/T0AB/B0CD",
    "https://hooks.slack.com/services/T0AB/B0CD/x/../../../api",
    "https://hooks.slack.com/services/T0AB/B0CD/x?next=1",
    "https://hooks.slack.com/services/T0AB/B0CD/%2e%2e",
    "https://hooks.slack.com.example.com/services/T0AB/B0CD/x",
    "https://hooks.slack.com@169.254.169.254/services/T0AB/B0CD/x",
    "https://me:pass@hooks.slack.com/services/T0AB/B0CD/x",
    "https://discord.com/api/users/@me",
    "https://discord.com/api/webhooks/1/a/github",
    "http://127.0.0.1:5432/",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/hooks/abc",
    "https://chat.example.com:444/hooks/abc",
    "file:///etc/passwd",
    "javascript:alert(1)",
  ]) {
    assert.equal(serviceOf(address), null, address);
  }
  assert.equal(expected, "https://hooks.slack.com/services/, https://discord.com/api/webhooks/, https://chat.example.com or http://10.0.0.5:8065");
  assert.equal(createWebhooks().expected, "https://hooks.slack.com/services/ or https://discord.com/api/webhooks/");
});

test("an agent's name can call nobody, and format nothing", async () => {
  const chats = new FakeChats();
  const { send } = createWebhooks({ origins: ["https://chat.example.com"], fetchImpl: chats.fetch });
  const message = { text: "1 run of <!channel> & *bold* @everyone `x`", link: "https://app.example.com/traces/a_b" };
  for (const address of [SLACK, DISCORD, "https://chat.example.com/x"]) {
    assert.deepEqual(await send(address, message), { ok: true });
  }
  assert.deepEqual(chats.sent, [
    { address: SLACK, body: { text: "1 run of &lt;!channel&gt; &amp; *bold* @everyone `x`\nhttps://app.example.com/traces/a_b", unfurl_links: false } },
    { address: DISCORD, body: { content: "1 run of \\<!channel\\> & \\*bold\\* @everyone \\`x\\`\nhttps://app.example.com/traces/a_b", allowed_mentions: { parse: [] }, flags: 4 } },
    { address: "https://chat.example.com/x", body: { text: "1 run of <!channel> & *bold* @everyone `x`\nhttps://app.example.com/traces/a_b" } },
  ]);
});

test("what went wrong is said without the address, and a redirect is not followed", async () => {
  const chats = new FakeChats();
  const asked: RequestInit[] = [];
  const { send } = createWebhooks({ fetchImpl: ((address: string, init: RequestInit) => (asked.push(init), chats.fetch(address, init))) as typeof fetch });
  const to = async (answer: number | Error, address = SLACK) => {
    chats.answer = answer;
    return send(address, { text: "x", link: null });
  };
  assert.deepEqual(await to(404), { ok: false, problem: "Slack no longer takes messages at that address (it answered 404).", again: false });
  assert.deepEqual(await to(302), { ok: false, problem: "Slack answered 302.", again: false });
  assert.deepEqual(await to(429, DISCORD), { ok: false, problem: "Discord answered 429.", again: true });
  assert.deepEqual(await to(503), { ok: false, problem: "Slack answered 503.", again: true });
  assert.deepEqual(await to(new Error(`connect ECONNREFUSED ${SLACK}`)), { ok: false, problem: "Slack could not be reached.", again: true });
  assert.equal(asked[0]?.redirect, "manual");
  assert.ok(asked[0]?.signal instanceof AbortSignal);
  const before = asked.length;
  assert.deepEqual(await to(200, "http://127.0.0.1/"), { ok: false, problem: "This server does not send to that address any more.", again: false });
  assert.equal(asked.length, before);
});

test("when an alert is reached", () => {
  const counted = (runs: number, failed: number, cost = 0) => ({ runs, failed, cost, bad: 0 });
  assert.deepEqual([counted(9, 4), counted(9, 5), counted(9, 6)].map((numbers) => isReached(rule(), numbers)), [false, true, true]);
  // One of one is 100%, and says little.
  assert.deepEqual([counted(1, 1), counted(9, 9), counted(10, 1), counted(10, 2)].map((numbers) => isReached(rule({ metric: "failedShare", atLeast: 20 }), numbers)), [false, false, false, true]);
  assert.deepEqual([4.99, 0.1 + 0.2 + 4.7, 5].map((cost) => isReached(rule({ metric: "cost" }), counted(1, 0, cost))), [false, true, true]);
  // The runs called bad may be none of those that ended.
  assert.deepEqual([4, 5].map((bad) => isReached(rule({ metric: "bad" }), { ...counted(0, 0), bad })), [false, true]);
});

test("alerts in words", () => {
  assert.equal(describeRule(rule()), "5 or more runs fail in an hour");
  assert.equal(describeRule(rule({ atLeast: 1, agent: "support agent" })), "a run of support agent fails");
  assert.equal(describeRule(rule({ metric: "failedShare", atLeast: 12.5, per: "day" })), "12.5% or more of the runs fail in a day");
  assert.equal(describeRule(rule({ metric: "cost", atLeast: 0.005, agent: "x" })), "the runs of x cost $0.0050 or more in an hour");
  assert.equal(describeRule(rule({ metric: "bad", per: "day" })), "5 or more runs are scored bad in a day");
  assert.equal(describeRule(rule({ metric: "bad", atLeast: 1, agent: "x" })), "a run of x is scored bad");
  const numbers = { runs: 1200, failed: 30, cost: 1234.5, bad: 1 };
  assert.equal(describeReached(rule({ agent: "a\n\u202eb" }), numbers, "default"), "30 runs of a b failed in the last hour, in the project default.");
  assert.equal(describeReached(rule({ metric: "failedShare" }), numbers, "default"), "2.5% of the runs failed in the last hour, in the project default. That is 30 of 1,200.");
  assert.equal(describeReached(rule({ metric: "cost", per: "day" }), numbers, "p".repeat(100)), `The runs cost $1234.50 in the last day, in the project ${"p".repeat(80)}….`);
  assert.equal(describeReached(rule({ metric: "bad", agent: "x" }), numbers, "default"), "1 run of x was scored bad in the last hour, in the project default.");
  assert.equal(describeReached(rule({ metric: "bad" }), { ...numbers, bad: 2 }, "default"), "2 runs were scored bad in the last hour, in the project default.");
});

test("REINCARN8_ALERT_ORIGINS", () => {
  assert.deepEqual(parseAlertOrigins(undefined), []);
  assert.deepEqual(parseAlertOrigins(" https://chat.example.com, http://10.0.0.5:8065 "), ["https://chat.example.com", "http://10.0.0.5:8065"]);
  assert.throws(() => parseAlertOrigins("https://chat.example.com/hooks"), { message: /^Invalid origin in REINCARN8_ALERT_ORIGINS: .*did you mean https:\/\/chat\.example\.com\?/ });
  assert.throws(() => parseAlertOrigins("*"), { message: /^Invalid origin in REINCARN8_ALERT_ORIGINS: \* / });
  assert.throws(() => parseAlertOrigins(","), { message: "Invalid REINCARN8_ALERT_ORIGINS value: , (expected a comma-separated list of origins)" });
});
