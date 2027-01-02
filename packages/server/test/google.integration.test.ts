import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { callbackPath } from "../src/modules/accounts/shared-server.routes";
import { count, start, TEST_DATABASE_URL, type Browser, type Harness } from "./helpers/account-server";
import { person } from "./helpers/fake-github";
import type { GooglePerson } from "./helpers/fake-google";

const ASHA: GooglePerson = { sub: "110169484474386276334", email: "asha@gmail.com", name: "Asha Rao" };
const MIRA: GooglePerson = { sub: "107", email: "mira@gmail.com", name: "Mira" };
/** The same people at GitHub, with the same addresses. */
const ASHA_AT_GITHUB = person(7, "asha-rao", "Asha Rao", "asha@gmail.com");
const DEV_AT_GITHUB = person(8, "dev-m", "Dev Mehta");

const accountOf = async (browser: Browser) => {
  const { user, signIns } = (await browser.send("GET", "/api/account")).body;
  return { ...user, signIns };
};
const workspacesOf = async (browser: Browser) => ((await browser.send("GET", "/api/workspaces")).body as unknown as { workspaces: Array<{ id: string; name: string; role: string }> }).workspaces;

async function signedInAtGitHub({ browser }: Harness, who = ASHA_AT_GITHUB): Promise<Browser> {
  const theirs = browser();
  assert.equal(await theirs.throughGitHub(who), "/sign-in");
  return theirs;
}

