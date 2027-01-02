import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { Role } from "../src/modules/accounts/accounts.repo";
import { createResetToken } from "../src/modules/accounts/accounts.service";
import { hashPassword } from "../src/modules/accounts/password";
import { callbackPath, type SharedServer } from "../src/modules/accounts/shared-server.routes";
import { createPeopleService } from "../src/modules/accounts/people.service";
import { DEFAULT_WORKSPACES_PER_PERSON } from "../src/config/limits";
import { count, OWNER, routesWithIds, start, TEST_DATABASE_URL, type Browser, type Harness } from "./helpers/account-server";
import { person } from "./helpers/fake-github";

const ASHA = person(7, "asha-rao", "Asha Rao");
const DEV = person(8, "dev-m", "Dev Mehta");
const MIRA = person(9, "mira", null);
const TRACE = "a".repeat(32);

interface Listed {
  workspaces: Array<{ id: string; name: string; role: Role }>;
  projects: Array<{ id: string; workspaceId: string; name: string }>;
}
const listed = async (browser: Browser) => (await browser.send("GET", "/api/workspaces")).body as unknown as Listed;
const inviteTo = async (owner: Browser, workspaceId: string) =>
  String((await owner.send("POST", `/api/workspaces/${workspaceId}/invites`)).body.token);

/** Someone new, signed in, with the workspace they start with. */
async function signUp({ browser }: Harness, who: typeof ASHA) {
  const theirs = browser();
  assert.equal(await theirs.throughGitHub(who), "/sign-in");
  const { workspaces, projects } = await listed(theirs);
  return { browser: theirs, workspace: workspaces[0]?.id ?? "", project: projects[0]?.id ?? "" };
}

const addRun = (harness: Harness, projectId: string) =>
  harness.pool.query(
    `INSERT INTO traces (project_id, trace_id, status, started_at, ended_at, span_count, error_count, updated_at)
     VALUES ($1, $2, 'ok', now(), now(), 1, 0, now())`,
    [projectId, TRACE],
  );

