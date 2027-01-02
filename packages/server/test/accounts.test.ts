import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";

import { createApp, type AppDeps, type V1Deps } from "../src/app";
import type { User } from "../src/modules/accounts/accounts.repo";
import type { AccountsService } from "../src/modules/accounts/accounts.service";
import { fields, parseForm } from "../src/modules/accounts/accounts.validation";
import type { AlertsService } from "../src/modules/alerts/alerts.service";
import type { KeysService } from "../src/modules/accounts/keys.service";
import type { PeopleService } from "../src/modules/accounts/people.service";
import type { RunsService } from "../src/modules/accounts/runs.service";
import type { SamplesService } from "../src/modules/samples/samples.service";
import type { SharedRunsService } from "../src/modules/accounts/shared-runs.service";
import type { ScoresService } from "../src/modules/scores/scores.service";
import type { WorkspacesService } from "../src/modules/accounts/workspaces.service";
import type { UsageService } from "../src/modules/usage/usage.service";
import { hashPassword, verifyAgainstNoAccount, verifyPassword } from "../src/modules/accounts/password";
import { createToken, hashToken, isWellFormedToken } from "../src/modules/accounts/tokens";
import { RateLimitedError, UnauthorizedError, ValidationError } from "../src/shared/errors";

/** Accounts without a database: accounts.integration.test.ts has the ones that need it. */

const PROJECT = "3f0f4c9e-6f5d-4d7e-9a51-0f4f6f9f2a10";
const WORKSPACE = "7d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const KEY = `at_${"k".repeat(43)}`;
const PASSWORD = "correct horse battery";
const ASHA: User = { id: "0b8f7a52-3c1e-4b7a-9d51-2f4f6f9f2a11", name: "Asha", email: "asha@example.com" };

/** No count runs down during a test, however slow the machine. */
const STOPPED = { now: () => 1_000_000 };

const unused = async (): Promise<never> => {
  throw new Error("not used by these tests");
};

/** Keys and people, which only accounts.integration.test.ts uses. */
const NONE = new Proxy({} as KeysService & PeopleService & WorkspacesService & RunsService & SamplesService & SharedRunsService & ScoresService & UsageService & AlertsService, { get: () => unused });

interface Harness {
  url: string;
  session: string;
  /** Password checks the service was asked for. */
  attempts: () => number;
  projectsRead: string[];
}

async function start(t: TestContext, deps: Omit<AppDeps, "v1" | "accounts"> = {}, wrongPerMinute = 3): Promise<Harness> {
  const { token: session } = createToken();
  let attempts = 0;
  const projectsRead: string[] = [];
  const accounts: AccountsService = {
    setupNeeded: async () => false,
    createOwner: unused,
    signIn: async ({ email, password }) => {
      attempts += 1;
      if (email !== ASHA.email || password !== PASSWORD) {
        throw new UnauthorizedError("That email and password don't match an account here.");
      }
      return { user: ASHA, sessionToken: session };
    },
    signOut: async () => undefined,
    signOutEverywhere: async () => undefined,
    findUser: async (token) => (token === session ? ASHA : null),
    otherSessions: unused,
    updateAccount: async (user, form) => ({ ...user, ...form }),
    changePassword: unused,
    resetLinkWorks: async () => false,
    resetPassword: unused,
    workspacesOf: async () => ({
      workspaces: [{ id: WORKSPACE, name: "Main", role: "owner" }],
      projects: [{ id: PROJECT, workspaceId: WORKSPACE, name: "default", lastRunAt: null }],
    }),
    roleIn: async (_user, id) => (id === WORKSPACE ? "owner" : null),
    addProject: unused,
    findProjectOfTrace: unused,
    canReadProject: async (_user, id) => id === PROJECT,
  };
  const v1: V1Deps = {
    findProjectIdByApiKey: async (key: string) => (key === KEY ? PROJECT : null),
    ingestSpans: async (_projectId: string, spans: readonly unknown[]) => ({ accepted: spans.length }),
    listTraces: async (projectId: string) => {
      projectsRead.push(projectId);
      return { traces: [], nextCursor: null };
    },
    getTraceDetail: unused,
    getTraceOutline: unused,
    getSpan: unused,
    getCassette: unused,
    getDiff: unused,
    ingestMaxBodyBytes: 100_000,
  } as unknown as V1Deps;
  const server = createApp({ ...deps, v1, accounts: { accounts, keys: NONE, people: NONE, workspaces: NONE, runs: NONE, samples: NONE, sharedRuns: NONE, scores: NONE, usage: NONE, alerts: NONE, signInLimits: { wrongPerMinute, clock: STOPPED } } }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, session, attempts: () => attempts, projectsRead };
}