describe(
  "signing in with Google, on PostgreSQL",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set: skipping the PostgreSQL Google tests" : false },
  () => {
    test("the first time makes an account and a workspace; later it is the same one, by Google's id alone", async (t) => {
      const { browser, pool, google } = await start(t, { signUp: "open" });
      const first = browser();
      const begun = await first.send("POST", "/api/google", {});
      assert.match(first.cookie ?? "", /^__Host-reincarn8_google=[\w-]{43}\.[\w-]{43}$/);
      assert.equal((await first.send("GET", google.yes(String(begun.body.url), ASHA))).location, "/sign-in");
      assert.match(first.cookie ?? "", /^__Host-reincarn8_session=[\w-]{43}$/, "and what it took to Google is gone");
      const account = await accountOf(first);
      assert.deepEqual([account.name, account.email, account.signIns], ["Asha Rao", "asha@gmail.com", [{ at: "google", as: "asha@gmail.com" }]]);
      assert.deepEqual((await workspacesOf(first)).map(({ name, role }) => [name, role]), [["Asha Rao’s workspace", "owner"]]);

      const later = browser();
      assert.equal(await later.throughGoogle({ ...ASHA, email: "asha@new.example" }), "/sign-in");
      const again = await accountOf(later);
      assert.deepEqual([again.id, again.email, again.signIns], [account.id, "asha@new.example", [{ at: "google", as: "asha@new.example" }]]);
      // The address she gave up is someone else's now, and leads to an account of their own.
      const other = browser();
      assert.equal(await other.throughGoogle({ ...MIRA, email: "asha@gmail.com" }), "/sign-in");
      assert.equal(await other.who(), "Mira");

      const everything = JSON.stringify((await pool.query("SELECT * FROM users")).rows);
      assert.ok(!/ya29|4\/0A|s3cr3t/.test(everything), everything);
    });

    test("what began at one of them cannot end at the other", async (t) => {
      const { browser, github, google } = await start(t, { signUp: "open" });
      const mixed = browser();
      const atGoogle = google.yes(String((await mixed.send("POST", "/api/google", {})).body.url), ASHA);
      assert.equal((await mixed.send("GET", atGoogle.replace("/google/", "/github/"))).location, "/sign-in?problem=expired&at=github");
      const atGitHub = github.yes(String((await mixed.send("POST", "/api/github", {})).body.url), ASHA_AT_GITHUB);
      assert.equal((await mixed.send("GET", atGitHub.replace("/github/", "/google/"))).location, "/sign-in?problem=expired&at=google");
      assert.deepEqual([github.asked, google.asked], [[], []], "and neither is asked");
    });

    test("what goes wrong brings them back with a reason, and stores nothing", async (t) => {
      const { browser, google, pool } = await start(t, { signUp: "invited" });
      const errors = t.mock.method(console, "error", () => {});
      assert.equal(await browser().throughGoogle(ASHA), "/sign-in?problem=closed&at=google");
      assert.equal(await browser().throughGoogle({ ...ASHA, email_verified: false }), "/sign-in?problem=email&at=google");
      const no = browser();
      const state = new URL(String((await no.send("POST", "/api/google", {})).body.url)).searchParams.get("state");
      assert.equal((await no.send("GET", `${callbackPath("google")}?error=access_denied&state=${state}`)).location, "/sign-in?problem=cancelled&at=google");
      assert.equal(errors.mock.callCount(), 0);
      google.instead = () => new Response('{"error":"invalid_client"}', { status: 401 });
      assert.equal(await browser().throughGoogle(ASHA), "/sign-in?problem=unreachable&at=google");
      assert.deepEqual(errors.mock.calls.map(({ arguments: [message] }) => message), ["Signing in with Google failed: Google refused this server: invalid_client"]);
      assert.deepEqual([await count(pool, "users"), await count(pool, "sessions")], [0, 0]);
    });

    test("an invite works with Google as it does with GitHub", async (t) => {
      const harness = await start(t, { signUp: "open" });
      const dev = await signedInAtGitHub(harness, DEV_AT_GITHUB);
      const [workspace] = await workspacesOf(dev);
      const invite = async () => String((await dev.send("POST", `/api/workspaces/${workspace?.id}/invites`)).body.token);
      const mira = harness.browser();
      assert.equal(await mira.throughGoogle(MIRA, await invite()), `/sign-in?joined=${workspace?.id}`);
      assert.deepEqual((await workspacesOf(mira)).map(({ role }) => role), ["member"]);

      // Someone whose account is at GitHub is told so, and the invite is still good.
      await signedInAtGitHub(harness);
      const token = await invite();
      const asha = harness.browser();
      assert.equal(await asha.throughGoogle(ASHA, token), `/join?problem=elsewhere&at=google#${token}`);
      assert.equal(await asha.throughGitHub(ASHA_AT_GITHUB, token), `/sign-in?joined=${workspace?.id}`);
    });

    test("an address alone neither leads into an account nor makes a second one: they are told where theirs is", async (t) => {
      const harness = await start(t, { signUp: "open" });
      const { browser, pool } = harness;
      await signedInAtGitHub(harness);
      const asha = browser();
      assert.equal(await asha.throughGoogle(ASHA), "/sign-in?problem=elsewhere&at=google");
      assert.equal(await asha.who(), undefined);
      assert.equal(await browser().throughGoogle(MIRA), "/sign-in");
      assert.equal(await browser().throughGitHub(person(9, "mira", "Mira", MIRA.email)), "/sign-in?problem=elsewhere&at=github", "and the other way round");
      assert.equal(await count(pool, "users"), 2);
      assert.equal((await pool.query("SELECT 1 FROM workspaces WHERE NOT is_default")).rows.length, 2);
    });

    test("someone signed in adds the other way in, and either leads to the same account", async (t) => {
      const harness = await start(t, { signUp: "open" });
      const { browser } = harness;
      const asha = await signedInAtGitHub(harness);
      const before = await accountOf(asha);
      const atGoogle = { ...ASHA, email: "asha.private@gmail.com" };
      assert.equal(await asha.throughGoogle(atGoogle, { connect: true }), "/settings/account?connected=google");
      assert.equal(await asha.who(), "Asha Rao", "still signed in");
      const both = [{ at: "github", as: "asha-rao" }, { at: "google", as: "asha.private@gmail.com" }];
      assert.deepEqual(await accountOf(asha), { ...before, signIns: both }, "others still see the address from GitHub");

      const withGoogle = browser();
      assert.equal(await withGoogle.throughGoogle(atGoogle), "/sign-in");
      assert.deepEqual(await accountOf(withGoogle), { ...before, signIns: both });
      assert.equal(await browser().throughGitHub(ASHA_AT_GITHUB), "/sign-in");

      // The same once more changes nothing; another Google account does not push the first out.
      assert.equal(await asha.throughGoogle(atGoogle, { connect: true }), "/settings/account?connected=google");
      assert.equal(await asha.throughGoogle(MIRA, { connect: true }), "/settings/account?problem=taken&at=google");
      assert.deepEqual((await accountOf(asha)).signIns, both);
    });

    test("one that leads into another account is not taken from it", async (t) => {
      const harness = await start(t, { signUp: "open" });
      const mira = harness.browser();
      await mira.throughGoogle(MIRA);
      const asha = await signedInAtGitHub(harness);
      assert.equal(await asha.throughGoogle(MIRA, { connect: true }), "/settings/account?problem=taken&at=google");
      assert.deepEqual([(await accountOf(asha)).signIns, (await accountOf(mira)).signIns], [[{ at: "github", as: "asha-rao" }], [{ at: "google", as: "mira@gmail.com" }]]);
    });

    test("only someone signed in adds a way in, and only to their own account", async (t) => {
      const harness = await start(t, { signUp: "open" });
      const { browser, google, pool } = harness;
      assert.equal((await browser().send("POST", "/api/google", { connect: true })).status, 401);
      const asha = await signedInAtGitHub(harness);
      for (const body of [{ connect: false }, { connect: "yes" }, { connect: true, invite: "a".repeat(43) }]) {
        assert.equal((await asha.send("POST", "/api/google", body)).status, 400, JSON.stringify(body));
      }
      assert.equal((await asha.send("POST", "/api/google", { connect: true }, { "sec-fetch-site": "cross-site" })).status, 403);

      // Someone who writes the cookie themselves, for an account whose session they do not have.
      for (const [errand, location] of [
        [`connect.${"a".repeat(43)}`, "/settings/account?problem=expired&at=google"],
        [`connect.${(await accountOf(asha)).id}`, "/sign-in?problem=expired&at=google"],
        ["connect", "/sign-in?problem=expired&at=google"],
        [`other.${"a".repeat(43)}`, "/sign-in?problem=expired&at=google"],
      ] as const) {
        const thief = browser();
        const path = google.yes(String((await thief.send("POST", "/api/google", {})).body.url), MIRA);
        thief.cookie = `${thief.cookie}.${errand}`;
        assert.equal((await thief.send("GET", path)).location, location, errand);
      }
      assert.deepEqual((await accountOf(asha)).signIns, [{ at: "github", as: "asha-rao" }]);

      // Signed out while they were away.
      const away = google.yes(String((await asha.send("POST", "/api/google", { connect: true })).body.url), MIRA);
      const cookies = asha.cookie;
      await asha.send("POST", "/api/sign-out-everywhere");
      asha.cookie = cookies;
      assert.equal((await asha.send("GET", away)).location, "/settings/account?problem=expired&at=google");
      assert.equal(await count(pool, "users"), 1);
    });

    test("a way in goes again, but not the only one", async (t) => {
      const harness = await start(t, { signUp: "open" });
      const { browser, pool } = harness;
      const asha = await signedInAtGitHub(harness);
      const only = await asha.send("DELETE", "/api/account/github");
      assert.deepEqual([only.status, only.body.error?.code], [409, "ONLY_WAY_IN"]);
      assert.equal((await asha.send("DELETE", "/api/account/google")).status, 204, "one that is not there");
      await asha.throughGoogle({ ...ASHA, email: "asha.private@gmail.com" }, { connect: true });

      assert.equal((await asha.send("DELETE", "/api/account/github")).status, 204);
      const now = await accountOf(asha);
      assert.deepEqual([now.email, now.signIns], ["asha.private@gmail.com", [{ at: "google", as: "asha.private@gmail.com" }]], "with the address of the one that is left");
      assert.equal((await asha.send("DELETE", "/api/account/google")).status, 409);
      // Who signs in at GitHub now is someone new.
      assert.equal(await browser().throughGitHub(ASHA_AT_GITHUB), "/sign-in");
      assert.equal(await count(pool, "users"), 2);
      assert.equal((await browser().send("DELETE", "/api/account/google")).status, 401);
      await assert.rejects(pool.query("UPDATE users SET password_hash = 'x' WHERE google_id IS NOT NULL"), /users_sign_in_chk/);
      await assert.rejects(pool.query("UPDATE users SET google_id = NULL, google_email = NULL WHERE google_id IS NOT NULL"), /users_sign_in_chk/);
    });

    test("deleting the account deletes what Google said of it", async (t) => {
      const harness = await start(t, { signUp: "open" });
      const asha = await signedInAtGitHub(harness);
      await asha.throughGoogle(ASHA, { connect: true });
      assert.equal((await asha.send("DELETE", "/api/account")).status, 204);
      assert.equal(await count(harness.pool, "users"), 0);
      assert.equal(await harness.browser().throughGoogle(ASHA), "/sign-in", "who can start afresh");
    });
  },
);
