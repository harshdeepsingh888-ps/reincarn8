import { readFileSync } from "node:fs";
import path from "node:path";

/*
 * Whether ./.env holds a REINCARN8_API_KEY, so the "disabled: no API key"
 * message can say why: the CLI reads that file, the SDK only the environment.
 * The SDK never loads the file.
 *
 * The CLI's parseDotEnv (packages/cli/src/env.ts) reads the file, and the CLI
 * does not depend on this package, so it can't be imported from here without
 * a new dependency. This reader follows the same rules for the one key, and
 * test/dotenv.test.ts runs it on the CLI's cases (fixtures/cli-dotenv-cases.json).
 */

/** The characters Python's str.strip() removes, as the CLIs' parsers use them. */
const SPACE = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const LEADING = new RegExp(`^[${SPACE}]+`);
const TRAILING = new RegExp(`[${SPACE}]+$`);
const EXPORT = new RegExp(`^export[${SPACE}]+`);
const QUOTES = new Set(["'", '"', "`"]);

function strip(text: string): string {
  return text.replace(LEADING, "").replace(TRAILING, "");
}

/**
 * Whether a .env file's text gives REINCARN8_API_KEY a non-empty value, read
 * as the CLIs read it: comments and lines without = skipped, `export `
 * dropped, spaces trimmed, a quoted value taken as is, an unquoted one ending
 * at a #, a later line winning.
 */
export function dotEnvTextHasApiKey(text: string): boolean {
  let found = false;
  for (const raw of text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")) {
    const line = strip(raw).replace(EXPORT, "");
    const equals = line.indexOf("=");
    if (equals === -1 || strip(line.slice(0, equals)) !== "REINCARN8_API_KEY") {
      continue;
    }
    const value = strip(line.slice(equals + 1));
    const quote = value.slice(0, 1);
    const end = QUOTES.has(quote) ? value.indexOf(quote, 1) : -1;
    found = end > 0 ? end > 1 : strip(value.split("#")[0] ?? "") !== "";
  }
  return found;
}

/**
 * Whether the .env in cwd (default: the current folder) gives
 * REINCARN8_API_KEY a value. Only that answer leaves this function: the value
 * is not returned, logged or kept. A missing, unreadable or odd file is false,
 * and nothing is thrown.
 */
export function dotEnvHasApiKey(cwd?: string): boolean {
  try {
    return dotEnvTextHasApiKey(readFileSync(path.join(cwd ?? process.cwd(), ".env"), "utf8"));
  } catch {
    return false;
  }
}
