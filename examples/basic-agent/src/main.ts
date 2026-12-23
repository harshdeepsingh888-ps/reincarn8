import { existsSync } from "node:fs";
import path from "node:path";

import { createReincarn8 } from "@reincarn8/sdk";

import { runAgent } from "./agent";
import { serverUrl } from "./base-url";
import { createFakeOpenAI } from "./fake-openai";
import { NO_KEY_MESSAGE, runSummary } from "./summary";

// The repository's root .env, where the README has you put
// REINCARN8_API_KEY. Variables already set in the shell win.
const rootEnv = path.resolve(__dirname, "..", "..", "..", ".env");
if (existsSync(rootEnv) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(rootEnv);
}

async function main(): Promise<void> {
  // Reads REINCARN8_API_KEY; the server is REINCARN8_BASE_URL, or this repository's own (PORT in .env).
  const r8 = createReincarn8({ baseUrl: serverUrl() });

  const { traceId, answer } = await runAgent(r8, createFakeOpenAI());

  // A short script must wait for its spans to be sent before it exits.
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
