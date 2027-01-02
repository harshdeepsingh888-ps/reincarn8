import assert from "node:assert/strict";
import { test } from "node:test";

import { ProviderError } from "../src/modules/accounts/identity";
import { FakeGitHub, person, type Person } from "./helpers/fake-github";

const codeOf = (path: string) => new URL(path, "https://app.example.com").searchParams.get("code") ?? "";
const VERIFIER = "v".repeat(43);

async function come(github: FakeGitHub, who: Person) {
  const path = github.yes(github.client.signInUrl("s".repeat(43), VERIFIER), who);
  return github.client.accountOf(codeOf(path), VERIFIER);
}

const problem = (expected: ProviderError["problem"]) => (error: unknown) => {
  assert.ok(error instanceof ProviderError, String(error));
  assert.equal(error.problem, expected);
  return true;
};

test("who someone is: their number, login, name and verified primary address", async () => {
  const github = new FakeGitHub();
  assert.deepEqual(await come(github, person(7, "asha-rao", "Asha Rao", "Asha@Example.com")), {
    id: "7",
    label: "asha-rao",
    name: "Asha Rao",
    email: "asha@example.com",
  });
  assert.equal((await come(github, person(8, "dev", null))).name, "dev", "no name there: the login");
  assert.equal((await come(github, person(9, "mira", " \u0000\n "))).name, "mira");
  assert.equal((await come(github, person(10, "ravi", "Ra\u0007vi\nK"))).name, "Ra vi K");
  assert.equal((await come(github, person(11, "long", "😀".repeat(200)))).name, "😀".repeat(40), "cut between characters, not in one");
});

test("an address counts only when it is the primary one, and GitHub verified it", async () => {
  const github = new FakeGitHub();
  const asha = person(7, "asha", "Asha");
  for (const emails of [
    [],
    [{ email: "asha@example.com", primary: true, verified: false }],
    [{ email: "asha@example.com", primary: false, verified: true }],
    [{ email: "not an address", primary: true, verified: true }],
  ]) {
    await assert.rejects(come(github, { ...asha, emails }), problem("email"));
  }
  github.instead = (url) => (url.includes("/user/emails") ? new Response("{}", { status: 404 }) : undefined);
  await assert.rejects(come(github, asha), problem("email"), "they did not let us see it");
  github.instead = (url) => (url.endsWith("access_token") ? new Response('{"error":"unverified_user_email"}') : undefined);
  await assert.rejects(come(github, asha), problem("email"));
});

test("a code works once, and only with the verifier of whoever asked for it", async () => {
  const github = new FakeGitHub();
  const code = codeOf(github.yes(github.client.signInUrl("s".repeat(43), VERIFIER), person(7, "asha", "Asha")));
  await assert.rejects(github.client.accountOf(code, "w".repeat(43)), problem("expired"));
  const next = codeOf(github.yes(github.client.signInUrl("s".repeat(43), VERIFIER), person(7, "asha", "Asha")));
  await github.client.accountOf(next, VERIFIER);
  await assert.rejects(github.client.accountOf(next, VERIFIER), problem("expired"));
});

test("GitHub down, or answering something else, is not the person's fault, and the secret is in no message", async () => {
  const github = new FakeGitHub();
  const asha = person(7, "asha", "Asha");
  const answers: Array<[string, () => Response]> = [
    ["access_token", () => new Response("<html>", { status: 502 })],
    ["access_token", () => new Response("[]")],
    ["access_token", () => new Response('{"error":"incorrect_client_credentials"}')],
    ["/user", () => new Response('{"message":"rate limited"}', { status: 403 })],
    ["/user", () => new Response('{"id":"7","login":"asha"}')],
    ["per_page=100", () => new Response('{"message":"oops"}', { status: 500 })],
    [
      "/user",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ];
  for (const [address, reply] of answers) {
    github.instead = (url) => (url.endsWith(address) ? reply() : undefined);
    await assert.rejects(come(github, asha), (error: Error) => problem("unreachable")(error) && !error.message.includes("s3cr3t"));
  }
});
