import assert from "node:assert/strict";
import { test } from "node:test";

import { ProviderError } from "../src/modules/accounts/identity";
import { FakeGoogle, type GooglePerson } from "./helpers/fake-google";

const ASHA: GooglePerson = { sub: "110169484474386276334", email: "Asha.Rao@gmail.com", name: "Asha Rao" };
const VERIFIER = "v".repeat(43);

const codeOf = (path: string) => new URL(path, "https://app.example.com").searchParams.get("code") ?? "";
const begin = (google: FakeGoogle, who = ASHA) => codeOf(google.yes(google.client.signInUrl("s".repeat(43), VERIFIER), who));
const come = (google: FakeGoogle, who = ASHA) => google.client.accountOf(begin(google, who), VERIFIER);

const problem = (expected: ProviderError["problem"]) => (error: unknown) => {
  assert.ok(error instanceof ProviderError, String(error));
  assert.equal(error.problem, expected);
  assert.ok(!error.message.includes("s3cr3t"), error.message);
  return true;
};

test("who someone is: Google's id for them, their name and address", async () => {
  const google = new FakeGoogle();
  const email = "asha.rao@gmail.com";
  assert.deepEqual(await come(google), { id: ASHA.sub, label: email, name: "Asha Rao", email });
  assert.equal((await come(google, { sub: "1", email })).name, "asha.rao", "no name there: the address, before the @");
  assert.equal((await come(google, { sub: "1", email, name: " Ra\u0007vi\n " })).name, "Ra vi");
  assert.equal(google.asked.length, 3, "asked once for each");
});

test("an account is asked for where someone is signed in here already", () => {
  const { client } = new FakeGoogle();
  const prompt = (options?: { chooseAccount?: boolean }) => new URL(client.signInUrl("s", VERIFIER, options)).searchParams.get("prompt");
  assert.deepEqual([prompt(), prompt({ chooseAccount: true })], [null, "select_account"]);
});

test("an address counts only when Google says it is verified", async () => {
  const google = new FakeGoogle();
  for (const claims of [{ email_verified: false }, { email_verified: "true" }, { email_verified: undefined }, { email: undefined }, { email: "not an address" }]) {
    google.claims = claims;
    await assert.rejects(come(google), problem("email"), JSON.stringify(claims));
  }
});

test("a code works once, and only with the verifier of whoever asked for it", async () => {
  const google = new FakeGoogle();
  await assert.rejects(google.client.accountOf(begin(google), "w".repeat(43)), problem("expired"));
  const code = begin(google);
  await google.client.accountOf(code, VERIFIER);
  await assert.rejects(google.client.accountOf(code, VERIFIER), problem("expired"));
});

test("what is said for another app, by another issuer, too late or of nobody is not taken", async () => {
  const google = new FakeGoogle();
  for (const claims of [
    { aud: "5678-xyz.apps.googleusercontent.com" },
    { aud: undefined },
    { iss: "https://accounts.example.com" },
    { iss: undefined },
    { exp: Math.floor(Date.now() / 1000) - 1 },
    { exp: undefined },
    { sub: undefined },
    { sub: "" },
    { sub: 110169484474386 },
    { sub: "1".repeat(256) },
  ]) {
    google.claims = claims;
    await assert.rejects(come(google), problem("unreachable"), JSON.stringify(claims));
  }
  google.claims = { iss: "accounts.google.com" };
  assert.equal((await come(google)).id, ASHA.sub, "its other name");
});

test("Google down, or answering something else, is not the person's fault", async () => {
  const google = new FakeGoogle();
  for (const reply of [
    () => new Response("<html>", { status: 502 }),
    () => new Response("[]"),
    () => new Response("{}"),
    () => new Response('{"error":"invalid_client","error_description":"Unauthorized"}', { status: 401 }),
    () => new Response('{"id_token":"abc"}'),
    () => new Response('{"id_token":"a.b.c"}'),
    () => new Response(`{"id_token":"a.${Buffer.from("[]").toString("base64url")}.c"}`),
    () => {
      throw new TypeError("fetch failed");
    },
  ]) {
    google.instead = reply;
    await assert.rejects(come(google), problem("unreachable"));
  }
});
