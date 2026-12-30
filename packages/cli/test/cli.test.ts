import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

// These tests run the package's command, bin/reincarn8.js, which loads the
// built dist/cli.js, as a user would.
const BIN = path.resolve("bin/reincarn8.js");
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const KEY = "at_test_key";

const CASSETTE = {
  format: "reincarn8.cassette",
  version: 1,
  exportedAt: "2026-05-01T09:00:02.000Z",
  trace: {
    traceId: TRACE_ID,
    name: "Weather Agent",
    status: "ok",
    startedAt: "2026-05-01T09:00:00.000Z",
    endedAt: "2026-05-01T09:00:01.500Z",
    durationMs: 1500,
    spanCount: 4,
  },
  spans: [
    { spanId: "a000000000000001", parentSpanId: null, name: "weather-agent", kind: "agent", status: "ok", model: null, usage: { inputTokens: null, outputTokens: null, costUsd: null } },
    { spanId: "a000000000000002", parentSpanId: "a000000000000001", name: "chat", kind: "llm", status: "ok", model: "gpt-4o-mini", usage: { inputTokens: 120, outputTokens: 30, costUsd: null } },
    { spanId: "a000000000000003", parentSpanId: "a000000000000001", name: "get_weather", kind: "tool", status: "error", model: null, usage: { inputTokens: null, outputTokens: null, costUsd: null } },
    { spanId: "a000000000000004", parentSpanId: "a000000000000001", name: "chat", kind: "llm", status: "ok", model: "gpt-4o-mini", usage: { inputTokens: 160, outputTokens: 20, costUsd: null } },
  ],
};

/** What the fake server answers for each trace id. */
const answers = new Map<string, { status: number; body: unknown }>([
  [TRACE_ID, { status: 200, body: CASSETTE }],
  ["0000000000000000000000000000dead", { status: 404, body: { error: { code: "not_found", message: "Trace not found" } } }],
  [
    "00000000000000000000000000000409",
    { status: 409, body: { error: { code: "trace_incomplete", message: "Trace has no root span yet, so it cannot be replayed." } } },
  ],
  ["00000000000000000000000000000502", { status: 502, body: {} }],
  ["00000000000000000000000000000503", { status: 503, body: { error: { code: "unavailable", message: "Database is starting" } } }],
  [
    "000000000000000000000000000d0b1e",
    {
      status: 200,
      body: { ...CASSETTE, spans: [CASSETTE.spans[0], CASSETTE.spans[1], { ...CASSETTE.spans[2], spanId: "a000000000000001" }] },
    },
  ],
]);

let server: Server;
let baseUrl: string;
let scratch: string;
const requests: Array<{ url: string; authorization: string | undefined }> = [];

before(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "reincarn8-cli-"));
  server = createServer((request, response) => {
    requests.push({ url: request.url ?? "", authorization: request.headers.authorization });
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.headers.authorization !== `Bearer ${KEY}`) {
      send(401, { error: { code: "unauthorized", message: "Invalid API key" } });
      return;
    }
    const match = /^\/v1\/traces\/([0-9a-f]+)\/cassette$/.exec(request.url ?? "");
    const answer = match?.[1] === undefined ? undefined : answers.get(match[1]);
    send(answer?.status ?? 404, answer?.body ?? { error: { code: "not_found", message: "Trace not found" } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(scratch, { recursive: true, force: true });
});

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(args: string[], env: Record<string, string | undefined> = {}, cwd = scratch): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd,
      env: { ...process.env, REINCARN8_BASE_URL: baseUrl, REINCARN8_API_KEY: KEY, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("--help and --version exit 0; no command prints the help and exits 2", async () => {
  const help = await run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /reincarn8 pull <traceId> \[-o <file>\]/);
  assert.match(help.stdout, /REINCARN8_BASE_URL   the server \(default http:\/\/127\.0\.0\.1:4000, or the\n\s+port PORT names\)/);
  assert.match(help.stdout, /pull and import read, from the shell or else\nfrom the \.env in the current folder/);
  assert.match(help.stdout, /REINCARN8_API_KEY/);

  const version = await run(["--version"]);
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), JSON.parse(readFileSync("package.json", "utf8")).version);

  const none = await run([]);
  assert.equal(none.code, 2);
  assert.match(none.stdout, /Usage:/);
});

