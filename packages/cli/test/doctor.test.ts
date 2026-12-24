import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";

import { doctor, DoctorUsageError, nodeFetch, shownUrl, splitUrl, type Answer, type DoctorSetup } from "../src/doctor";
import * as m from "../src/doctor-messages";

const CONTRACT = path.resolve("../../fixtures/contract");
const BIN = path.resolve("bin/reincarn8.js");
const KEY = "at_doctor_secret_key";

// -- the contract ---------------------------------------------------------------------------------------------

interface Case {
  name: string;
  builder: string;
  args: unknown[];
  expected: unknown;
}

interface Contract {
  checks: string[];
  keyCheckPath: string;
  timeoutSeconds: number;
  cases: Case[];
}

/** Each of the contract's builders (Python's snake_case names), as this CLI has it. */
const BUILDERS: Record<string, (...args: never[]) => unknown> = {
  quoted: m.quoted,
  doctor_usage_error: m.doctorUsageError,
  doctor_line: m.doctorLine,
  doctor_more: m.doctorMore,
  url_source: m.urlSource,
  server_url_detail: m.serverUrlDetail,
  server_url_credentials_detail: m.serverUrlCredentialsDetail,
  no_answer_reason: m.noAnswerReason,
  reachable_detail: m.reachableDetail,
  unreachable_detail: m.unreachableDetail,
  health_status_detail: m.healthStatusDetail,
  start_commands: m.startCommands,
  key_in_environment_detail: m.keyInEnvironmentDetail,
  key_only_in_dotenv_detail: m.keyOnlyInDotenvDetail,
  key_missing_detail: m.keyMissingDetail,
  key_empty_detail: m.keyEmptyDetail,
  key_accepted_detail: m.keyAcceptedDetail,
  key_refused_detail: m.keyRefusedDetail,
  key_check_status_detail: m.keyCheckStatusDetail,
  key_check_unreachable_detail: m.keyCheckUnreachableDetail,
  key_skipped_unreachable_detail: m.keySkippedUnreachableDetail,
  key_skipped_missing_detail: m.keySkippedMissingDetail,
  skipped_bad_url_detail: m.skippedBadUrlDetail,
  key_withheld_detail: m.keyWithheldDetail,
  transport_https_detail: m.transportHttpsDetail,
  transport_loopback_detail: m.transportLoopbackDetail,
  transport_insecure_detail: m.transportInsecureDetail,
  record_unset_detail: m.recordUnsetDetail,
  record_none_detail: m.recordNoneDetail,
  record_records_detail: m.recordRecordsDetail,
  record_invalid_detail: m.recordInvalidDetail,
  versions_detail: m.versionsDetail,
  doctor_summary: m.doctorSummary,
};

const contract = JSON.parse(readFileSync(path.join(CONTRACT, "doctor.json"), "utf8")) as Contract;

describe("doctor's lines, word for word as Python's (fixtures/contract/doctor.json)", () => {
  test("the checks, their order, the key check's path and the timeout", () => {
    assert.deepEqual([...m.CHECKS], contract.checks);
    assert.equal(m.KEY_CHECK_PATH, contract.keyCheckPath);
    assert.equal(m.TIMEOUT_SECONDS, contract.timeoutSeconds);
  });

  test("every builder the contract names is here", () => {
    const missing = [...new Set(contract.cases.map((item) => item.builder))].filter((name) => !(name in BUILDERS));
    assert.deepEqual(missing, []);
  });

  for (const item of contract.cases) {
    test(item.name, () => {
      const builder = BUILDERS[item.builder] as (...args: unknown[]) => unknown;
      assert.deepEqual(builder(...item.args), item.expected);
    });
  }

  test("the key-only-in-.env hint is the SDKs' (replay-messages.json's dotenv_key_hint)", () => {
    const found: unknown[] = [];
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) {
        value.forEach(walk);
      } else if (typeof value === "object" && value !== null) {
        const record = value as Record<string, unknown>;
        if (record.name === "dotenv_key_hint") {
          found.push(record.expected);
        }
        Object.values(record).forEach(walk);
      }
    };
    walk(JSON.parse(readFileSync(path.join(CONTRACT, "replay-messages.json"), "utf8")));
    assert.deepEqual(found, [m.dotenvKeyHint()]);
  });
});

// -- the checks, with a fake fetch -----------------------------------------------------------------------------

