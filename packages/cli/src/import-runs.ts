import { createReadStream } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";

import { afterStatus, CliError, FAILED, serverMessage, unreachable, wrongKey } from "./cli-error";

export interface ImportOptions {
  file: string;
  /** Only this one of the projects in the file. */
  project: string | undefined;
  baseUrl: string;
  apiKey: string;
  /** For tests: the first wait before a line is sent again, which doubles each time. */
  retryMs?: number;
}

interface Line {
  project: string;
  spans: Array<{ traceId?: unknown }>;
  /** The scores of the run that the spans are of, on its last line. */
  scores?: Array<Record<string, unknown>>;
}

/** The most of one request: what POST /v1/spans takes, and as much text as the longest line but one of a single large span. */
const BATCH_SPANS = 1000;
const BATCH_SIZE = 1_000_000;

/** How often a request is sent again when the server is busy or fails. */
const RETRIES = 5;
const LONGEST_WAIT_MS = 60_000;

function readLine(text: string): Line | null {
  try {
    const value = JSON.parse(text) as Partial<Line> | null;
    const { project, spans, scores = [] } = value ?? {};
    return typeof project === "string" && Array.isArray(spans) && Array.isArray(scores) ? { project, spans, scores } : null;
  } catch {
    return null;
  }
}

/** JSON has no raw line break inside a value, so each is a whole one. Not node:readline, which says nothing of a file it can't read. */
async function* linesOf(file: string): AsyncGenerator<string> {
  let rest = "";
  for await (const chunk of createReadStream(file, { encoding: "utf8", highWaterMark: 1024 * 1024 })) {
    const lines = (rest + (chunk as string)).split("\n");
    rest = lines.pop() ?? "";
    yield* lines;
  }
  yield rest;
}

const count = (number: number, what: string) => `${number.toLocaleString("en-US")} ${what}${number === 1 ? "" : "s"}`;

/** Lines that go in one request, from the first to the last. */
interface Batch {
  spans: Line["spans"];
  scored: Array<{ traceId: unknown; scores: NonNullable<Line["scores"]>; line: number }>;
  /** The length of their text. */
  size: number;
  first: number;
  last: number;
}

/** An answer that is not the one wanted. */
class Refused extends CliError {
  constructor(
    message: string,
    readonly status: number,
    readonly said: string | undefined,
  ) {
    super(message, FAILED);
  }
}

/**
 * Records the runs of a file that the viewer's "Download the runs" made, in
 * the key's project, with their scores. The server keeps a span or a score
 * it has, so a file that stopped midway can be sent again from its start.
 */
