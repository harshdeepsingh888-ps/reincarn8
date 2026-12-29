import assert from "node:assert/strict";
import { test } from "node:test";

import { parseGitHubSettings } from "../src/config/github-settings";
import { GitHubError } from "../src/modules/accounts/github";
import { FakeGitHub, person, type Person } from "./helpers/fake-github";

const SET = {
  REINCARN8_GITHUB_CLIENT_ID: "Ov23liTheClient",
  REINCARN8_GITHUB_CLIENT_SECRET: "s3cr3t",
  REINCARN8_PUBLIC_URL: "https://app.example.com",
};

test("the settings for GitHub: all of them, or none", () => {
  assert.equal(parseGitHubSettings({}), undefined);
  assert.equal(parseGitHubSettings({ REINCARN8_GITHUB_CLIENT_ID: "", REINCARN8_PUBLIC_URL: " " }), undefined, "as Docker Compose passes unset ones");
  const parsed = { clientId: "Ov23liTheClient", clientSecret: "s3cr3t", publicUrl: "https://app.example.com", termsUrl: null, privacyUrl: null };
  assert.deepEqual(parseGitHubSettings(SET), { ...parsed, signUp: "open" });
  assert.deepEqual(parseGitHubSettings({ ...SET, REINCARN8_SIGN_UP: "Invited" }), { ...parsed, signUp: "invited" });

  for (const name of Object.keys(SET)) {
    assert.throws(() => parseGitHubSettings({ ...SET, [name]: undefined }), new RegExp(`needs ${name} too`));
  }
  assert.throws(() => parseGitHubSettings({ REINCARN8_SIGN_UP: "invited" }), /needs REINCARN8_GITHUB_CLIENT_ID and REINCARN8_GITHUB_CLIENT_SECRET and/);
  assert.throws(() => parseGitHubSettings({ ...SET, REINCARN8_SIGN_UP: "yes" }), /expected open or invited/);

  const pages = { REINCARN8_TERMS_URL: "https://example.com/terms", REINCARN8_PRIVACY_URL: " https://example.com/privacy#what " };
  assert.deepEqual(parseGitHubSettings({ ...SET, ...pages }), {
    ...parsed,
    signUp: "open",
    termsUrl: "https://example.com/terms",
    privacyUrl: "https://example.com/privacy#what",
  });
  assert.throws(() => parseGitHubSettings(pages), /or none of them and no REINCARN8_TERMS_URL or REINCARN8_PRIVACY_URL to sign in/);
  for (const value of ["/terms", "example.com/terms", "javascript:alert(1)", "mailto:me@example.com"]) {
    assert.throws(() => parseGitHubSettings({ ...SET, REINCARN8_TERMS_URL: value }), /Invalid REINCARN8_TERMS_URL value/, value);
  }
  assert.throws(
    () => parseGitHubSettings({ ...SET, REINCARN8_GITHUB_CLIENT_SECRET: "s3cr3t twice" }),
    (error: Error) => /REINCARN8_GITHUB_CLIENT_SECRET/.test(error.message) && !error.message.includes("s3cr3t"),
  );
});

test("the public address: an origin, over HTTPS unless it is this machine", () => {
  const at = (url: string) => parseGitHubSettings({ ...SET, REINCARN8_PUBLIC_URL: url })?.publicUrl;
  for (const url of ["https://app.example.com", "https://app.example.com:8443", "http://localhost:4000", "http://127.0.0.1:4000"]) {
    assert.equal(at(url), url);
  }
  assert.throws(() => at("https://app.example.com/"), /did you mean https:\/\/app\.example\.com\?/);
  assert.throws(() => at("https://app.example.com/runs"), /did you mean https:\/\/app\.example\.com\?/);
  assert.throws(() => at("app.example.com"), /expected scheme, host and port only/);
  assert.throws(() => at("javascript:alert(1)"), /expected scheme, host and port only/);
  assert.throws(() => at("http://app.example.com"), /expected https/);
});

const codeOf = (path: string) => new URL(path, "https://app.example.com").searchParams.get("code") ?? "";
const VERIFIER = "v".repeat(43);

async function come(github: FakeGitHub, who: Person) {
  const path = github.yes(github.client.signInUrl("s".repeat(43), VERIFIER), who);
  return github.client.accountOf(codeOf(path), VERIFIER);
}

const problem = (expected: GitHubError["problem"]) => (error: unknown) => {
  assert.ok(error instanceof GitHubError, String(error));
  assert.equal(error.problem, expected);
  return true;
};

test("who someone is: their number, login, name and verified primary address", async () => {
  const github = new FakeGitHub();
  assert.deepEqual(await come(github, person(7, "asha-rao", "Asha Rao", "Asha@Example.com")), {
    id: "7",
    login: "asha-rao",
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
