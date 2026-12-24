import { existsSync } from "node:fs";
import path from "node:path";

import { createExampleReincarn8 } from "./base-url";
import { loadRecordedRun, runCiDoctor } from "./claude-agent";
import { NO_KEY_MESSAGE, runSummary } from "./summary";

// The repository's root .env, as in main.ts. Variables already set in the shell win.
const rootEnv = path.resolve(__dirname, "..", "..", "..", ".env");
if (existsSync(rootEnv) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(rootEnv);
}

async function main(): Promise<void> {
  // Reads REINCARN8_API_KEY; the server is REINCARN8_BASE_URL, or this repository's own (PORT in .env).
  const r8 = createExampleReincarn8();
  console.log("Streaming a recorded Claude Agent SDK run (about 7 seconds)...");
  const { traceId, answer } = await runCiDoctor(r8, loadRecordedRun());
  await r8.shutdown();

  console.log(`Answer: ${answer}`);
  if (/^0+$/.test(traceId)) {
    console.log(NO_KEY_MESSAGE);
    return;
  }
  for (const line of runSummary(traceId, r8.stats())) {
    console.log(line);
  }
}

void main();
