import { spawn } from "node:child_process";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { REPO_ROOT } from "./environment";

export const SERVER_DIR = path.join(REPO_ROOT, "packages", "server");
export const WEB_DIR = path.join(REPO_ROOT, "packages", "web");

export interface RunningServer {
  /** What it printed until now. */
  output(): string;
  stop(): void;
}

/** Starts the real server with the built viewer, and waits until it is healthy. `preload`: a module that runs before it. */
export async function startServer(port: number, env: NodeJS.ProcessEnv, preload?: string): Promise<RunningServer> {
  const before = preload === undefined ? [] : ["--import", preload];
  let output = "";
  const server = spawn(process.execPath, [...before, "--import", "tsx", "src/server.ts"], {
    cwd: SERVER_DIR,
    env: { ...env, PORT: String(port), REINCARN8_UI_DIR: path.join(WEB_DIR, "dist") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  server.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const stop = () => {
    if (server.exitCode === null) {
      server.kill();
    }
  };

  const deadline = Date.now() + 30_000;
  while (server.exitCode === null && Date.now() < deadline) {
    const answer = await fetch(`http://localhost:${port}/health`).catch(() => undefined);
    if (answer?.ok === true) {
      return { output: () => output, stop };
    }
    await sleep(200);
  }
  stop();
  throw new Error(`The server did not start on port ${port}:\n${output}`);
}