const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

const errorOf = async (response: Response) =>
  ((await response.json()) as { error: { code: string; message: string; details?: unknown } }).error;

// --- Passwords and tokens ---

test("a password is checked against its own hash, however its accents are composed", async () => {
  const stored = await hashPassword("caf\u00e9 au lait 42");
  assert.match(stored, /^scrypt\$32768\$8\$3\$[\w-]{22}\$[\w-]{43}$/);
  assert.equal(await verifyPassword("cafe\u0301 au lait 42", stored), true);
  assert.equal(await verifyPassword("cafe au lait 42", stored), false);
  assert.notEqual(await hashPassword("caf\u00e9 au lait 42"), stored, "each hash has a salt of its own");
  assert.equal(await verifyAgainstNoAccount(PASSWORD), false);
});

test("a hash with other parameters is still checked, and one of another format is an error", async () => {
  // scrypt("password", "NaCl", N=1024, r=8, p=16), RFC 7914 section 12.
  const rfc = Buffer.from(
    "fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e77376634b3731622eaf30d92e22a3886ff109279d9830dac727afb94a83ee6d8360cbdfa2cc0640",
    "hex",
  ).toString("base64url");
  const stored = `scrypt$1024$8$16$${Buffer.from("NaCl").toString("base64url")}$${rfc}`;
  assert.equal(await verifyPassword("password", stored), true);
  assert.equal(await verifyPassword("Password", stored), false);
  await assert.rejects(verifyPassword("password", "$2b$10$abc"), /format this version does not know/);
});

test("password checks take turns: past the queue, a 429 at once, and every earlier one finishes", async () => {
  const stored = await hashPassword(PASSWORD);
  const checks = await Promise.allSettled(Array.from({ length: 26 }, () => verifyPassword(PASSWORD, stored)));
  const refused = checks.filter((check) => check.status === "rejected");
  assert.equal(refused.length, 26 - 22);
  assert.ok(refused.every((check) => check.reason instanceof RateLimitedError));
  assert.ok(checks.every((check) => check.status === "rejected" || check.value));
  assert.equal(await verifyPassword(PASSWORD, stored), true, "and the queue is free again");
});

test("a token is 32 random bytes, and anything else is refused before a lookup", () => {
  const { token, tokenHash } = createToken();
  assert.equal(isWellFormedToken(token), true);
  assert.equal(tokenHash, hashToken(token));
  for (const wrong of ["", token.slice(1), `${token}a`, `${token.slice(1)}=`, undefined, [token]]) {
    assert.equal(isWellFormedToken(wrong), false);
  }
});

// --- Forms ---