interface Call {
  url: string;
  headers: Record<string, string>;
}

/** A fetch that answers from `routes` by path; a route that throws is no answer. */
function fakeFetch(routes: Record<string, () => Answer>): { fetch: DoctorSetup["fetch"]; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: async (url, headers) => {
      calls.push({ url, headers });
      const route = routes[new URL(url).pathname];
      if (route === undefined) {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
      }
      return route();
    },
  };
}

const HEALTHY = { "/health": () => ({ status: 200, text: '{"status":"ok","version":"0.2.0"}' }), "/v1/pricing": () => ({ status: 200, text: "{}" }) };

function setup(
  env: NodeJS.ProcessEnv,
  routes: Record<string, () => Answer> = HEALTHY,
  dotenv: Record<string, string> = {},
): { setup: DoctorSetup; calls: Call[] } {
  const fake = fakeFetch(routes);
  return { setup: { env, dotenv, fetch: fake.fetch, version: "0.2.0", nodeVersion: "22.0.0" }, calls: fake.calls };
}

/** The line of one check. */
function line(lines: readonly string[], check: string): string {
  const found = lines.find((text) => text.slice(6).startsWith(`${check}: `));
  assert.ok(found !== undefined, `no ${check} line in ${JSON.stringify(lines)}`);
  return found;
}