test("pull saves the cassette under .reincarn8/cassettes by the root's name and the trace id", async () => {
  const dir = mkdtempSync(path.join(scratch, "pull-"));
  const result = await run(["pull", TRACE_ID.toUpperCase()], {}, dir);
  assert.equal(result.code, 0, result.stderr);
  const file = path.join(dir, ".reincarn8", "cassettes", "weather-agent-4bf92f35.cassette.json");
  assert.match(result.stdout, /Saved trace 4bf92f3577b34da6a3ce929d0e0e4736 \(4 spans\)/);
  const text = readFileSync(file, "utf8");
  assert.deepEqual(JSON.parse(text), CASSETTE);
  // Exactly JSON.stringify(cassette, null, 2) and a newline, though written in pieces.
  assert.equal(text, `${JSON.stringify(CASSETTE, null, 2)}\n`);
  assert.ok(text.endsWith("}\n") && !text.includes("\r"), "pretty JSON, LF, a final newline");
  assert.deepEqual(requests.at(-1), { url: `/v1/traces/${TRACE_ID}/cassette`, authorization: `Bearer ${KEY}` });
});

test("pull -o writes where it is told, creating the folders", async () => {
  const file = path.join(scratch, "nested", "dir", "mine.cassette.json");
  const result = await run(["pull", TRACE_ID, "-o", file]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), CASSETTE);
});