test("a form names every field that is wrong at once, and never repeats what was typed", () => {
  const shape = { name: fields.name, email: fields.email, password: fields.newPassword };
  assert.deepEqual(parseForm({ name: " Asha ", email: " Asha@Example.COM ", password: " twelve chars " }, shape), {
    name: "Asha",
    email: "asha@example.com",
    password: " twelve chars ",
  });
  assert.throws(
    () => parseForm({ name: " ", email: "asha", password: "short-one" }, shape),
    (error: unknown) => {
      assert.ok(error instanceof ValidationError);
      assert.deepEqual(
        (error.details as Array<{ field: string }>).map(({ field }) => field),
        ["name", "email", "password"],
      );
      assert.equal(JSON.stringify([error.message, error.details]).includes("short-one"), false);
      return true;
    },
  );
  for (const body of [undefined, null, "x", [], { password: "a".repeat(20) }]) {
    assert.throws(() => parseForm(body, shape), ValidationError);
  }
  // A misspelt field may hold a password, so it is not repeated either.
  assert.throws(
    () => parseForm({ name: "A", email: "a@b", password: PASSWORD, hunter2hunter2: "" }, shape),
    /^ValidationError: Send only these fields: name, email, password$/,
  );
  // An inherited property is not a field the person sent.
  assert.throws(() => parseForm(Object.create({ name: "A", email: "a@b", password: PASSWORD }), shape), ValidationError);
});

test("an email is ASCII with one @, and a name has no control characters", () => {
  const ok = (field: "name" | "email", value: unknown) => {
    try {
      parseForm({ [field]: value }, { [field]: fields[field] });
      return true;
    } catch {
      return false;
    }
  };
  for (const email of ["a@b", "asha.k+r8@mail.example.co.in", "asha@localhost"]) {
    assert.equal(ok("email", email), true, email);
  }
  for (const email of ["", "a", "@b", "a@", "a@b@c", "a b@c", "\u0430sha@example.com", `${"a".repeat(250)}@b.co`, 7, ["a@b"]]) {
    assert.equal(ok("email", email), false, String(email));
  }
  assert.equal(ok("name", "\u0906\u0936\u093e"), true);
  assert.equal(ok("name", "Asha\nOwner"), false);
  assert.equal(ok("name", "a".repeat(81)), false);
});

// --- The cookie ---

test("signing in sets a cookie no script or other site can use, Secure and __Host- over HTTPS", async (t) => {
  const { url, session } = await start(t, { trustProxyHops: 1 });
  const form = { email: ASHA.email, password: PASSWORD };
  const plain = await fetch(`${url}/api/sign-in`, json(form));
  assert.equal(plain.status, 200);
  assert.deepEqual(await plain.json(), { user: ASHA });
  assert.match(
    plain.headers.getSetCookie().join("\n"),
    new RegExp(`^reincarn8_session=${session}; Max-Age=2592000; Path=/; Expires=[^;]+; HttpOnly; SameSite=Strict$`),
  );
  // A proxy the server trusts, and one it was not told about.
  const overHttps: Array<Record<string, string>> = [
    { "x-forwarded-proto": "https" },
    { origin: "https://r8.example.com", "sec-fetch-site": "same-origin" },
  ];
  for (const headers of overHttps) {
    const secure = await fetch(`${url}/api/sign-in`, json(form, headers));
    assert.match(
      secure.headers.getSetCookie().join("\n"),
      new RegExp(`^__Host-reincarn8_session=${session}; Max-Age=2592000; Path=/; Expires=[^;]+; HttpOnly; Secure; SameSite=Strict$`),
    );
  }

  const who = async (headers: Record<string, string>) =>
    ((await (await fetch(`${url}/api/session`, { headers })).json()) as { user: User | null }).user?.name;
  assert.equal(await who({ cookie: `other=1; reincarn8_session=${session}` }), "Asha");
  assert.equal(await who({ cookie: `__Host-reincarn8_session=${session}` }), "Asha");
  assert.equal(await who({ cookie: `xreincarn8_session=${session}` }), undefined);
  // Over HTTPS another host of the domain can set the plain name, so it counts for nothing.
  assert.equal(await who({ cookie: `reincarn8_session=${session}`, "x-forwarded-proto": "https" }), undefined);
});

