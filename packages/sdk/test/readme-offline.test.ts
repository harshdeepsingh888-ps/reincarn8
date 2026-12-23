import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

/**
 * README.md's "Try it offline", walked as written: its two files, from the
 * README's own code blocks, in a fresh folder that imports the built SDK
 * (npm run build, which CI runs before the tests), then record, a plain run,
 * and the README's own prompt edit. The failure the run prints must be the
 * README's quoted block, its span id aside. Every net.connect and
 * net.createConnection, in every process the runs start, records the call and
 * throws, and none may happen.
 */

const sdk = path.join(__dirname, "..");
const README = path.join(sdk, "README.md");
const built = ["index.mjs", "testing.mjs"].every((file) => existsSync(path.join(sdk, "dist", file)));

/** The "Try it offline" section, up to the next ## heading. */
function section(): string {
  const text = readFileSync(README, "utf8").replace(/\r\n/g, "\n");
  const start = text.indexOf("## Try it offline\n");
  assert.ok(start >= 0, "README.md has no Try it offline section");
  const end = text.indexOf("\n## ", start + 3);
  return text.slice(start, end === -1 ? undefined : end);
}

/** Each file the section says to save: "Save this as `name`", then its ```js block. */
function files(text: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of text.matchAll(/Save this as `([^`]+)`[^\n]*\n(?:[^\n]*\n)*?```js\n([\s\S]*?)\n```/g)) {
    found.set(match[1] as string, `${match[2] as string}\n`);
  }
  return found;
}

/** A preload for every process: net.connect, net.createConnection and Socket#connect record the call, then throw. */
const GUARD = `
import net from "node:net";
import { appendFileSync } from "node:fs";
const log = process.env.REINCARN8_NET_LOG;
function refuse(name) {
  return function () {
    appendFileSync(log, name + "\\n");
    throw new Error("the offline section must not use the network (" + name + ")");
  };
}
net.connect = refuse("net.connect");
net.createConnection = refuse("net.createConnection");
net.Socket.prototype.connect = refuse("net.Socket#connect");
`;

test("README.md's Try it offline runs as written, with no network", { skip: !built && "needs npm run build" }, () => {
  const text = section();
  const saved = files(text);
  assert.deepEqual([...saved.keys()], ["agent.mjs", "agent.test.mjs"]);
  assert.match(text, /\$env:REINCARN8_RECORD = "missing"; node --test; Remove-Item Env:REINCARN8_RECORD/);
  assert.match(text, /REINCARN8_RECORD=missing node --test/);
  assert.match(text, /`cassettes\/umbrella-agent\.cassette\.json`/);
  assert.match(text, /`reincarn8: recording cassettes \(missing, from REINCARN8_RECORD\)`/);
  const [, before, after] = /change `([^`]+)` to `([^`]+)`/.exec(text) ?? [];
  assert.ok(before !== undefined && after !== undefined);
  const quoted = (/```text\n([\s\S]*?)\n *```/.exec(text)?.[1] ?? "").split("\n").map((line) => line.trim());

  const dir = mkdtempSync(path.join(tmpdir(), "reincarn8-offline-"));
  try {
    // The folder the README's npm install makes: the SDK under node_modules/@reincarn8/sdk.
    mkdirSync(path.join(dir, "node_modules", "@reincarn8"), { recursive: true });
    symlinkSync(sdk, path.join(dir, "node_modules", "@reincarn8", "sdk"), "junction");
    for (const [name, code] of saved) {
      writeFileSync(path.join(dir, name), code);
    }
    const guard = path.join(dir, "..", `${path.basename(dir)}-net-guard.mjs`);
    writeFileSync(guard, GUARD);
    const netLog = path.join(dir, "..", `${path.basename(dir)}-net.log`);
    const env: NodeJS.ProcessEnv = { ...process.env, REINCARN8_NET_LOG: netLog };
    delete env.REINCARN8_RECORD;
    delete env.REINCARN8_API_KEY;
    delete env.REINCARN8_REPORT_DIR;
    delete env.NODE_TEST_CONTEXT; // set by the runner of this file; the child is a runner of its own
    env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(guard).href}`.trim();

    // The guard works: a script that connects is stopped, and logged.
    const probe = spawnSync(process.execPath, ["-e", 'require("node:net").connect(9, "127.0.0.1")'], { env, encoding: "utf8" });
    assert.notEqual(probe.status, 0);
    assert.equal(readFileSync(netLog, "utf8"), "net.connect\n");
    rmSync(netLog);

    const nodeTest = (extra: NodeJS.ProcessEnv = {}) =>
      spawnSync(process.execPath, ["--test", "--test-reporter=tap"], { cwd: dir, env: { ...env, ...extra }, encoding: "utf8" });

    // 1. Record: it passes, says it records, and writes the cassette.
    const recorded = nodeTest({ REINCARN8_RECORD: "missing" });
    assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
    assert.match(recorded.stdout + recorded.stderr, /reincarn8: recording cassettes \(missing, from REINCARN8_RECORD\)/);
    assert.ok(existsSync(path.join(dir, "cassettes", "umbrella-agent.cassette.json")));

    // 2. A plain run replays and passes, and says nothing about recording.
    const replayed = nodeTest();
    assert.equal(replayed.status, 0, replayed.stdout + replayed.stderr);
    assert.doesNotMatch(replayed.stdout + replayed.stderr, /recording cassettes/);

    // 3. The README's edit: the run fails with the quoted message.
    const agent = path.join(dir, "agent.mjs");
    const source = readFileSync(agent, "utf8");
    assert.equal(source.split(before).length, 2);
    writeFileSync(agent, source.replace(before, after));
    const failed = nodeTest();
    assert.equal(failed.status, 1);
    // TAP's "error: |-" block, at whatever depth this Node nests it: the lines indented two more.
    const block = /\n( *)error: \|-\n((?:\1 {2}.*\n)+)/.exec(failed.stdout)?.[2] ?? "";
    const printed = block.trimEnd().split("\n").map((line) => line.trim());
    const id = /recorded span [0-9a-f]{16}/g;
    assert.deepEqual(
      printed.map((line) => line.replace(id, "recorded span <id>")),
      quoted.map((line) => line.replace(id, "recorded span <id>")),
    );
    assert.equal(printed.at(-1), "If the change is intended, record the cassette again with REINCARN8_RECORD=all.");

    assert.equal(existsSync(netLog), false, existsSync(netLog) ? readFileSync(netLog, "utf8") : "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    for (const leftover of [`${path.basename(dir)}-net-guard.mjs`, `${path.basename(dir)}-net.log`]) {
      rmSync(path.join(dir, "..", leftover), { force: true });
    }
  }
});
