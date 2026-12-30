/** How the ids of sample runs start (packages/server/src/modules/samples/sample-runs.ts). */
const PREFIX = "5a3b1e5a3b1e";
/** After it, which of a project's sample runs it is; the rest of the id is the project's. */
const FAILED = "01";
const REPLAY = "02";

/** Whether a run is one of those the server makes to look around in: no agent is behind it. */
export const isSampleRun = (traceId: string): boolean => traceId.startsWith(PREFIX);

/** The replay that came with a sample run; null when none did. */
export function sampleReplayOf(traceId: string): string | null {
  return traceId.startsWith(PREFIX + FAILED) ? PREFIX + REPLAY + traceId.slice(PREFIX.length + FAILED.length) : null;
}