test("pull -o over a cassette replaces it whole, leaving only the file", async () => {
  const dir = mkdtempSync(path.join(scratch, "replace-"));
  const file = path.join(dir, "mine.cassette.json");
  writeFileSync(file, "the old cassette\n");
  const result = await run(["pull", TRACE_ID, "-o", file]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(readFileSync(file, "utf8"), `${JSON.stringify(CASSETTE, null, 2)}\n`);
  assert.deepEqual(readdirSync(dir), ["mine.cassette.json"]);
});

test("pull: a write that fails leaves no temporary file behind", async () => {
  // -o names a folder: the temporary file is written, and renaming it over the folder fails.
  const dir = mkdtempSync(path.join(scratch, "fails-"));
  mkdirSync(path.join(dir, "taken"));
  const result = await run(["pull", TRACE_ID, "-o", path.join(dir, "taken")]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /^reincarn8: Could not write .*taken: /);
  assert.deepEqual(readdirSync(dir), ["taken"]);
  assert.deepEqual(readdirSync(path.join(dir, "taken")), []);
});

// A real signal mid-write: Node's default would exit at once and leave the
// temporary file. Windows has no SIGINT to send to a child process.
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  test(`pull: ${signal} while writing stops it with exit ${code}, the old cassette whole and no temporary file`, { skip: process.platform === "win32" }, async () => {
    const big = "0000000000000000000000000000b16b";
    const spans = Array.from({ length: 20_000 }, (_, index) => ({
      ...CASSETTE.spans[1],
      spanId: (index + 2).toString(16).padStart(16, "0"),
      parentSpanId: index === 0 ? "a000000000000001" : "0000000000000002",
      input: { text: "x".repeat(2000), index },
    }));
    answers.set(big, { status: 200, body: { ...CASSETTE, trace: { ...CASSETTE.trace, traceId: big }, spans: [CASSETTE.spans[0], ...spans] } });
    const dir = mkdtempSync(path.join(scratch, `${signal}-`));
    const file = path.join(dir, "big.cassette.json");
    writeFileSync(file, "the good cassette\n");
    const child = spawn(process.execPath, [BIN, "pull", big, "-o", file], {
      env: { ...process.env, REINCARN8_BASE_URL: baseUrl, REINCARN8_API_KEY: KEY },
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const closed = new Promise<number | null>((resolve) => child.on("close", (exit) => resolve(exit)));
    // Signalled once its temporary file is there: it is writing.
    const sent = await new Promise<boolean>((resolve) => {
      const timer = setInterval(() => {
        if (readdirSync(dir).some((name) => name.endsWith(".tmp"))) {
          clearInterval(timer);
          resolve(child.kill(signal));
        }
      }, 2);
      void closed.then(() => {
        clearInterval(timer);
        resolve(false);
      });
    });
    const exit = await closed;
    answers.delete(big);
    assert.ok(sent, `the write ended before ${signal} could be sent: ${stderr}`);
    assert.equal(exit, code, stderr);
    assert.match(stderr, new RegExp(`^reincarn8: Stopped by ${signal}: .*big\\.cassette\\.json was not changed`));
    assert.equal(readFileSync(file, "utf8"), "the good cassette\n");
    assert.deepEqual(readdirSync(dir), ["big.cassette.json"]);
  });
}

test("pull: 401, 404 and 409 fail with exit 1 and say why", async () => {
  const unauthorized = await run(["pull", TRACE_ID], { REINCARN8_API_KEY: "wrong" });
  assert.equal(unauthorized.code, 1);
  assert.match(unauthorized.stderr, /refused the API key \(401\)\. Check REINCARN8_API_KEY/);
  assert.doesNotMatch(unauthorized.stderr, /wrong/, "the key is never printed");

  const missing = await run(["pull", "0000000000000000000000000000dead"]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Trace 0000000000000000000000000000dead was not found \(404\) in this key's project/);

  const conflict = await run(["pull", "00000000000000000000000000000409"]);
  assert.equal(conflict.code, 1);
  assert.match(conflict.stderr, /cannot be downloaded as a cassette \(409 trace_incomplete\): Trace has no root span yet/);
  assert.equal(existsSync(path.join(scratch, ".reincarn8")), false, "nothing is written on failure");
});

test("pull: another error status names the server it came from", async () => {
  const unavailable = await run(["pull", "00000000000000000000000000000503"]);
  assert.equal(unavailable.code, 1);
  assert.equal(unavailable.stderr.trim(), `reincarn8: The server at ${baseUrl} answered 503: Database is starting`);

  const starting = await run(["pull", "00000000000000000000000000000502"]);
  assert.equal(starting.code, 1);
  assert.equal(
    starting.stderr.trim(),
    `reincarn8: The server at ${baseUrl} answered 502: it may still be starting, so try again in a minute.`,
  );
});

test("pull: an answer whose spans share an id is not a cassette", async () => {
  const duplicate = await run(["pull", "000000000000000000000000000d0b1e"]);
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /The server's answer is not a cassette: span id "a000000000000001" appears twice \(spans 1 and 3\)/);
});

test("pull: an unreachable server fails with exit 1", async () => {
  const result = await run(["pull", TRACE_ID], { REINCARN8_BASE_URL: "http://127.0.0.1:9" });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Could not reach the Reincarn8 server at http:\/\/127\.0\.0\.1:9/);
});

test("wrong arguments and a missing key exit 2", async () => {
  for (const [args, message] of [
    [["pull"], /pull takes one trace id/],
    [["pull", "not-a-trace"], /is not a trace id/],
    [["pull", TRACE_ID, "--nope"], /Unknown option '--nope'/],
    [["inspect"], /inspect takes one file/],
    [["frobnicate"], /Unknown command "frobnicate"/],
  ] as const) {
    const result = await run([...args]);
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.match(result.stderr, message);
  }
  const noKey = await run(["pull", TRACE_ID], { REINCARN8_API_KEY: "" });
  assert.equal(noKey.code, 2);
  assert.match(noKey.stderr, /REINCARN8_API_KEY is not set/);
});

test("pull reads REINCARN8_API_KEY and REINCARN8_BASE_URL from the .env in the current folder; the shell wins", async () => {
  const dir = mkdtempSync(path.join(scratch, "env-"));
  // export prefix, quotes, a comment, CRLF, and a key the CLI must not take.
  writeFileSync(
    path.join(dir, ".env"),
    `# the clone's .env\r\nexport REINCARN8_API_KEY="${KEY}"\r\nREINCARN8_BASE_URL='${baseUrl}' # local\r\nDATABASE_URL=postgres://nope\r\n`,
  );
  const fromFile = await run(["pull", TRACE_ID, "-o", "a.json"], { REINCARN8_API_KEY: undefined, REINCARN8_BASE_URL: undefined }, dir);
  assert.equal(fromFile.code, 0, fromFile.stderr);
  assert.equal(fromFile.stderr, "", "nothing printed about the file");
  assert.deepEqual(requests.at(-1), { url: `/v1/traces/${TRACE_ID}/cassette`, authorization: `Bearer ${KEY}` });

  // The shell's values win over the file's.
  writeFileSync(path.join(dir, ".env"), `REINCARN8_API_KEY=at_from_file\nREINCARN8_BASE_URL=http://127.0.0.1:9\n`);
  const shell = await run(["pull", TRACE_ID, "-o", "b.json"], {}, dir);
  assert.equal(shell.code, 0, shell.stderr);
  assert.deepEqual(requests.at(-1)?.authorization, `Bearer ${KEY}`);
});

test("pull: without REINCARN8_BASE_URL, the server is 127.0.0.1 on the .env's PORT, else 4000", async () => {
  const dir = mkdtempSync(path.join(scratch, "port-"));
  const port = new URL(baseUrl).port;
  writeFileSync(path.join(dir, ".env"), `PORT=${port}\nREINCARN8_API_KEY=${KEY}\n`);
  const onPort = await run(["pull", TRACE_ID, "-o", "a.json"], { REINCARN8_API_KEY: undefined, REINCARN8_BASE_URL: undefined, PORT: undefined }, dir);
  assert.equal(onPort.code, 0, onPort.stderr);

  for (const bad of ["abc", "0", "70000"]) {
    writeFileSync(path.join(dir, ".env"), `PORT=${bad}\n`);
    const fallback = await run(["pull", TRACE_ID], { REINCARN8_BASE_URL: undefined, PORT: undefined }, dir);
    assert.equal(fallback.code, 1, bad);
    assert.match(fallback.stderr, /Could not reach the Reincarn8 server at http:\/\/127\.0\.0\.1:4000/, bad);
  }
});

test("pull: a malformed or unreadable .env does not stop the CLI", async () => {
  const dir = mkdtempSync(path.join(scratch, "bad-env-"));
  writeFileSync(path.join(dir, ".env"), `=no key\n"unterminated\nREINCARN8_API_KEY\n\u0000\n`);
  const malformed = await run(["pull", TRACE_ID, "-o", "a.json"], {}, dir);
  assert.equal(malformed.code, 0, malformed.stderr);

  const folder = mkdtempSync(path.join(scratch, "env-dir-"));
  mkdirSync(path.join(folder, ".env"));
  const unreadable = await run(["pull", TRACE_ID, "-o", "a.json"], {}, folder);
  assert.equal(unreadable.code, 0, unreadable.stderr);
  const noKey = await run(["pull", TRACE_ID], { REINCARN8_API_KEY: undefined }, folder);
  assert.equal(noKey.code, 2);
  assert.match(noKey.stderr, /REINCARN8_API_KEY is not set/);
});

test("inspect prints the tree: kind, name, status, tokens, span id", async () => {
  const file = path.join(scratch, "inspect.cassette.json");
  writeFileSync(file, JSON.stringify(CASSETTE));
  const result = await run(["inspect", file]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.stdout.trimEnd().split(/\r?\n/), [
    `Trace ${TRACE_ID}  Weather Agent  ok  4 spans  1500 ms`,
    "`- agent  weather-agent  ok  [a000000000000001]",
    "   |- llm  chat (gpt-4o-mini)  ok  120 in / 30 out tokens  [a000000000000002]",
    "   |- tool  get_weather  error  [a000000000000003]",
    "   `- llm  chat (gpt-4o-mini)  ok  160 in / 20 out tokens  [a000000000000004]",
  ]);
});

test("inspect fails with exit 1 on a missing file, bad JSON or another format", async () => {
  const missing = await run(["inspect", path.join(scratch, "nope.json")]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Could not read/);

  const bad = path.join(scratch, "bad.json");
  writeFileSync(bad, "{ nope");
  assert.match((await run(["inspect", bad])).stderr, /is not JSON/);

  const other = path.join(scratch, "other.json");
  writeFileSync(other, JSON.stringify({ format: "something-else" }));
  const otherRun = await run(["inspect", other]);
  assert.equal(otherRun.code, 1);
  assert.match(otherRun.stderr, /not a Reincarn8 cassette/);
});

interface HelpCase {
  name: string;
  argv: string[];
  code: number;
  help: boolean;
}

// The cases the Python CLI checks too (python/tests/test_cli.py): which
// arguments print the help (the same text as --help alone) and exit how.
const HELP_CASES = JSON.parse(
  readFileSync(path.resolve("..", "..", "fixtures", "cli-help-cases.json"), "utf8"),
) as HelpCase[];

for (const each of HELP_CASES) {
  test(`help, shared case: ${each.name}`, async () => {
    const help = (await run(["--help"])).stdout;
    const result = await run(each.argv);
    assert.equal(result.code, each.code, result.stderr);
    if (each.help) {
      assert.equal(result.stdout, help);
      assert.equal(result.stderr, "");
    } else {
      assert.equal(result.stdout, "");
    }
  });
}

interface InspectCase {
  name: string;
  cassette: unknown;
  code: number;
  stdout?: string;
  stderr?: string;
}

// The cases the Python CLI checks too (python/tests/test_cli.py): the same
// output, byte for byte, from `inspect cassette.json`.
const INSPECT_CASES = JSON.parse(
  readFileSync(path.resolve("..", "..", "fixtures", "cli-inspect-cases.json"), "utf8"),
) as InspectCase[];

for (const [index, each] of INSPECT_CASES.entries()) {
  test(`inspect, shared case: ${each.name}`, async () => {
    const folder = path.join(scratch, `inspect-case-${index}`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "cassette.json"), JSON.stringify(each.cassette));
    const result = await run(["inspect", "cassette.json"], {}, folder);
    assert.equal(result.code, each.code, result.stderr);
    assert.equal(result.stdout.replace(/\r\n/g, "\n"), each.stdout ?? "");
    assert.equal(result.stderr.replace(/\r\n/g, "\n"), each.stderr ?? "");
  });
}

test("inspect draws a 10,000-deep chain and a flat 20,000-span trace without overflowing", async () => {
  const span = (index: number, parent: number | null) => ({
    spanId: index.toString(16).padStart(16, "0"),
    parentSpanId: parent === null ? null : parent.toString(16).padStart(16, "0"),
    name: `s${index}`,
    kind: "function",
    status: "ok",
  });
  const deep = path.join(scratch, "deep.cassette.json");
  writeFileSync(deep, JSON.stringify({ ...CASSETTE, spans: Array.from({ length: 10_000 }, (_, i) => span(i + 1, i === 0 ? null : i)) }));
  const deepRun = await run(["inspect", deep]);
  assert.equal(deepRun.code, 0, deepRun.stderr);
  const lines = deepRun.stdout.trimEnd().split(/\r?\n/);
  assert.equal(lines.length, 10_001);
  assert.equal(lines.at(-1), `${" ".repeat(96)}\`- [depth 9999] function  s10000  ok  [0000000000002710]`);
  // 96 of drawing, then the span's text and its "  [<id>]".
  assert.ok(Math.max(...lines.map((line) => line.length)) < 160);

  const flat = path.join(scratch, "flat.cassette.json");
  writeFileSync(flat, JSON.stringify({ ...CASSETTE, spans: [span(1, null), ...Array.from({ length: 19_999 }, (_, i) => span(i + 2, 1))] }));
  const flatRun = await run(["inspect", flat]);
  assert.equal(flatRun.code, 0, flatRun.stderr);
  assert.equal(flatRun.stdout.trimEnd().split(/\r?\n/).length, 20_001);
});

test("the command's file is committed, so npm links it in a fresh clone", () => {
  const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { bin: Record<string, string>; files: string[] };
  assert.deepEqual(manifest.bin, { reincarn8: "bin/reincarn8.js" });
  assert.ok(manifest.files.includes("bin"));
});

test("before the build, the command says what to run", async () => {
  const bin = path.join(scratch, "unbuilt", "bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(BIN, path.join(bin, "reincarn8.js"));
  const child = spawn(process.execPath, [path.join(bin, "reincarn8.js"), "--help"]);
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 1);
  assert.match(stderr, /npm run build/);
});