describe("reincarn8 doctor", () => {
  test("a working setup: every check passes, and the key goes only to /v1/pricing", async () => {
    const { setup: given, calls } = setup({ REINCARN8_API_KEY: KEY });
    const result = await doctor([], given);
    assert.deepEqual(result.lines, [
      "ok    server URL: http://127.0.0.1:4000 (from the default)",
      "ok    reachable: http://127.0.0.1:4000/health answered, server version 0.2.0",
      "ok    API key: REINCARN8_API_KEY is set in the environment",
      "ok    key accepted: the server accepted the key (GET /v1/pricing answered 200)",
      "ok    transport: http to this machine (loopback)",
      "ok    record mode: REINCARN8_RECORD is not set: cassette tests replay",
      "ok    versions: @reincarn8/cli 0.2.0, Node 22.0.0",
      "Every check passed.",
    ]);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(
      calls.map((call) => [call.url, call.headers.Authorization ?? null]),
      [
        ["http://127.0.0.1:4000/health", null],
        ["http://127.0.0.1:4000/v1/pricing", `Bearer ${KEY}`],
      ],
    );
  });

  test("the server URL: the environment's over ./.env's, REINCARN8_BASE_URL over PORT, a key set empty stops the search", async () => {
    const cases: Array<[NodeJS.ProcessEnv, Record<string, string>, string]> = [
      [{}, {}, "http://127.0.0.1:4000 (from the default)"],
      [{ REINCARN8_BASE_URL: "https://r8.example.test/" }, { REINCARN8_BASE_URL: "http://10.0.0.5:4000" }, "https://r8.example.test (from REINCARN8_BASE_URL in the environment)"],
      [{}, { REINCARN8_BASE_URL: "http://10.0.0.5:4000" }, "http://10.0.0.5:4000 (from REINCARN8_BASE_URL in ./.env)"],
      [{ PORT: " 4100 " }, { REINCARN8_BASE_URL: "http://10.0.0.5:4000" }, "http://10.0.0.5:4000 (from REINCARN8_BASE_URL in ./.env)"],
      [{ PORT: "4100" }, { PORT: "4200" }, "http://127.0.0.1:4100 (from PORT in the environment)"],
      [{}, { PORT: "4200" }, "http://127.0.0.1:4200 (from PORT in ./.env)"],
      // Set but empty in the environment: ./.env's isn't looked at, and PORT decides.
      [{ REINCARN8_BASE_URL: "" }, { REINCARN8_BASE_URL: "http://10.0.0.5:4000", PORT: "4200" }, "http://127.0.0.1:4200 (from PORT in ./.env)"],
      // Not a port: the default.
      [{ PORT: "eighty" }, { PORT: "4200" }, "http://127.0.0.1:4000 (from the default)"],
    ];
    for (const [env, dotenv, expected] of cases) {
      const result = await doctor([], setup(env, HEALTHY, dotenv).setup);
      assert.equal(line(result.lines, m.SERVER_URL), `ok    server URL: ${expected}`, JSON.stringify([env, dotenv]));
    }
  });

  test("a user:password@ in the URL fails there, and nothing at all is sent", async () => {
    const { setup: given, calls } = setup({ REINCARN8_BASE_URL: "https://me:hunter2@R8.example.test:8443/", REINCARN8_API_KEY: KEY });
    const result = await doctor([], given);
    assert.equal(
      line(result.lines, m.SERVER_URL),
      "FAIL  server URL: https://r8.example.test:8443 (from REINCARN8_BASE_URL in the environment). REINCARN8_BASE_URL has a user:password@ in it, which the CLI and the SDKs can't use: remove it",
    );
    assert.equal(line(result.lines, m.REACHABLE), "warn  reachable: skipped: the server URL can't be used (see server URL)");
    assert.equal(line(result.lines, m.KEY_ACCEPTED), "warn  key accepted: skipped: the server URL can't be used (see server URL)");
    assert.deepEqual(calls, []);
    assert.equal(result.lines.at(-1), "1 check failed.");
    assert.equal(result.exitCode, 1);
    assert.ok(!result.lines.join("\n").includes("hunter2"));
  });

  test("no answer: the shared reasons, with the commands that start the server under the line", async () => {
    const reasons: Array<[unknown, string]> = [
      [new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4000"), { code: "ECONNREFUSED" }) }), "connection refused"],
      // localhost tries ::1 and 127.0.0.1: both refused, in an AggregateError.
      [new TypeError("fetch failed", { cause: Object.assign(new AggregateError([Object.assign(new Error("a"), { code: "ECONNREFUSED" })]), { code: "ECONNREFUSED" }) }), "connection refused"],
      [new DOMException("The operation was aborted due to timeout", "TimeoutError"), "no answer within 3 s"],
      [new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND r8.example.invalid"), { code: "ENOTFOUND" }) }), "host not found: r8.example.invalid"],
      [new TypeError("fetch failed", { cause: new Error("unable to verify the first certificate") }), "unable to verify the first certificate"],
    ];
    for (const [error, reason] of reasons) {
      const result = await doctor([], {
        env: { REINCARN8_BASE_URL: "http://r8.example.invalid:4000", REINCARN8_API_KEY: KEY },
        dotenv: {},
        fetch: () => Promise.reject(error),
        version: "0.2.0",
      });
      const at = result.lines.findIndex((text) => text.startsWith("FAIL  reachable: "));
      assert.equal(result.lines[at], `FAIL  reachable: http://r8.example.invalid:4000/health: ${reason}`);
      assert.deepEqual(result.lines.slice(at + 1, at + 6), m.startCommands().map(m.doctorMore));
      assert.equal(line(result.lines, m.KEY_ACCEPTED), "warn  key accepted: skipped: the server didn't answer");
    }
  });

  test("an answer other than 200 from /health, a redirect included, is not a Reincarn8 server", async () => {
    for (const status of [404, 302, 500]) {
      const { setup: given, calls } = setup({ REINCARN8_API_KEY: KEY }, { "/health": () => ({ status, text: "" }) });
      const result = await doctor([], given);
      assert.equal(line(result.lines, m.REACHABLE), `FAIL  reachable: http://127.0.0.1:4000/health answered ${status}: is it a Reincarn8 server?`);
      assert.equal(calls.length, 1);
      assert.equal(result.exitCode, 1);
    }
    const plain = await doctor([], setup({ REINCARN8_API_KEY: KEY }, { ...HEALTHY, "/health": () => ({ status: 200, text: "ok" }) }).setup);
    assert.equal(line(plain.lines, m.REACHABLE), "ok    reachable: http://127.0.0.1:4000/health answered");
  });

  test("the API key: the environment's; else ./.env's, with the SDKs' hint; set but empty fails; none fails", async () => {
    const onlyDotenv = await doctor([], setup({}, HEALTHY, { REINCARN8_API_KEY: KEY }).setup);
    assert.equal(line(onlyDotenv.lines, m.API_KEY), `warn  API key: ${m.keyOnlyInDotenvDetail()}`);
    assert.equal(line(onlyDotenv.lines, m.KEY_ACCEPTED), `ok    key accepted: ${m.keyAcceptedDetail()}`);
    assert.equal(onlyDotenv.lines.at(-1), "No check failed; 1 warning.");
    assert.equal(onlyDotenv.exitCode, 0);

    const empty = await doctor([], setup({ REINCARN8_API_KEY: "  " }, HEALTHY, { REINCARN8_API_KEY: KEY }).setup);
    assert.equal(line(empty.lines, m.API_KEY), "FAIL  API key: REINCARN8_API_KEY is set but empty in the environment, which hides the one in ./.env");
    assert.equal(line(empty.lines, m.KEY_ACCEPTED), "warn  key accepted: skipped: there is no key to check");
    const emptyAlone = await doctor([], setup({ REINCARN8_API_KEY: "" }).setup);
    assert.equal(line(emptyAlone.lines, m.API_KEY), "FAIL  API key: REINCARN8_API_KEY is set but empty in the environment");

    const none = await doctor([], setup({}).setup);
    assert.equal(line(none.lines, m.API_KEY), `FAIL  API key: ${m.keyMissingDetail()}`);
    assert.equal(none.exitCode, 1);
  });

  test("the server's answer about the key: refused, another status, no answer", async () => {
    const answers: Array<[Answer, string]> = [
      [{ status: 401, text: '{"error":{"code":"UNAUTHORIZED","message":"Invalid API key"}}' }, "FAIL  key accepted: the server refused the key (401): Invalid API key"],
      [{ status: 403, text: "" }, "FAIL  key accepted: the server refused the key (403)"],
      [{ status: 500, text: '{"error":{"message":"boom"}}' }, "FAIL  key accepted: GET /v1/pricing answered 500: boom"],
      [{ status: 307, text: "" }, "FAIL  key accepted: GET /v1/pricing answered 307"],
    ];
    for (const [answer, expected] of answers) {
      const result = await doctor([], setup({ REINCARN8_API_KEY: KEY }, { ...HEALTHY, "/v1/pricing": () => answer }).setup);
      assert.equal(line(result.lines, m.KEY_ACCEPTED), expected);
    }
    const lost = await doctor([], setup({ REINCARN8_API_KEY: KEY }, { "/health": HEALTHY["/health"] }).setup);
    assert.equal(line(lost.lines, m.KEY_ACCEPTED), "FAIL  key accepted: GET /v1/pricing: connection refused");
  });

  test("plain http to another machine: the key is withheld unless --allow-insecure", async () => {
    const env = { REINCARN8_BASE_URL: "http://10.0.0.5:4000", REINCARN8_API_KEY: KEY };
    const withheld = setup(env);
    const result = await doctor([], withheld.setup);
    assert.equal(line(result.lines, m.KEY_ACCEPTED), `warn  key accepted: ${m.keyWithheldDetail()}`);
    assert.equal(
      line(result.lines, m.TRANSPORT),
      "warn  transport: plain http to 10.0.0.5, which isn't this machine: an API key sent there travels unencrypted",
    );
    assert.deepEqual(withheld.calls.map((call) => call.url), ["http://10.0.0.5:4000/health"]);
    assert.ok(withheld.calls.every((call) => call.headers.Authorization === undefined));

    const allowed = setup(env);
    const sent = await doctor(["--allow-insecure"], allowed.setup);
    assert.equal(line(sent.lines, m.KEY_ACCEPTED), `ok    key accepted: ${m.keyAcceptedDetail()}`);
    assert.equal(allowed.calls.at(-1)?.headers.Authorization, `Bearer ${KEY}`);
  });

  test("the transport: https, and loopback by any of its names", async () => {
    const https = await doctor([], setup({ REINCARN8_BASE_URL: "https://r8.example.test", REINCARN8_API_KEY: KEY }).setup);
    assert.equal(line(https.lines, m.TRANSPORT), "ok    transport: https");
    for (const url of ["http://localhost:4000", "http://[::1]:4000", "http://127.0.0.1:4000", "HTTP://LOCALHOST:4000"]) {
      const result = await doctor([], setup({ REINCARN8_BASE_URL: url, REINCARN8_API_KEY: KEY }).setup);
      assert.equal(line(result.lines, m.TRANSPORT), "ok    transport: http to this machine (loopback)", url);
      assert.equal(line(result.lines, m.KEY_ACCEPTED), `ok    key accepted: ${m.keyAcceptedDetail()}`, url);
    }
  });

  test("the record mode, from the environment only", async () => {
    const cases: Array<[string | undefined, string]> = [
      [undefined, "ok    record mode: REINCARN8_RECORD is not set: cassette tests replay"],
      ["  ", "ok    record mode: REINCARN8_RECORD is not set: cassette tests replay"],
      ["None", "ok    record mode: REINCARN8_RECORD is none: cassette tests replay"],
      [" missing ", "warn  record mode: tests will record cassettes: missing (REINCARN8_RECORD)"],
      ["ALL", "warn  record mode: tests will record cassettes: all (REINCARN8_RECORD)"],
      [" Sometimes ", 'FAIL  record mode: REINCARN8_RECORD must be one of none, missing, all, not "Sometimes"'],
    ];
    for (const [value, expected] of cases) {
      const env: NodeJS.ProcessEnv = { REINCARN8_API_KEY: KEY };
      if (value !== undefined) env.REINCARN8_RECORD = value;
      const result = await doctor([], setup(env, HEALTHY, { REINCARN8_RECORD: "all" }).setup);
      assert.equal(line(result.lines, m.RECORD_MODE), expected, String(value));
    }
  });

  test("the summary counts failures, else warnings; the exit code is 1 only on a failure", async () => {
    const warned = await doctor([], setup({ REINCARN8_API_KEY: KEY, REINCARN8_RECORD: "all" }).setup);
    assert.equal(warned.lines.at(-1), "No check failed; 1 warning.");
    assert.equal(warned.exitCode, 0);
    const failed = await doctor([], setup({ REINCARN8_RECORD: "x" }).setup);
    assert.equal(failed.lines.at(-1), "2 checks failed.");
    assert.equal(failed.exitCode, 1);
  });

  test("the key and the URL's password never show, even in a server's message or an error's reason; every line is ASCII", async () => {
    const echoed = await doctor(
      [],
      setup({ REINCARN8_API_KEY: KEY }, { ...HEALTHY, "/v1/pricing": () => ({ status: 401, text: JSON.stringify({ error: { message: `bad key ${KEY} — no` } }) }) }).setup,
    );
    assert.equal(line(echoed.lines, m.KEY_ACCEPTED), "FAIL  key accepted: the server refused the key (401): bad key [REINCARN8_API_KEY] ? no");

    const reason = await doctor([], {
      env: { REINCARN8_API_KEY: KEY },
      dotenv: {},
      fetch: () => Promise.reject(new TypeError("fetch failed", { cause: new Error(`refused for ${KEY} at café`) })),
      version: "0.2.0",
    });
    assert.equal(line(reason.lines, m.REACHABLE), "FAIL  reachable: http://127.0.0.1:4000/health: refused for [REINCARN8_API_KEY] at caf?");
    for (const text of [...echoed.lines, ...reason.lines]) {
      assert.match(text, /^[\x00-\x7F]*$/);
      assert.ok(!text.includes(KEY));
    }
  });

  test("an argument other than --allow-insecure is a usage error, quoted as JSON", async () => {
    await assert.rejects(doctor(["--bogus"], setup({}).setup), (error: unknown) => {
      assert.ok(error instanceof DoctorUsageError);
      assert.equal(error.message, 'doctor takes no arguments but --allow-insecure, not "--bogus"');
      return true;
    });
  });

  test("URLs are read as Python's urlsplit reads them", () => {
    assert.equal(shownUrl("http://127.0.0.1:4000"), "http://127.0.0.1:4000");
    assert.equal(shownUrl("https://u:p@Host.Example:0443/base?q=1#f"), "https://host.example:443/base?q=1#f");
    assert.equal(shownUrl("http://u@[::1]:4000"), "http://[::1]:4000");
    assert.equal(shownUrl("http://:pw@h"), "http://h");
    assert.deepEqual(
      (({ scheme, hostname, port, username, password }) => ({ scheme, hostname, port, username, password }))(splitUrl("HTTP://a:b:c@[::1]:4000/x")),
      { scheme: "http", hostname: "::1", port: 4000, username: "a", password: "b:c" },
    );
  });
});

// -- the real fetch ------------------------------------------------------------------------------------------

const servers: Server[] = [];
after(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("doctor's fetch", () => {
  test("never follows a redirect: the 302 is the answer, and the key never reaches the other server", async () => {
    const reached: Array<string | null> = [];
    const elsewhere = await listen((request, response) => {
      reached.push(request.headers.authorization ?? null);
      response.end("{}");
    });
    const redirecting = await listen((_request, response) => {
      response.writeHead(302, { location: `${elsewhere}/v1/pricing` });
      response.end();
    });
    // A long timeout: on a loaded machine a 3 s one could fire first, and this test is about redirects.
    const fetch = nodeFetch(30_000);
    const health = await fetch(`${redirecting}/health`, { Accept: "application/json" });
    const key = await fetch(`${redirecting}/v1/pricing`, { Authorization: `Bearer ${KEY}` });
    assert.deepEqual([health.status, key.status], [302, 302]);
    assert.deepEqual(reached, []);

    const result = await doctor([], { env: { REINCARN8_BASE_URL: redirecting, REINCARN8_API_KEY: KEY }, dotenv: {}, fetch, version: "0.2.0" });
    assert.equal(line(result.lines, m.REACHABLE), `FAIL  reachable: ${redirecting}/health answered 302: is it a Reincarn8 server?`);
    assert.deepEqual(reached, []);
  });

  test("a server that never answers is no answer, in the shared words; a closed port is refused", async () => {
    const silent = await listen(() => {
      // Never answers.
    });
    const timedOut = await doctor([], { env: { REINCARN8_BASE_URL: silent }, dotenv: {}, fetch: nodeFetch(200), version: "0.2.0" });
    assert.equal(line(timedOut.lines, m.REACHABLE), `FAIL  reachable: ${silent}/health: no answer within 3 s`);

    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const refused = await doctor([], { env: { PORT: String(port) }, dotenv: {}, fetch: nodeFetch(), version: "0.2.0" });
    assert.equal(line(refused.lines, m.REACHABLE), `FAIL  reachable: http://127.0.0.1:${port}/health: connection refused`);
  });
});

// -- the command ----------------------------------------------------------------------------------------------

function run(args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("reincarn8 doctor, as a command", () => {
  const folder = mkdtempSync(path.join(tmpdir(), "r8-doctor-"));
  after(() => rmSync(folder, { recursive: true, force: true }));
  // Only what doctor reads: none of the shell's REINCARN8_ settings.
  const base: NodeJS.ProcessEnv = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT };

  test("checks a server, reading the key from ./.env, and exits 0", async () => {
    const server = await listen((request, response) => {
      const ok = request.url === "/health" || request.headers.authorization === `Bearer ${KEY}`;
      response.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      response.end(request.url === "/health" ? '{"status":"ok"}' : "{}");
    });
    writeFileSync(path.join(folder, ".env"), `REINCARN8_API_KEY=${KEY}\nREINCARN8_BASE_URL=${server}\n`);
    const result = await run(["doctor"], base, folder);
    assert.equal(result.stderr, "");
    assert.equal(result.code, 0);
    const lines = result.stdout.trimEnd().split(/\r?\n/);
    assert.equal(lines[0], `ok    server URL: ${server} (from REINCARN8_BASE_URL in ./.env)`);
    assert.equal(lines[2], `warn  API key: ${m.keyOnlyInDotenvDetail()}`);
    assert.equal(lines[3], `ok    key accepted: ${m.keyAcceptedDetail()}`);
    assert.match(lines[6] ?? "", /^ok {4}versions: @reincarn8\/cli \d+\.\d+\.\d+\S*, Node \d+\.\d+\.\d+$/);
    assert.equal(lines.at(-1), "No check failed; 1 warning.");
    assert.ok(!result.stdout.includes(KEY));
  });

  test("exits 1 when a check fails, 2 on a wrong argument, and --help prints the help", async () => {
    const empty = mkdtempSync(path.join(tmpdir(), "r8-doctor-empty-"));
    after(() => rmSync(empty, { recursive: true, force: true }));
    const failed = await run(["doctor"], { ...base, PORT: "1" }, empty);
    assert.match(failed.stdout, /^FAIL  API key: /m);
    assert.equal(failed.code, 1);
    const wrong = await run(["doctor", "--bogus"], base, folder);
    assert.equal(wrong.code, 2);
    assert.equal(wrong.stderr.trim(), 'reincarn8: doctor takes no arguments but --allow-insecure, not "--bogus"');
    const help = await run(["doctor", "--help"], base, folder);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /reincarn8 doctor \[--allow-insecure\]/);
  });
});
