import { ValidationError } from "../../shared/errors";
import type { JsonObject } from "../../shared/json";
import { isRecord } from "../../shared/validation";

/** How the cassette tests of one CI job went, as the replay-tests action sends it. */
export interface NewTestRun {
  branch: string | null;
  commit: string | null;
  title: string | null;
  url: string | null;
  tests: TestResult[];
}

export interface TestResult {
  name: string;
  /** "recorded": it made its cassette in this run, and was not checked against one. */
  status: "passed" | "failed" | "recorded";
  durationMs: number | null;
  /** The model and tool calls: from the cassette, made, and refused. Null when it did not get so far. */
  calls: { cached: number; live: number; blocked: number } | null;
  divergenceCount: number | null;
  /** Why it failed; null when it did not. */
  failure: string | null;
}

export const MAX_TESTS = 500;
const MAX_NAME_LENGTH = 300;
const MAX_TEXT_LENGTH = 300;
const MAX_URL_LENGTH = 1000;
/** Of one failure; and of all in a run, or 500 long ones would be a megabyte. */
const MAX_FAILURE_LENGTH = 4000;
const MAX_FAILURES_LENGTH = 60_000;

const STATUSES: readonly string[] = ["passed", "failed", "recorded"];

/** PostgreSQL's text and jsonb hold no U+0000, and no half of a surrogate pair. */
const storable = (text: string) => text.replace(/\u0000|\p{Surrogate}/gu, "\uFFFD");
/** Of a storable text, and storable: a cut can split a pair. */
const cut = (text: string, most: number) => (text.length <= most ? text : storable(`${text.slice(0, Math.max(0, most - 1))}…`));

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1e9;

/**
 * Reads what was sent; throws, with every problem, when it is not a test run.
 * A long text is cut rather than refused: a history without the end of a
 * failure beats one without the run.
 */
export function readTestRun(body: unknown): NewTestRun {
  if (!isRecord(body)) {
    throw new ValidationError("The body must be a JSON object with tests");
  }
  const issues: JsonObject[] = [];
  const problem = (field: string, message: string) => void issues.push({ field, message });

  const text = (name: "branch" | "commit" | "title"): string | null => {
    const value = body[name];
    if (value === undefined || value === null || value === "") {
      return null;
    }
    if (typeof value !== "string") {
      problem(name, "Must be a string");
      return null;
    }
    return cut(storable(value), MAX_TEXT_LENGTH);
  };
  const branch = text("branch");
  const commit = text("commit");
  const title = text("title");

  let url: string | null = null;
  if (body.url !== undefined && body.url !== null && body.url !== "") {
    // The viewer links to it, so no javascript: address.
    if (typeof body.url === "string" && body.url.length <= MAX_URL_LENGTH && /^https?:\/\//i.test(body.url) && URL.canParse(body.url)) {
      url = new URL(body.url).href;
    } else {
      problem("url", `Must be an http or https address of at most ${MAX_URL_LENGTH} characters`);
    }
  }

  const tests: TestResult[] = [];
  if (!Array.isArray(body.tests) || body.tests.length === 0 || body.tests.length > MAX_TESTS) {
    problem("tests", `Must be a list of 1 to ${MAX_TESTS} tests`);
  } else {
    body.tests.forEach((value: unknown, index) => {
      const at = `tests[${index}]`;
      if (!isRecord(value)) {
        problem(at, "Must be an object");
        return;
      }
      if (typeof value.name !== "string" || value.name === "") {
        problem(`${at}.name`, "Must be a string that is not empty");
        return;
      }
      if (typeof value.status !== "string" || !STATUSES.includes(value.status)) {
        problem(`${at}.status`, `Must be one of ${STATUSES.join(", ")}`);
        return;
      }
      const { calls } = value;
      tests.push({
        name: cut(storable(value.name), MAX_NAME_LENGTH),
        status: value.status as TestResult["status"],
        durationMs: isCount(value.durationMs) ? Math.round(value.durationMs) : null,
        calls: isRecord(calls) && isCount(calls.cached) && isCount(calls.live) && isCount(calls.blocked) ? { cached: calls.cached, live: calls.live, blocked: calls.blocked } : null,
        divergenceCount: isCount(value.divergenceCount) ? value.divergenceCount : null,
        failure: value.status === "failed" && typeof value.failure === "string" ? storable(value.failure) : null,
      });
    });
  }
  if (issues.length > 0) {
    throw new ValidationError(`The test run has ${issues.length === 1 ? "a problem" : `${issues.length} problems`}`, issues.slice(0, 100));
  }

  // Those that failed first, for a reader; both by name, so that two runs compare.
  tests.sort((a, b) => Number(b.status === "failed") - Number(a.status === "failed") || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  let left = MAX_FAILURES_LENGTH;
  for (const test of tests) {
    if (test.failure !== null) {
      test.failure = cut(test.failure, Math.min(MAX_FAILURE_LENGTH, left));
      left -= test.failure.length;
    }
  }
  return { branch, commit, title, url, tests };
}