test("a cookie that is no session any more is cleared", async (t) => {
  const { url } = await start(t);
  const response = await fetch(`${url}/api/session`, { headers: { cookie: `reincarn8_session=${createToken().token}` } });
  assert.deepEqual(await response.json(), { user: null, setupNeeded: false, github: null });
  assert.match(response.headers.getSetCookie().join("\n"), /^reincarn8_session=; Path=\/; Expires=Thu, 01 Jan 1970/);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

// --- Other sites' pages ---

test("a page of another origin cannot use /api, whatever REINCARN8_CORS_ORIGINS allows", async (t) => {
  const { url, attempts } = await start(t, { corsOrigins: "*" });
  const { host } = new URL(url);
  const form = { email: ASHA.email, password: PASSWORD };
  const refused: Array<Record<string, string>> = [
    { "sec-fetch-site": "cross-site", origin: "https://evil.example" },
    { "sec-fetch-site": "same-site", origin: "http://127.0.0.1:3000" },
    { origin: "http://127.0.0.1:3000" },
    { origin: "https://evil.example" },
    { origin: "null" },
    { origin: `http://${host}.evil.example` },
  ];
  for (const headers of refused) {
    const response = await fetch(`${url}/api/sign-in`, json(form, headers));
    assert.equal(response.status, 403, JSON.stringify(headers));
    assert.equal((await errorOf(response)).code, "FORBIDDEN");
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    assert.deepEqual(response.headers.getSetCookie(), []);
  }
  assert.equal(attempts(), 0);
  // A preflight, a read and a path that is not there: none says the other origin may.
  for (const [path, method] of [["/api/sign-in", "OPTIONS"], ["/api/session", "GET"], ["/api/nothing", "GET"]] as const) {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
    });
    assert.equal(response.headers.get("access-control-allow-origin"), null, `${method} ${path}`);
  }
  const pricing = await fetch(`${url}/v1/pricing`, { headers: { authorization: `Bearer ${KEY}`, origin: "https://evil.example" } });
  assert.equal(pricing.headers.get("access-control-allow-origin"), "*", "/v1 is as it was");

  // Without a browser, the server's own page, and that page through a proxy that rewrites Host.
  const allowed: Array<Record<string, string>> = [
    {},
    { origin: `http://${host}` },
    { "sec-fetch-site": "same-origin", origin: "http://localhost:5173" },
  ];
  for (const headers of allowed) {
    assert.equal((await fetch(`${url}/api/sign-in`, json(form, headers))).status, 200, JSON.stringify(headers));
  }
});

test("only JSON is read, up to 10 kB, and a path that is not there is a JSON 404", async (t) => {
  const { url, attempts } = await start(t);
  const typed = `email=${ASHA.email}&password=${PASSWORD}`;
  for (const type of ["application/x-www-form-urlencoded", "text/plain"]) {
    const response = await fetch(`${url}/api/sign-in`, { method: "POST", headers: { "content-type": type }, body: typed });
    assert.equal(response.status, 400, type);
  }
  assert.equal((await fetch(`${url}/api/sign-in`, json({ email: "a".repeat(20_000), password: "b" }))).status, 413);
  assert.equal(attempts(), 0);
  const missing = await fetch(`${url}/api/nothing-here`, { headers: { accept: "text/html" } });
  assert.equal(missing.status, 404);
  assert.equal((await errorOf(missing)).code, "NOT_FOUND");
});

// --- Limits ---

test("wrong passwords are limited per address, and right ones do not count", async (t) => {
  const { url, attempts } = await start(t);
  for (let i = 0; i < 6; i++) {
    assert.equal((await fetch(`${url}/api/sign-in`, json({ email: ASHA.email, password: PASSWORD }))).status, 200);
  }
  const tries = [];
  for (let i = 0; i < 5; i++) {
    tries.push(await fetch(`${url}/api/sign-in`, json({ email: `nobody${i}@example.com`, password: "wrong password" })));
  }
  assert.deepEqual(tries.map(({ status }) => status), [401, 401, 401, 429, 429]);
  assert.match((await errorOf(tries[4])).message, /^Too many wrong attempts \(the limit is 3 a minute\); try again in \d+ s$/);
  assert.equal(tries[4].headers.get("retry-after"), "20");
  assert.equal(attempts(), 6 + 3, "nothing is checked past the limit");
});

