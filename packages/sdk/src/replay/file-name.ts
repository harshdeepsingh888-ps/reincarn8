import { createHash } from "node:crypto";

/** Characters a cassette's file name keeps as they are; any other run of characters becomes one "_". */
const REPLACED = /[^A-Za-z0-9_.\-[\]=]+/g;

/** The longest a cassette's file name gets before its hash, for Windows' 260-character paths. */
export const MAX_CASSETTE_NAME = 100;

/**
 * A test's name as a file name (without ".json"), as the Python SDK's
 * cassette_file_name writes it: letters, digits, "_", ".", "-", "[", "]" and
 * "=" kept; any other run of characters replaced by "_"; cut to
 * MAX_CASSETTE_NAME characters. When either changed it, or its `[params]`
 * part holds a capital letter, "-" and the first 8 hex digits of the SHA-256
 * of the whole name follow, so names that differ only in replaced or cut
 * characters, or in case (which Windows and macOS file names ignore), get
 * different files. A lone surrogate is hashed as U+FFFD, as Node's
 * hash.update(string) writes it.
 */
export function cassetteFileName(name: string): string {
  // Only ASCII is kept, so code units and code points agree once replaced.
  let safe = name.replace(REPLACED, "_").slice(0, MAX_CASSETTE_NAME);
  const bracket = name.indexOf("[");
  if (safe !== name || (bracket >= 0 && /[A-Z]/.test(name.slice(bracket)))) {
    const digest = createHash("sha256").update(name, "utf8").digest("hex").slice(0, 8);
    safe = `${safe === "" ? "cassette" : safe}-${digest}`;
  }
  return safe === "" ? "cassette" : safe;
}
