import { readFileSync } from "node:fs";
import path from "node:path";

/** The keys the CLI takes from a .env file; the rest is the server's. */
const KEYS = ["REINCARN8_API_KEY", "REINCARN8_BASE_URL", "PORT"] as const;

/**
 * The characters Python's str.strip() and re's \s remove. The Python CLI's
 * parse_dotenv uses them, and this parser reads every file as it does.
 * (JavaScript's trim() differs: it strips U+FEFF, but not U+001C-U+001F or
 * U+0085.)
 */
const SPACE = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const LEADING = new RegExp(`^[${SPACE}]+`);
const TRAILING = new RegExp(`[${SPACE}]+$`);
const EXPORT = new RegExp(`^export[${SPACE}]+`);

export function strip(text: string): string {
  return text.replace(LEADING, "").replace(TRAILING, "");
}

const QUOTES = new Set(["'", '"', "`"]);

/**
 * A .env file's KEY=value lines, read exactly as the Python CLI's
 * parse_dotenv reads them (both run the cases in
 * fixtures/cli-dotenv-cases.json):
 * - blank lines and # comments are skipped, and so is a line without =;
 * - an `export ` prefix is dropped, and spaces around the key and the value
 *   are trimmed;
 * - a value in matching single, double or backtick quotes is taken as is
 *   (\n in double quotes is a newline), and an unquoted value ends at a #;
 * - a later line wins.
 * A quoted value is read on its own line only: one that spans lines keeps its
 * opening quote, and its other lines are skipped.
 *
 * Not Node's util.parseEnv: it is missing before Node 20.12, and it reads
 * some lines differently from one Node 20 release to another.
 */
export function parseDotEnv(text: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const raw of text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")) {
    const line = strip(raw).replace(EXPORT, "");
    const equals = line.indexOf("=");
    if (equals === -1) {
      continue;
    }
    const key = strip(line.slice(0, equals));
    if (key === "" || key.startsWith("#")) {
      continue;
    }
    let value = strip(line.slice(equals + 1));
    const quote = value.slice(0, 1);
    const end = QUOTES.has(quote) ? value.indexOf(quote, 1) : -1;
    if (end > 0) {
      value = value.slice(1, end);
      if (quote === '"') {
        value = value.replaceAll("\\n", "\n");
      }
    } else {
      value = strip(value.split("#")[0] ?? "");
    }
    found[key] = value;
  }
  return found;
}

/**
 * The environment the CLI works with: the shell's, plus REINCARN8_API_KEY,
 * REINCARN8_BASE_URL and PORT from the .env in the current folder (the
 * clone's root, or your own project), where the shell does not set them.
 * A missing or unreadable file adds nothing.
 */
export function withDotEnv(env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  let parsed: Record<string, string>;
  try {
    parsed = parseDotEnv(readFileSync(path.join(cwd, ".env"), "utf8"));
  } catch {
    return env;
  }
  const merged: NodeJS.ProcessEnv = { ...env };
  for (const key of KEYS) {
    const value = parsed[key];
    if (merged[key] === undefined && value !== undefined) {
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