export async function importRuns({ file, project, baseUrl, apiKey, retryMs = 1000 }: ImportOptions): Promise<string> {
  const runs = new Set<unknown>();
  const projects = new Set<string>();
  let [steps, had, scores] = [0, 0, 0];
  /** False once the server, from before there were scores, has said so. */
  let takesScores = true;
  let batch: Batch | undefined;

  const flush = async () => {
    if (batch !== undefined) {
      const { spans, scored, first, last } = batch;
      const { accepted = 0, duplicates = 0 } = await ask<{ accepted?: number; duplicates?: number }>(
        first === last ? `line ${first}` : `lines ${first} to ${last}`,
        "/v1/spans",
        { spans },
      );
      steps += accepted;
      had += duplicates;
      spans.forEach(({ traceId }) => runs.add(traceId));
      for (const run of scored) {
        await score(run);
      }
      batch = undefined;
    }
  };

  try {
    let number = 0;
    for await (const text of linesOf(file)) {
      number += 1;
      if (text.trim() === "") {
        continue;
      }
      const line = readLine(text);
      if (line === null) {
        await flush();
        throw new CliError(withProgress(`${file}, line ${number}: not a line of a file from "Download the runs".`), FAILED);
      }
      projects.add(line.project);
      if (project !== undefined && line.project !== project) {
        continue;
      }
      if (batch !== undefined && (batch.spans.length + line.spans.length > BATCH_SPANS || batch.size + text.length > BATCH_SIZE)) {
        await flush();
      }
      batch ??= { spans: [], scored: [], size: 0, first: number, last: number };
      batch.spans.push(...line.spans);
      if (line.scores !== undefined && line.scores.length > 0) {
        batch.scored.push({ traceId: line.spans[0]?.traceId, scores: line.scores, line: number });
      }
      batch.size += text.length;
      batch.last = number;
    }
    await flush();
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    throw new CliError(`Could not read ${file}: ${error instanceof Error ? error.message : String(error)}`, FAILED);
  }

  if (project !== undefined && !projects.has(project)) {
    const names = [...projects].map((name) => JSON.stringify(name)).join(", ");
    throw new CliError(`${file} has no project ${JSON.stringify(project)}. ${names === "" ? "It is empty" : `It has ${names}`}.`, FAILED);
  }
  const tooOld = takesScores ? "" : " Without their scores: this server is from before there were any.";
  if (steps === 0 && scores === 0) {
    return runs.size === 0 ? `${file} has no runs.` : `Nothing new: the project has ${runs.size === 1 ? "this run" : `these ${count(runs.size, "run")}`} already.${tooOld}`;
  }
  if (steps === 0) {
    return `Recorded ${count(scores, "score")}. The project had ${runs.size === 1 ? "the run" : `the ${count(runs.size, "run")}`} already.`;
  }
  const withScores = scores === 0 ? "" : `, with ${count(scores, "score")}`;
  return `Recorded ${count(steps, "step")} in ${count(runs.size, "run")}${withScores}.${had === 0 ? "" : ` It had ${count(had, "step")} of them already.`}${tooOld}`;

  /** What stopped it, and how far it came. */
  function withProgress(why: string): string {
    const recorded = [steps === 0 ? [] : count(steps, "step"), scores === 0 ? [] : count(scores, "score")].flat().join(" and ");
    return recorded === "" ? why : `${why} Recorded before it: ${recorded}. Run it again to go on.`;
  }

  /** Gives a run the scores it does not have: one it has may be newer than the file's. */
  async function score(run: Batch["scored"][number]): Promise<void> {
    if (!takesScores) {
      return;
    }
    const path = `/v1/traces/${encodeURIComponent(String(run.traceId))}/scores`;
    try {
      const { scores: there = [] } = await ask<{ scores?: Array<{ name: string }> }>(`line ${run.line}`, path);
      const names = new Set<unknown>(there.map(({ name }) => name));
      for (const { name, good, value, note } of run.scores.filter((one) => !names.has(one.name))) {
        await ask(`line ${run.line}`, path, { name, good, value, note });
        scores += 1;
      }
    } catch (error) {
      if (!(error instanceof Refused && error.status === 404)) {
        throw error;
      }
      // Else the run is gone again: the server deletes what is older than it keeps.
      takesScores = !(error.said ?? "").startsWith("No route");
    }
  }

  /** What the server answers, after as many tries as it takes. With a body it is a POST. `lines` are those it is about. */
  async function ask<Answer extends object>(lines: string, path: string, body?: object): Promise<Answer> {
    for (let tried = 0; ; tried += 1) {
      let problem: CliError;
      let after: number | undefined;
      try {
        const response = await fetch(`${baseUrl}${path}`, {
          headers: { authorization: `Bearer ${apiKey}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
          ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
        });
        const answer: unknown = await response.json().catch(() => undefined);
        if (response.ok) {
          return (answer ?? {}) as Answer;
        }
        const message = serverMessage(answer);
        if (response.status === 401) {
          throw wrongKey(message);
        }
        const why = `${file}, ${lines}: the server answered ${response.status}${afterStatus(response.status, message) || "."}`;
        problem = new Refused(withProgress(why), response.status, message);
        if (response.status !== 429 && response.status < 500) {
          throw problem;
        }
        after = Number(response.headers.get("retry-after") ?? Number.NaN) * 1000;
      } catch (error) {
        if (error instanceof CliError) {
          throw error;
        }
        problem = unreachable(baseUrl, error);
      }
      if (tried === RETRIES) {
        throw problem;
      }
      await wait(Math.min(after !== undefined && after >= 0 ? after : retryMs * 2 ** tried, LONGEST_WAIT_MS));
    }
  }
}
