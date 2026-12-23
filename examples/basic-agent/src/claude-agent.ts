/**
 * A recorded Claude Agent SDK run, streamed through traceClaudeAgent as
 * query() would stream it: see what a Claude Agent SDK trace looks like
 * with no Claude Code CLI, no SDK install and no API key.
 *
 * With the real SDK it is the same loop over query({ prompt, options })
 * instead of recordedMessages(); see the "Claude Agent SDK" section of
 * packages/sdk/README.md.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { traceClaudeAgent, type Reincarn8 } from "@reincarn8/sdk";

interface RecordedRun {
  prompt: string;
  messages: Array<{ atMs: number; message: unknown }>;
}

export function loadRecordedRun(file = path.join(__dirname, "claude-agent-run.json")): RecordedRun {
  return JSON.parse(readFileSync(file, "utf8")) as RecordedRun;
}

/** The run's messages, each at its recorded arrival time times `pace` (0: all at once). */
export async function* recordedMessages(run: RecordedRun, pace = 1): AsyncGenerator<unknown> {
  let elapsedMs = 0;
  for (const { atMs, message } of run.messages) {
    if (pace > 0 && atMs > elapsedMs) {
      await sleep((atMs - elapsedMs) * pace);
    }
    elapsedMs = atMs;
    yield message;
  }
}

/** Your code around the agent, traced as "ci-doctor"; the run is recorded under it. */
export async function runCiDoctor(
  r8: Reincarn8,
  run: RecordedRun,
  pace = 1,
): Promise<{ traceId: string; answer: string | undefined }> {
  return r8.trace("ci-doctor", { input: run.prompt }, async (span) => {
    let answer: string | undefined;
    for await (const message of traceClaudeAgent(recordedMessages(run, pace), { input: run.prompt, reincarn8: r8 })) {
      const { type, result } = message as { type?: string; result?: string };
      if (type === "result") {
        answer = result;
      }
    }
    return { traceId: span.traceId, answer };
  });
}