describe(
  "signing in with GitHub, on PostgreSQL",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set: skipping the PostgreSQL GitHub tests" : false },
  () => {
    test("the first time makes an account and a workspace of its own; later it is the same one, under a new login too", async (t) => {
      const harness = await start(t, { signUp: "open" });
      const { browser, pool } = harness;
      assert.deepEqual((await browser().send("GET", "/api/session")).body, { user: null, setupNeeded: false, shared: { signInWith: ["github", "google"], signUp: "open", termsUrl: "https://app.example.com/terms", privacyUrl: null } });

      const first = browser();
      const begun = await first.send("POST", "/api/github", {});
      assert.equal(begun.status, 200);
      const away = first.cookie ?? "";
      assert.match(away, /^__Host-reincarn8_github=[\w-]{43}\.[\w-]{43}$/);
      const back = await first.send("GET", harness.github.yes(String(begun.body.url), ASHA));
      assert.deepEqual([back.status, back.location], [303, "/sign-in"]);
      assert.match(first.cookie ?? "", /^__Host-reincarn8_session=[\w-]{43}$/, "and what it took to GitHub is gone");

      const account = (await first.send("GET", "/api/account")).body;
      assert.deepEqual([account.user?.name, account.user?.email, account.signIns], ["Asha Rao", "asha-rao@example.com", [{ at: "github", as: "asha-rao" }]]);
      const mine = await listed(first);
      assert.deepEqual(mine.workspaces.map(({ name, role }) => [name, role]), [["Asha Rao’s workspace", "owner"]]);
      assert.deepEqual(mine.projects.map(({ name }) => name), ["default"]);

      // What they changed here stays, and what changed at GitHub comes along.
      assert.equal((await first.send("PATCH", "/api/account", { name: "Asha" })).status, 200);
      const later = browser();
      assert.equal(await later.throughGitHub({ ...ASHA, login: "asha", emails: [{ email: "a@new.example", primary: true, verified: true }] }), "/sign-in");
      const again = (await later.send("GET", "/api/account")).body;
      assert.deepEqual([again.user?.id, again.user?.name, again.user?.email, again.signIns], [account.user?.id, "Asha", "a@new.example", [{ at: "github", as: "asha" }]]);
      assert.deepEqual(await listed(later), mine);

      // The login she gave up is someone else's now. So is the account that comes with it.
      const other = await signUp(harness, person(99, "asha-rao", "Not Asha"));
      assert.equal(await other.browser.who(), "Not Asha");
      assert.notEqual(other.workspace, mine.workspaces[0]?.id);

      // No token, code or secret of GitHub's is kept.
      const everything = JSON.stringify((await pool.query("SELECT * FROM users")).rows);
      assert.ok(!/gho_|code-|s3cr3t/.test(everything), everything);
    });

    test("only the browser that began a sign-in can finish it, once", async (t) => {
      const { browser, github, pool } = await start(t, { signUp: "open" });
      const begin = async (who: Browser) => github.yes(String((await who.send("POST", "/api/github", {})).body.url), ASHA);

      // Someone else's link back, which would sign this person in to their account.
      const attacker = browser();
      const trap = await begin(attacker);
      const victim = browser();
      assert.equal((await victim.send("GET", trap)).location, "/sign-in?problem=expired&at=github", "with nothing begun");
      await begin(victim);
      assert.equal((await victim.send("GET", trap)).location, "/sign-in?problem=expired&at=github", "with a sign-in of their own");
      assert.deepEqual([await victim.who(), victim.cookie], [undefined, undefined]);

      // The same link twice, as after the browser's Back.
      const mine = browser();
      const path = await begin(mine);
      const held = mine.cookie;
      assert.equal((await mine.send("GET", path)).location, "/sign-in");
      assert.equal((await mine.send("GET", path)).location, "/sign-in?problem=expired&at=github");
      assert.equal(await mine.who(), "Asha Rao", "which does not sign them out");
      const thief = browser();
      thief.cookie = held;
      assert.equal((await thief.send("GET", path)).location, "/sign-in?problem=expired&at=github", "GitHub takes a code once");
      assert.equal(await count(pool, "sessions"), 1);

      // Broken cookies and addresses.
      for (const [cookie, query] of [
        ["", ""],
        [`${"a".repeat(43)}.${"b".repeat(43)}`, `?code=x&state=${"c".repeat(43)}`],
        [`${"a".repeat(43)}.${"b".repeat(43)}.not-an-invite`, `?code=x&state=${"a".repeat(43)}`],
        [`${"a".repeat(43)}.${"b".repeat(43)}`, `?code=x&state=${"a".repeat(43)}&state=${"a".repeat(43)}`],
      ]) {
        const odd = browser();
        odd.cookie = `__Host-reincarn8_github=${cookie}`;
        assert.equal((await odd.send("GET", `${callbackPath("github")}${query}`)).location, "/sign-in?problem=expired&at=github", query);
      }

      // Another site's page can not begin one.
      const refused = await browser().send("POST", "/api/github", {}, { "sec-fetch-site": "cross-site" });
      assert.equal(refused.status, 403);
      assert.equal((await browser().send("POST", "/api/github", { next: "https://evil.example" })).status, 400);
    });

    test("what goes wrong at GitHub brings them back with a reason, and stores nothing", async (t) => {
      const { browser, github, pool } = await start(t, { signUp: "open" });
      const errors = t.mock.method(console, "error", () => {});
      const back = async (query: (state: string) => string) => {
        const who = browser();
        const { url } = (await who.send("POST", "/api/github", {})).body;
        const state = new URL(String(url)).searchParams.get("state") ?? "";
        return (await who.send("GET", `${callbackPath("github")}?${query(state)}`)).location;
      };
      assert.equal(await back((state) => `error=access_denied&state=${state}`), "/sign-in?problem=cancelled&at=github");
      assert.equal(errors.mock.callCount(), 0);
      assert.equal(await back((state) => `error=redirect_uri_mismatch&state=${state}`), "/sign-in?problem=unreachable&at=github");
      assert.equal(await back((state) => `error=%0AFake+log+line&state=${state}`), "/sign-in?problem=unreachable&at=github");
      assert.equal(await back((state) => `code=never-one&state=${state}`), "/sign-in?problem=expired&at=github");
      assert.equal(await browser().throughGitHub({ ...ASHA, emails: [] }), "/sign-in?problem=email&at=github");
      github.instead = () => new Response("", { status: 503 });
      assert.equal(await browser().throughGitHub(ASHA), "/sign-in?problem=unreachable&at=github");
      assert.deepEqual(
        errors.mock.calls.map(({ arguments: [message] }) => String(message).slice(0, 80)),
        [
          "Signing in with GitHub failed: it sent someone back with redirect_uri_mismatch",
          "Signing in with GitHub failed: it sent someone back with no code",
          "Signing in with GitHub failed: /login/oauth/access_token: Unexpected end of JSON",
        ].map((message) => message.slice(0, 80)),
      );
      assert.deepEqual([await count(pool, "users"), await count(pool, "sessions")], [0, 0]);
    });

    test("wrong codes from one address are limited before GitHub is asked again", async (t) => {
      const { browser, github } = await start(t, { signUp: "open", wrongPerMinute: 2 });
      const guess = async () => {
        const who = browser();
        const { url } = (await who.send("POST", "/api/github", {})).body;
        return (await who.send("GET", `${callbackPath("github")}?code=guess&state=${new URL(String(url)).searchParams.get("state")}`)).location;
      };
      assert.deepEqual([await guess(), await guess(), await guess()], ["/sign-in?problem=expired&at=github", "/sign-in?problem=expired&at=github", "/sign-in?problem=limited&at=github"]);
      assert.equal(github.asked.length, 2);
    });

    test("an address does not lead into an account that has it: not one with a password, nor someone else's", async (t) => {
      const harness = await start(t, { signUp: "open" });
      const { pool, repository } = harness;
      await pool.query("INSERT INTO users (name, email, password_hash) VALUES ('Old Asha', 'asha-rao@example.com', $1)", [await hashPassword(OWNER.password)]);
      const asha = await signUp(harness, ASHA);
      assert.equal(await asha.browser.who(), "Asha Rao");
      const same = await signUp(harness, person(55, "someone", "Someone", "asha-rao@example.com"));
      assert.notEqual(same.workspace, asha.workspace);
      assert.equal(await count(pool, "users"), 3);

      // And the other way round: nothing here gives an account from GitHub a password.
      const reset = await createResetToken(repository, "asha-rao@example.com");
      assert.equal(reset?.user.name, "Old Asha");
      assert.equal((await repository.findCredentials("asha-rao@example.com"))?.id, reset?.user.id);
      assert.equal(await createResetToken(repository, "mira@example.com"), null);
      await assert.rejects(pool.query("UPDATE users SET password_hash = 'x' WHERE github_id IS NOT NULL"), /users_sign_in_chk/);
      for (const [method, route] of [
        ["POST", "/api/sign-in"],
        ["POST", "/api/setup"],
        ["POST", "/api/reset"],
        ["POST", "/api/reset/check"],
        ["POST", "/api/account/password"],
        ["POST", `/api/workspaces/${asha.workspace}/people/${reset?.user.id}/reset-link`],
      ] as const) {
        assert.equal((await asha.browser.send(method, route, {})).status, 404, `${method} ${route}`);
      }
    });

    test("an invite adds someone new, someone who comes back, and someone signed in; each once", async (t) => {
      const harness = await start(t, { signUp: "open" });
      const { browser, pool } = harness;
      const asha = await signUp(harness, ASHA);
      const invite = () => inviteTo(asha.browser, asha.workspace);
      const joined = `/sign-in?joined=${asha.workspace}`;

      // Someone new: no workspace of their own yet, as they came for this one.
      const forDev = await invite();
      assert.deepEqual((await browser().send("POST", "/api/join/check", { token: forDev })).body, { invitedBy: "Asha Rao", workspace: "Asha Rao’s workspace" });
      const dev = browser();
      assert.equal(await dev.throughGitHub(DEV, forDev), joined);
      assert.deepEqual((await listed(dev)).workspaces, [{ id: asha.workspace, name: "Asha Rao’s workspace", role: "member" }]);
      assert.equal((await browser().send("POST", "/api/github", { invite: forDev })).status, 404, "used");

      // Someone with an account, signed out.
      const mira = await signUp(harness, MIRA);
      const again = browser();
      assert.equal(await again.throughGitHub(MIRA, await invite()), joined);
      assert.deepEqual((await listed(again)).workspaces.map(({ role }) => role), ["owner", "member"]);
      assert.deepEqual((await listed(again)).workspaces[0]?.id, mira.workspace);

      // Someone signed in: as who they are, or as someone else, whom GitHub then asks for.
      const ravi = await signUp(harness, person(10, "ravi", "Ravi"));
      const forRavi = await invite();
      const prompt = async (who: Browser) =>
        new URL(String((await who.send("POST", "/api/github", { invite: forRavi })).body.url)).searchParams.get("prompt");
      assert.deepEqual([await prompt(browser()), await prompt(ravi.browser)], [null, "select_account"]);
      assert.equal((await browser().send("POST", "/api/join", { token: forRavi })).status, 401);
      assert.deepEqual((await ravi.browser.send("POST", "/api/join", { token: forRavi })).body, { workspaceId: asha.workspace });
      assert.equal((await ravi.browser.send("POST", "/api/join", { token: forRavi })).status, 404, "used");

      // Whoever is in already leaves it for the one it was meant for.
      const kept = await invite();
      assert.equal((await ravi.browser.send("POST", "/api/join", { token: kept })).status, 200);
      assert.equal(await browser().throughGitHub(ASHA, kept), joined);
      const people = (await asha.browser.send("GET", `/api/workspaces/${asha.workspace}/people`)).body as unknown as {
        people: Array<{ name: string; role: string }>;
        invites: unknown[];
      };
      assert.deepEqual(people.people.map(({ name, role }) => [name, role]), [["Asha Rao", "owner"], ["Dev Mehta", "member"], ["mira", "member"], ["Ravi", "member"]]);
      assert.equal(people.invites.length, 1);

      // Cancelled while they were away at GitHub: back to the invite's page, and no account is made.
      const late = browser();
      const { url } = (await late.send("POST", "/api/github", { invite: kept })).body;
      const path = harness.github.yes(String(url), person(11, "kiran", "Kiran"));
      await pool.query("DELETE FROM account_links");
      assert.equal((await late.send("GET", path)).location, `/join?problem=invite&at=github#${kept}`);
      assert.deepEqual([await late.who(), await count(pool, "users")], [undefined, 4]);
    });

    test("an owner cannot give a member who comes from GitHub a password", async (t) => {
      const harness = await start(t, { signUp: "open" });
      const asha = await signUp(harness, ASHA);
      const dev = harness.browser();
      await dev.throughGitHub(DEV, await inviteTo(asha.browser, asha.workspace));
      const devId = (await dev.send("GET", "/api/session")).body.user?.id ?? "";
      await assert.rejects(createPeopleService(harness.pool).resetLink(asha.workspace, devId), /signs in with GitHub/);
    });

    test("with sign-up for the invited alone, others are turned away and nothing about them is kept", async (t) => {
      const harness = await start(t, { signUp: "invited" });
      const { browser, pool } = harness;
      assert.deepEqual((await browser().send("GET", "/api/session")).body.shared, { signInWith: ["github", "google"], signUp: "invited", termsUrl: "https://app.example.com/terms", privacyUrl: null });
      assert.equal(await browser().throughGitHub(ASHA), "/sign-in?problem=closed&at=github");
      assert.deepEqual([await count(pool, "users"), await count(pool, "sessions")], [0, 0]);

      // Someone who was here before still gets in, and can invite.
      const { rows } = await pool.query<{ id: string }>("INSERT INTO users (name, email, github_id, github_login) VALUES ('Asha', 'a@example.com', 7, 'asha') RETURNING id");
      const workspace = await pool.query<{ id: string }>("INSERT INTO workspaces (name) VALUES ('Asha’s') RETURNING id");
      const id = workspace.rows[0]?.id ?? "";
      await pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [id, rows[0]?.id]);
      const asha = browser();
      assert.equal(await asha.throughGitHub(ASHA), "/sign-in");
      assert.equal(await browser().throughGitHub(DEV, await inviteTo(asha, id)), `/sign-in?joined=${id}`);
    });

    test("twice at once, a new person gets one account and one workspace", async (t) => {
      const { browser, github, pool } = await start(t, { signUp: "open" });
      const browsers = Array.from({ length: 6 }, () => browser());
      const paths = await Promise.all(browsers.map(async (who) => github.yes(String((await who.send("POST", "/api/github", {})).body.url), ASHA)));
      const back = await Promise.all(browsers.map((who, index) => who.send("GET", paths[index] ?? "")));
      assert.deepEqual(back.map(({ location }) => location), Array(6).fill("/sign-in"));
      assert.deepEqual([await count(pool, "users"), await count(pool, "sessions")], [1, 6]);
      assert.equal((await pool.query("SELECT 1 FROM workspaces WHERE NOT is_default")).rows.length, 1);
    });

    test("workspaces: made, renamed, left and deleted, and nobody is left without one", async (t) => {
      const harness = await start(t, { signUp: "open" });
      const { browser, pool } = harness;
      const asha = await signUp(harness, ASHA);
      const made = await asha.browser.send("POST", "/api/workspaces", { name: "Client work" });
      assert.equal(made.status, 201);
      const second = (made.body.workspace as { id: string }).id;
      assert.deepEqual((await listed(asha.browser)).projects.filter(({ workspaceId }) => workspaceId === second).map(({ name }) => name), ["default"]);
      assert.equal((await asha.browser.send("PATCH", `/api/workspaces/${second}`, { name: "Kiran’s shop" })).status, 204);
      assert.equal((await asha.browser.send("PATCH", `/api/workspaces/${second}`, { name: " " })).status, 400);

      // Mira has a workspace of her own; Dev has only this one.
      const mira = await signUp(harness, MIRA);
      await mira.browser.send("POST", "/api/join", { token: await inviteTo(asha.browser, second) });
      const dev = browser();
      await dev.throughGitHub(DEV, await inviteTo(asha.browser, second));
      const project = (await listed(asha.browser)).projects.find(({ workspaceId }) => workspaceId === second)?.id ?? "";
      assert.equal((await mira.browser.send("POST", `/api/projects/${project}/keys`, { name: "ci" })).status, 201);
      await addRun(harness, project);
      assert.deepEqual((await asha.browser.send("GET", `/api/workspaces/${second}`)).body, { contents: { people: 3, projects: 1, runs: 1, keys: 1 } });

      // Members run nothing, and leave as they please, unless it is their only one.
      for (const [method, body] of [["GET"], ["PATCH", { name: "Mine" }], ["DELETE"]] as const) {
        assert.equal((await mira.browser.send(method, `/api/workspaces/${second}`, body)).status, 403, method);
      }
      const stuck = await dev.send("POST", `/api/workspaces/${second}/leave`);
      assert.deepEqual([stuck.status, stuck.body.error?.code], [409, "ONLY_WORKSPACE"]);
      const owner = await asha.browser.send("POST", `/api/workspaces/${second}/leave`);
      assert.deepEqual([owner.status, owner.body.error?.code], [409, "OWNS_WORKSPACE"]);
      assert.equal((await mira.browser.send("POST", `/api/workspaces/${second}/leave`)).status, 204);
      assert.equal((await mira.browser.send("POST", `/api/workspaces/${second}/leave`)).status, 404);
      const keys = (await asha.browser.send("GET", `/api/projects/${project}/keys`)).body.keys as Array<{ madeBy: string }>;
      assert.deepEqual(keys.map(({ madeBy }) => madeBy), ["mira"], "whose key goes on working");

      // Deleted with all that is in it, and the account of whoever was only there.
      assert.equal((await asha.browser.send("DELETE", `/api/workspaces/${second}`)).status, 204);
      assert.equal((await pool.query("SELECT 1 FROM traces")).rows.length, 0);
      assert.equal((await pool.query("SELECT 1 FROM projects WHERE workspace_id = $1", [second])).rows.length, 0);
      assert.deepEqual([await dev.who(), await mira.browser.who(), await asha.browser.who()], [undefined, "mira", "Asha Rao"]);
      const last = await asha.browser.send("DELETE", `/api/workspaces/${asha.workspace}`);
      assert.deepEqual([last.status, last.body.error?.code], [409, "ONLY_WORKSPACE"]);
      assert.equal(await dev.throughGitHub(DEV), "/sign-in", "who can start afresh");
      assert.deepEqual((await listed(dev)).workspaces.map(({ name }) => name), ["Dev Mehta’s workspace"]);
    });

    test("one person can own only so many workspaces", async (t) => {
      const harness = await start(t, { signUp: "open" });
      const { browser } = await signUp(harness, ASHA);
      const answers = await Promise.all(Array.from({ length: DEFAULT_WORKSPACES_PER_PERSON + 2 }, (_, index) => browser.send("POST", "/api/workspaces", { name: `w${index}` })));
      assert.equal(answers.filter(({ status }) => status === 201).length, DEFAULT_WORKSPACES_PER_PERSON - 1);
      assert.equal(answers.filter(({ body }) => body.error?.code === "TOO_MANY_WORKSPACES").length, 3);
    });

    test("deleting an account takes its workspaces along, and leaves no name in those of others", async (t) => {
      const harness = await start(t, { signUp: "open" });
      const { pool } = harness;
      const asha = await signUp(harness, ASHA);
      const dev = await signUp(harness, DEV);
      await dev.browser.send("POST", "/api/join", { token: await inviteTo(asha.browser, asha.workspace) });
      await dev.browser.send("POST", `/api/projects/${asha.project}/keys`, { name: "ci" });
      await addRun(harness, dev.project);
      await addRun(harness, asha.project);

      assert.equal((await dev.browser.send("DELETE", "/api/account")).status, 204);
      assert.equal(await dev.browser.who(), undefined);
      assert.deepEqual((await pool.query("SELECT project_id FROM traces")).rows, [{ project_id: asha.project }]);
      assert.equal((await pool.query("SELECT 1 FROM workspaces WHERE id = $1", [dev.workspace])).rows.length, 0);
      const keys = (await asha.browser.send("GET", `/api/projects/${asha.project}/keys`)).body.keys as Array<{ madeBy: string }>;
      assert.deepEqual(keys.map(({ madeBy }) => madeBy), ["a deleted account"]);
      for (const { table } of (await pool.query<{ table: string }>("SELECT table_name AS table FROM information_schema.tables WHERE table_schema = 'public'")).rows) {
        const rows = JSON.stringify((await pool.query(`SELECT * FROM ${table}`)).rows);
        assert.ok(!/Dev|dev-m/.test(rows), `${table}: ${rows}`);
      }
      assert.deepEqual((await listed(asha.browser)).workspaces.map(({ id }) => id), [asha.workspace]);
    });

    test("deleting, joining and leaving at once: nobody ends up in no workspace, and nothing fails for want of a lock", async (t) => {
      const harness = await start(t, { signUp: "open" });
      const { browser, pool } = harness;
      const asha = await signUp(harness, ASHA);
      const people = await Promise.all([20, 21, 22, 23].map((id) => signUp(harness, person(id, `p${id}`, `P${id}`))));
      for (let round = 0; round < 3; round += 1) {
        const team = ((await asha.browser.send("POST", "/api/workspaces", { name: "Team" })).body.workspace as { id: string }).id;
        const invites = await Promise.all(people.map(() => inviteTo(asha.browser, team)));
        const [first, ...rest] = invites;
        await people[0]?.browser.send("POST", "/api/join", { token: first });
        const newcomer = browser();
        const begun = harness.github.yes(String((await newcomer.send("POST", "/api/github", { invite: await inviteTo(asha.browser, team) })).body.url), person(40 + round, `n${round}`, "New"));
        const done = await Promise.all([
          asha.browser.send("DELETE", `/api/workspaces/${team}`),
          people[0]?.browser.send("POST", `/api/workspaces/${team}/leave`),
          newcomer.send("GET", begun),
          ...rest.map((token, index) => people[index + 1]?.browser.send("POST", "/api/join", { token })),
        ]);
        assert.equal(done[0]?.status, 204);
        assert.ok(done.every((reply) => (reply?.status ?? 500) < 500), JSON.stringify(done));
        assert.notEqual(done[2]?.location, "/sign-in?problem=server&at=github");
      }
      const without = await pool.query("SELECT name FROM users AS u WHERE NOT EXISTS (SELECT 1 FROM workspace_members WHERE user_id = u.id)");
      assert.deepEqual(without.rows, []);
      assert.equal((await pool.query("SELECT 1 FROM users WHERE name LIKE 'P2%'")).rows.length, 4);
    });

    test("nobody reads or changes a workspace they are not in, by any of these routes either", async (t) => {
      const harness = await start(t, { signUp: "open" });
      const asha = await signUp(harness, ASHA);
      const dev = await signUp(harness, DEV);
      await addRun(harness, asha.project);
      const key = (await asha.browser.send("POST", `/api/projects/${asha.project}/keys`, { name: "ci" })).body as unknown as { listed: { id: string } };
      await inviteTo(asha.browser, asha.workspace);
      const { invites } = (await asha.browser.send("GET", `/api/workspaces/${asha.workspace}/people`)).body as unknown as { invites: Array<{ id: string }> };
      const ashaId = (await asha.browser.send("GET", "/api/session")).body.user?.id ?? "";
      const webhookUrl = "https://hooks.slack.com/services/T0AB/B0CD/x1Y2z3";
      const { alert } = (await asha.browser.send("POST", `/api/projects/${asha.project}/alerts`, { metric: "failed", atLeast: "1", per: "hour", agent: "", webhookUrl }))
        .body as unknown as { alert: { id: string } };
      const routes = routesWithIds({ shared: { publicUrl: "https://app.example.com", providers: {} } as SharedServer });
      assert.equal(routes.length, 30, "every route about a thing with an id");
      const state = async () =>
        JSON.stringify([
          await listed(asha.browser),
          (await asha.browser.send("GET", `/api/projects/${asha.project}/keys`)).body,
          (await asha.browser.send("GET", `/api/workspaces/${asha.workspace}/people`)).body.invites,
          (await harness.pool.query("SELECT user_id, role FROM workspace_members ORDER BY user_id, role")).rows,
          (await harness.pool.query("SELECT project_id, trace_id FROM traces")).rows,
          (await harness.pool.query("SELECT id, project_id FROM alerts")).rows,
        ]);
      const before = await state();
      for (const { method, path } of routes) {
        const route = path
          .replace(":workspaceId", asha.workspace)
          .replace(":projectId", asha.project)
          .replace(":personId", ashaId)
          .replace(":inviteId", invites[0]?.id ?? "")
          .replace(":keyId", key.listed.id)
          .replace(":alertId", alert.id)
          .replace(":traceId", TRACE)
          .replace(/\/traces$/, "/traces?olderThanDays=0");
        const refused = await dev.browser.send(method, `/api${route}`, method === "POST" || method === "PATCH" ? { name: "mine now" } : undefined);
        assert.deepEqual([refused.status, refused.body.error?.code], [404, "NOT_FOUND"], `${method} ${path}`);
      }
      assert.equal(await state(), before, "and none of it changed anything");
      for (const [method, route] of [["POST", "/api/workspaces"], ["DELETE", "/api/account"], ["PATCH", "/api/account"], ["POST", "/api/join"]] as const) {
        assert.equal((await harness.browser().send(method, route, {})).status, 401, `${method} ${route}, signed out`);
      }
    });
  },
);