test("one account is limited from all addresses together, and its owner's own address is not locked out", async (t) => {
  const { url } = await start(t, { trustProxyHops: 1 });
  const signIn = async (address: string, password: string, email = ASHA.email) =>
    (await fetch(`${url}/api/sign-in`, json({ email, password }, { "x-forwarded-for": address }))).status;
  assert.equal(await signIn("203.0.113.1", PASSWORD), 200);
  const guesses = [];
  for (let i = 0; i < 5; i++) {
    guesses.push(await signIn(`198.51.100.${i}`, "wrong password"));
  }
  assert.deepEqual(guesses, [401, 401, 401, 429, 429]);
  assert.equal(await signIn("203.0.113.1", PASSWORD), 200, "the address that signed in before");
  assert.equal(await signIn("198.51.100.200", PASSWORD), 429, "a new one waits");
  assert.equal(await signIn("198.51.100.200", "wrong password", "someone@example.com"), 401, "other accounts do not");
});

// --- Reading runs with a session ---

test("a session reads a project's runs; it never sends spans, and a request with a key is what it was", async (t) => {
  const { url, session, projectsRead } = await start(t, { rateLimits: { clock: STOPPED } });
  const cookie = `reincarn8_session=${session}`;
  const traces = (headers: Record<string, string>, path = "/v1/traces") => fetch(`${url}${path}`, { headers });

  assert.equal((await traces({ cookie, "x-reincarn8-project": PROJECT })).status, 200);
  assert.deepEqual(projectsRead, [PROJECT]);
  assert.equal((await traces({ authorization: `Bearer ${KEY}`, cookie })).status, 200, "a key needs no project");

  const cases: Array<[Record<string, string>, number, RegExp]> = [
    [{ cookie }, 400, /send its id in X-Reincarn8-Project/],
    [{ cookie, "x-reincarn8-project": "default" }, 400, /send its id/],
    [{ cookie, "x-reincarn8-project": ASHA.id }, 404, /No project has this id/],
    [{ cookie: `reincarn8_session=${createToken().token}`, "x-reincarn8-project": PROJECT }, 401, /sign in again/],
    [{ cookie: "reincarn8_session=x", "x-reincarn8-project": PROJECT }, 401, /sign in again/],
    [{ "x-reincarn8-project": PROJECT }, 401, /Missing API key/],
    [{ cookie, authorization: "Bearer at_wrong", "x-reincarn8-project": PROJECT }, 401, /Invalid or revoked API key/],
  ];
  for (const [headers, status, message] of cases) {
    const response = await traces(headers);
    assert.equal(response.status, status, String(message));
    assert.match((await errorOf(response)).message, message);
  }
  for (const path of ["/v1/spans", "/otlp/v1/traces"]) {
    const response = await fetch(`${url}${path}`, json({ spans: [] }, { cookie, "x-reincarn8-project": PROJECT }));
    assert.equal(response.status, 401, path);
    // OTLP errors have a shape of their own.
    assert.match(await response.text(), /Missing API key/);
  }
  assert.equal(projectsRead.length, 2);
});

test("made-up session cookies count against the address like wrong keys", async (t) => {
  const { url, session } = await start(t, { rateLimits: { clock: STOPPED } });
  const read = (token: string) =>
    fetch(`${url}/v1/traces`, { headers: { cookie: `reincarn8_session=${token}`, "x-reincarn8-project": PROJECT } });
  assert.equal((await read(session)).status, 200);
  const statuses = [];
  for (let i = 0; i < 32; i++) {
    statuses.push((await read(createToken().token)).status);
  }
  assert.equal(statuses.filter((status) => status === 401).length, 30);
  assert.equal(statuses.at(-1), 429);
  assert.equal((await read(session)).status, 200, "a session that worked lately still does");
});
