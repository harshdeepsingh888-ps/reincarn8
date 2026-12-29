#!/usr/bin/env node
// Sends how the cassette tests went to a Reincarn8 server, which keeps their
// history (POST /v1/test-runs, docs/INGESTION_API.md). No dependencies: it
// runs with the Node on the runner.
//
//   REINCARN8_BASE_URL=… REINCARN8_API_KEY=… node upload.mjs <report-dir>
//
// Never fails the job: whether the tests passed is what the job is about.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { readReports } from "./summary.mjs";

/** What the server takes. */
const MAX_TESTS = 500;
const TRIES = 3;
const TIMEOUT_MS = 15_000;

/** The parts of a report that the history has: not the replay in it, which can be large. */
function testOf(report) {
  const { name, status, durationMs, calls, failure } = report;
  const divergenceCount = report.divergenceCount ?? (Array.isArray(report.divergences) ? report.divergences.length : null);
  return { name, status: status === "passed" || status === "recorded" ? status : "failed", durationMs, calls, divergenceCount, failure };
}

function git(...args) {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

function event(env) {
  try {
    return JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  } catch {
    return {};
  }
}

/** Where the tests ran: from GitHub Actions, GitLab CI, or git. */
export function whereFrom(env, { readEvent = event, runGit = git } = {}) {
  if (env.GITHUB_ACTIONS === "true") {
    const { pull_request: pull, head_commit: head } = readEvent(env);
    return {
      // For a pull request GITHUB_SHA is a merge that nobody made.
      branch: env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME,
      commit: pull?.head?.sha ?? env.GITHUB_SHA,
      title: pull?.title === undefined ? head?.message?.split("\n")[0] : `${pull.title} (#${pull.number})`,
      url: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
    };
  }
  if (env.GITLAB_CI === "true") {
    return { branch: env.CI_COMMIT_REF_NAME, commit: env.CI_COMMIT_SHA, title: env.CI_COMMIT_TITLE, url: env.CI_JOB_URL };
  }
  return { branch: runGit("branch", "--show-current"), commit: runGit("rev-parse", "HEAD"), title: runGit("log", "-1", "--format=%s") };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sends them, and answers the address of their page; throws what to say when that does not work. */
export async function upload(reports, { baseUrl, apiKey, from, fetchImpl = fetch, retryMs = 1000 }) {
  const server = baseUrl.trim().replace(/\/+$/, "");
  // Those that failed first: they matter most if there are too many.
  const tests = reports.map(testOf).sort((a, b) => Number(b.status === "failed") - Number(a.status === "failed"));
  const request = {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey.trim()}`, "content-type": "application/json" },
    body: JSON.stringify({ ...from, tests: tests.slice(0, MAX_TESTS) }),
    // The key goes to no other server.
    redirect: "manual",
  };
  for (let tried = 1; ; tried += 1) {
    const { id, problem, again } = await send(`${server}/v1/test-runs`, request, server, fetchImpl);
    if (id !== undefined) {
      return `${server}/tests/${id}`;
    }
    if (!again || tried === TRIES) {
      throw new Error(problem);
    }
    await wait(retryMs * 2 ** (tried - 1));
  }
}

async function send(url, request, server, fetchImpl) {
  let response;
  let answer;
  try {
    response = await fetchImpl(url, { ...request, signal: AbortSignal.timeout(TIMEOUT_MS) });
    answer = await response.json().catch(() => undefined);
  } catch (error) {
    return { problem: `${server} could not be reached: ${error.cause?.code ?? error.name}`, again: true };
  }
  if (response.ok && typeof answer?.id === "string") {
    return { id: answer.id };
  }
  const why = answer?.error?.message;
  return {
    problem:
      response.status === 404 || response.ok
        ? `${server} keeps no history of tests: it is an older Reincarn8 server, or not one`
        : `${server} answered ${response.status}${typeof why === "string" ? `: ${why}` : ""}`,
    again: response.status === 429 || response.status >= 500,
  };
}

async function main() {
  const { env } = process;
  // From secrets, which a pull request from a fork does not get.
  if (!env.REINCARN8_BASE_URL?.trim() || !env.REINCARN8_API_KEY?.trim()) {
    console.log("Not sending the results: there is no server or no api-key (a pull request from a fork gets no secrets).");
    return;
  }
  const reports = readReports(process.argv[2] ?? env.REINCARN8_REPORT_DIR ?? ".reincarn8/reports");
  if (reports.length === 0) {
    console.log("Not sending the results: no reports were written.");
    return;
  }
  try {
    console.log(`The results are at ${await upload(reports, { baseUrl: env.REINCARN8_BASE_URL, apiKey: env.REINCARN8_API_KEY, from: whereFrom(env) })}`);
  } catch (error) {
    // One line, and no command to the runner can hide in what the server said.
    console.log(`::warning title=Reincarn8 replay tests::The results were not sent. ${error.message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
