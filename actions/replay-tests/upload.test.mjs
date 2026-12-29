import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

import { upload, whereFrom } from "./upload.mjs";

const SCRIPT = fileURLToPath(new URL("./upload.mjs", import.meta.url));
const dir = mkdtempSync(path.join(tmpdir(), "replay-upload-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const passed = { name: "weather", cassette: "/home/me/w.json", status: "passed", durationMs: 41, calls: { cached: 3, live: 1, blocked: 0 }, divergences: [], replay: { large: true }, failure: null };
const failed = { ...passed, name: "refund", status: "failed", divergences: [{}, {}], failure: "changed" };

/** A server that answers these in turn, and what it was sent. */
function answering(...answers) {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, ...init });
    const answer = answers.shift();
    if (answer instanceof Error) {
      throw answer;
    }
    return Response.json(answer[1], { status: answer[0] });
  };
  return { sent, options: { baseUrl: " https://r8.example.com/ ", apiKey: "at_1\n", from: { branch: "main" }, fetchImpl, retryMs: 1 } };
}

test("sends the results without the replays, those that failed first, and says where they are", async () => {
  const { sent, options } = answering([201, { id: "42" }]);
  assert.equal(await upload([passed, failed, { name: "c.json", status: "unreadable", failure: "nope" }], options), "https://r8.example.com/tests/42");
  const [{ url, headers, body, redirect }] = sent;
  assert.deepEqual([url, headers.authorization, redirect], ["https://r8.example.com/v1/test-runs", "Bearer at_1", "manual"]);
  assert.deepEqual(JSON.parse(body), {
    branch: "main",
    tests: [
      { name: "refund", status: "failed", durationMs: 41, calls: passed.calls, divergenceCount: 2, failure: "changed" },
      { name: "c.json", status: "failed", divergenceCount: null, failure: "nope" },
      { name: "weather", status: "passed", durationMs: 41, calls: passed.calls, divergenceCount: 0, failure: null },
    ],
  });
});

test("tries again when the server is busy or away, and not when it says no", async () => {
  const away = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  const busy = answering(away, [503, {}], [201, { id: "1" }]);
  assert.equal(await upload([passed], busy.options), "https://r8.example.com/tests/1");
  assert.equal(busy.sent.length, 3);
  await assert.rejects(upload([passed], answering(away, away, away).options), { message: "https://r8.example.com could not be reached: ECONNREFUSED" });
  const wrong = answering([401, { error: { message: "Invalid API key" } }]);
  await assert.rejects(upload([passed], wrong.options), { message: "https://r8.example.com answered 401: Invalid API key" });
  assert.equal(wrong.sent.length, 1);
  await assert.rejects(upload([passed], answering([404, {}]).options), { message: /keeps no history of tests/ });
});

test("where the tests ran: a pull request by its own branch and commit, a push, GitLab, or git", () => {
  const github = { GITHUB_ACTIONS: "true", GITHUB_REF_NAME: "12/merge", GITHUB_SHA: "merge", GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "a/b", GITHUB_RUN_ID: "9" };
  const url = "https://github.com/a/b/actions/runs/9";
  assert.deepEqual(whereFrom({ ...github, GITHUB_HEAD_REF: "fix" }, { readEvent: () => ({ pull_request: { number: 12, title: "Fix it", head: { sha: "abc" } } }) }), { branch: "fix", commit: "abc", title: "Fix it (#12)", url });
  assert.deepEqual(whereFrom({ ...github, GITHUB_REF_NAME: "main", GITHUB_SHA: "def", GITHUB_HEAD_REF: "" }, { readEvent: () => ({ head_commit: { message: "One\n\nmore" } }) }), { branch: "main", commit: "def", title: "One", url });
  assert.deepEqual(whereFrom({ GITLAB_CI: "true", CI_COMMIT_REF_NAME: "main", CI_COMMIT_SHA: "1", CI_COMMIT_TITLE: "t", CI_JOB_URL: "https://gitlab.com/x" }), { branch: "main", commit: "1", title: "t", url: "https://gitlab.com/x" });
  assert.deepEqual(whereFrom({}, { runGit: (command) => command }), { branch: "branch", commit: "rev-parse", title: "log" });
});

/** Runs the script as the action does. */
const runScript = (env, folder = dir) =>
  new Promise((resolve) => execFile(process.execPath, [SCRIPT, folder], { env: { PATH: process.env.PATH, ...env } }, (error, stdout) => resolve({ code: error?.code ?? 0, stdout })));

test("the script never fails the job: without a key, without reports, or when the server says no", async (t) => {
  assert.deepEqual(await runScript({ REINCARN8_BASE_URL: "http://127.0.0.1:1" }), {
    code: 0,
    stdout: "Not sending the results: there is no server or no api-key (a pull request from a fork gets no secrets).\n",
  });
  const answers = [[400, { error: { message: "no\n::error::hidden 100%" } }], [201, { id: "7" }]];
  const server = createServer((request, response) => {
    request.resume().on("end", () => {
      const [status, body] = answers.shift();
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const env = { REINCARN8_BASE_URL: `http://127.0.0.1:${server.address().port}`, REINCARN8_API_KEY: "at_1" };
  assert.deepEqual(await runScript(env, path.join(dir, "none")), { code: 0, stdout: "Not sending the results: no reports were written.\n" });
  writeFileSync(path.join(dir, "a.json"), JSON.stringify(passed));
  const no = await runScript(env);
  assert.equal(no.code, 0);
  assert.equal(no.stdout, `::warning title=Reincarn8 replay tests::The results were not sent. ${env.REINCARN8_BASE_URL} answered 400: no%0A::error::hidden 100%25\n`);
  assert.deepEqual(await runScript(env), { code: 0, stdout: `The results are at ${env.REINCARN8_BASE_URL}/tests/7\n` });
});
