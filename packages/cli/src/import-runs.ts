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
    return typeof value?.project === "string" && Array.isArray(value.spans) ? (value as Line) : null;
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
  /** The length of their text. */
  size: number;
  first: number;
  last: number;
}

/**
 * Records the runs of a file that the viewer's "Download the runs" made, in
 * the key's project. The server keeps a span it has, so a file that stopped
 * midway can be sent again from its start.
 */
export async function importRuns({ file, project, baseUrl, apiKey, retryMs = 1000 }: ImportOptions): Promise<string> {
  const runs = new Set<unknown>();
  const projects = new Set<string>();
  let [steps, had] = [0, 0];
  let batch: Batch | undefined;

  const flush = async () => {
    if (batch !== undefined) {
      const { accepted, duplicates } = await send(batch);
      steps += accepted;
      had += duplicates;
      batch.spans.forEach(({ traceId }) => runs.add(traceId));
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
        throw stopped(`${file}, line ${number}: not a line of a file from "Download the runs".`);
      }
      projects.add(line.project);
      if (project !== undefined && line.project !== project) {
        continue;
      }
      if (batch !== undefined && (batch.spans.length + line.spans.length > BATCH_SPANS || batch.size + text.length > BATCH_SIZE)) {
        await flush();
      }
      batch ??= { spans: [], size: 0, first: number, last: number };
      batch.spans.push(...line.spans);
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
  if (steps === 0) {
    return runs.size === 0 ? `${file} has no runs.` : `Nothing new: the project has ${runs.size === 1 ? "this run" : `these ${count(runs.size, "run")}`} already.`;
  }
  return `Recorded ${count(steps, "step")} in ${count(runs.size, "run")}.${had === 0 ? "" : ` It had ${count(had, "step")} of them already.`}`;

  /** What stopped it, and how far it came. */
  function stopped(why: string): CliError {
    return new CliError(steps === 0 ? why : `${why} Recorded before it: ${count(steps, "step")}. Run it again to go on.`, FAILED);
  }

  async function send({ spans, first, last }: Batch): Promise<{ accepted: number; duplicates: number }> {
    const body = JSON.stringify({ spans });
    for (let tried = 0; ; tried += 1) {
      let problem: CliError;
      let after: number | undefined;
      try {
        const response = await fetch(`${baseUrl}/v1/spans`, {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
          body,
        });
        const answer: unknown = await response.json().catch(() => undefined);
        if (response.ok) {
          const { accepted = 0, duplicates = 0 } = (answer ?? {}) as { accepted?: number; duplicates?: number };
          return { accepted, duplicates };
        }
        const message = serverMessage(answer);
        if (response.status === 401) {
          throw wrongKey(message);
        }
        const lines = first === last ? `line ${first}` : `lines ${first} to ${last}`;
        problem = stopped(`${file}, ${lines}: the server answered ${response.status}${afterStatus(response.status, message) || "."}`);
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
