import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as util from "node:util";

/** util.parseEnv: Node 20.12 and later (@reincarn8/cli's engines). */
export type ParseEnv = (text: string) => Record<string, string | undefined>;

/** The keys the CLI takes from a .env file; the rest is the server's. */
const KEYS = ["REINCARN8_API_KEY", "REINCARN8_BASE_URL", "PORT"] as const;

/**
 * The environment the CLI works with: the shell's, plus REINCARN8_API_KEY,
 * REINCARN8_BASE_URL and PORT from the .env in the current folder (the
 * clone's root, or your own project), where the shell does not set them.
 * A missing, unreadable or malformed file adds nothing.
 */
export function withDotEnv(env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  // Missing before Node 20.12: engines only warns at install, so a user can still run on an older Node.
  const parseEnv = (util as { parseEnv?: ParseEnv }).parseEnv;
  return readDotEnv(env, cwd, parseEnv, (line) => process.stderr.write(line));
}

/**
 * withDotEnv, with the parser and the warning's output passed in, for its
 * tests. Without a parser (Node before 20.12), a .env that is there is not
 * read, and it says so once: never a silently ignored file. A missing,
 * unreadable or malformed file adds nothing, as before.
 */
export function readDotEnv(
  env: NodeJS.ProcessEnv,
  cwd: string,
  parseEnv: ParseEnv | undefined,
  warn: (line: string) => void,
): NodeJS.ProcessEnv {
  const file = path.join(cwd, ".env");
  if (parseEnv === undefined) {
    if (existsSync(file)) {
      warn(
        `reincarn8: .env was not read: reading it needs Node 20.12 or later (this is Node ${process.version}); set the variables in the shell instead\n`,
      );
    }
    return env;
  }
  let parsed: Record<string, string | undefined>;
  try {
    parsed = parseEnv(readFileSync(file, "utf8"));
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
