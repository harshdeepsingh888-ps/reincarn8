import { readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

/** The keys the CLI takes from a .env file; the rest is the server's. */
const KEYS = ["REINCARN8_API_KEY", "REINCARN8_BASE_URL", "PORT"] as const;

/**
 * The environment the CLI works with: the shell's, plus REINCARN8_API_KEY,
 * REINCARN8_BASE_URL and PORT from the .env in the current folder (the
 * clone's root, or your own project), where the shell does not set them.
 * A missing, unreadable or malformed file adds nothing.
 */
export function withDotEnv(env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  let parsed: Record<string, string | undefined>;
  try {
    parsed = parseEnv(readFileSync(path.join(cwd, ".env"), "utf8"));
  } catch {
    return env;
  }
  const merged: NodeJS.ProcessEnv = { ...env };
  for (const key of KEYS) {
    const value = parsed[key];
    if (merged[key] === undefined && typeof value === "string") {
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * The server: REINCARN8_BASE_URL, else where a server started from this
 * repository listens: 127.0.0.1 on PORT when it is a port, else 4000. Not
 * localhost: see the SDK's options.ts.
 */
export function serverUrl(env: NodeJS.ProcessEnv): string {
  const port = env.PORT?.trim() ?? "";
  const valid = /^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) < 65536;
  const fallback = `http://127.0.0.1:${valid ? Number(port) : 4000}`;
  return (env.REINCARN8_BASE_URL?.trim() || fallback).replace(/\/+$/, "");
}
