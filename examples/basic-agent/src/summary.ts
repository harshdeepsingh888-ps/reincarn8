import { serverUrl, viewerUrl } from "./base-url";
import { fetchCommand } from "./fetch-command";

/** Printed when nothing was recorded because REINCARN8_API_KEY is not set. */
export const NO_KEY_MESSAGE =
  "\nNothing was recorded: REINCARN8_API_KEY is not set. Copy the key the server printed when it\n" +
  'first started ("your first API key"), or create one with\n' +
  '  npm run keys:create -- --project "basic-agent"\n' +
  "and put it in .env as REINCARN8_API_KEY=<key>.";

/** What main.ts prints after a recorded run: the viewer link first, then how to fetch the JSON. */
export function runSummary(
  traceId: string,
  stats: { exportedSpans: number; droppedSpans: number },
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (stats.exportedSpans === 0) {
    // No link to a trace the server never got.
    return [
      `Trace ID: ${traceId} (0 spans sent, ${stats.droppedSpans} dropped)`,
      "",
      `Nothing reached the server at ${serverUrl(env)}. Is it running (npm run dev)? Is REINCARN8_BASE_URL right?`,
    ];
  }
  return [
    `Trace ID: ${traceId} (${stats.exportedSpans} spans sent, ${stats.droppedSpans} dropped)`,
    "",
    "Open it in the web UI:",
    `  ${viewerUrl(env)}/traces/${traceId}`,
    "",
    "Or fetch the JSON:",
    `  ${fetchCommand(`${serverUrl(env)}/v1/traces/${traceId}`, platform, env)}`,
  ];
}
