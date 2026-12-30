import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { afterStatus, CliError, FAILED, OK, serverCode, serverMessage, unreachable, USAGE, wrongKey } from "./cli-error";
import { readCassette, renderTree, slug } from "./cassette";
import { doctor, DoctorUsageError, nodeFetch, readDotEnv } from "./doctor";
import { WriteInterrupted, writeFileAtomic } from "./atomic-write";
import { serverUrl, withDotEnv } from "./env";
import { importRuns } from "./import-runs";
import { jsonPieces } from "./json-writer";

declare const CLI_VERSION: string | undefined;
const VERSION = typeof CLI_VERSION === "string" ? CLI_VERSION : "0.0.0";

const TRACE_ID = /^[0-9a-f]{32}$/;

const HELP = `reincarn8: work with Reincarn8 traces from the command line

Usage:
  reincarn8 pull <traceId> [-o <file>]   Download a trace as a cassette file
  reincarn8 inspect <file>               Print a cassette as a tree of spans
  reincarn8 import <file> [--project <name>]
                                         Record the runs of a downloaded file
  reincarn8 --help | --version

pull writes .reincarn8/cassettes/<name>-<first 8 of the trace id>.cassette.json
unless -o names another file. pull and import read, from the shell or else
from the .env in the current folder:
  REINCARN8_BASE_URL   the server (default http://127.0.0.1:4000, or the
                       port PORT names)
  REINCARN8_API_KEY    an API key of the trace's project (required)

import takes a file from the viewer (Usage, "Download the runs"),
and records its runs in the key's project; --project takes one of the
file's projects only. What the project has already is not recorded twice.

doctor checks this setup, one line per check: the server URL and where it
came from, whether the server answers, the API key (never printed) and
whether the server accepts it, the transport, REINCARN8_RECORD and the
versions. It exits 1 if a check fails. It sends the key over plain http
only to this machine, unless given --allow-insecure.
  reincarn8 doctor [--allow-insecure]

Exit codes: 0 done, 1 the command failed, 2 wrong arguments or setup.
`;

/** REINCARN8_API_KEY, which pull and import can't do without. */
function requireKey(env: NodeJS.ProcessEnv): string {
  const apiKey = env.REINCARN8_API_KEY?.trim();
  if (apiKey === undefined || apiKey === "") {
    throw new CliError(
      "REINCARN8_API_KEY is not set. Create a key with npm run keys:create and set it in the shell or in .env here.",
      USAGE,
    );
  }
  return apiKey;
}

async function pull(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { values, positionals } = parseArgs({
    args,
    options: { output: { type: "string", short: "o" } },
    allowPositionals: true,
  });
  if (positionals.length !== 1) {
    throw new CliError("pull takes one trace id: reincarn8 pull <traceId> [-o <file>]", USAGE);
  }
  const traceId = (positionals[0] ?? "").toLowerCase();
  if (!TRACE_ID.test(traceId)) {
    throw new CliError(`${JSON.stringify(positionals[0])} is not a trace id (32 hex characters)`, USAGE);
  }
  const apiKey = requireKey(env);
  const baseUrl = serverUrl(env);

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/v1/traces/${traceId}/cassette`, {
      headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
    });
  } catch (error) {
    throw unreachable(baseUrl, error);
  }
  // Parsed straight from the response, so its text is not kept beside the value.
  let body: unknown;
  try {
    body = JSON.parse(await response.text());
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const message = serverMessage(body);
    switch (response.status) {
      case 401:
        throw wrongKey(message);
      case 404:
        throw new CliError(`Trace ${traceId} was not found (404) in this key's project.`, FAILED);
      case 409:
        throw new CliError(
          `Trace ${traceId} cannot be downloaded as a cassette (409${serverCode(body) ? ` ${serverCode(body)}` : ""}): ${message ?? "the server gave no reason"}`,
          FAILED,
        );
      default:
        throw new CliError(`The server at ${baseUrl} answered ${response.status}${afterStatus(response.status, message)}`, FAILED);
    }
  }
  const cassette = readCassette(body);
  if (typeof cassette === "string") {
    throw new CliError(`The server's answer is not a cassette: ${cassette}`, FAILED);
  }

  const file = values.output ?? path.join(".reincarn8", "cassettes", `${slug(cassette.trace.name)}-${traceId.slice(0, 8)}.cassette.json`);
  try {
    await mkdir(path.dirname(path.resolve(file)), { recursive: true });
    // JSON.stringify(body, null, 2) and a newline, written about 1 MB at a
    // time: a large cassette's text is never held whole. Written beside the
    // file and renamed over it, so a failed write leaves the old one whole.
    await writeFileAtomic(file, (function* () {
      yield* jsonPieces(body);
      yield "\n";
    })());
  } catch (error) {
    if (error instanceof WriteInterrupted) {
      // 128 + the signal's number, as a shell reports a process it stopped.
      throw new CliError(`Stopped by ${error.signal}: ${file} was not changed`, error.signal === "SIGINT" ? 130 : 143);
    }
    throw new CliError(`Could not write ${file}: ${error instanceof Error ? error.message : String(error)}`, FAILED);
  }
  return `Saved trace ${traceId} (${cassette.spans.length} span${cassette.spans.length === 1 ? "" : "s"}) to ${file}`;
}

async function importFile(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { values, positionals } = parseArgs({ args, options: { project: { type: "string" } }, allowPositionals: true });
  if (positionals.length !== 1) {
    throw new CliError("import takes one file: reincarn8 import <file> [--project <name>]", USAGE);
  }
  return importRuns({ file: positionals[0] ?? "", project: values.project, baseUrl: serverUrl(env), apiKey: requireKey(env) });
}

async function inspect(args: string[]): Promise<string> {
  const { positionals } = parseArgs({ args, options: {}, allowPositionals: true });
  if (positionals.length !== 1) {
    throw new CliError("inspect takes one file: reincarn8 inspect <file>", USAGE);
  }
  const file = positionals[0] ?? "";
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    throw new CliError(`Could not read ${file}: ${error instanceof Error ? error.message : String(error)}`, FAILED);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new CliError(`${file} is not JSON: ${error instanceof Error ? error.message : String(error)}`, FAILED);
  }
  const cassette = readCassette(value);
  if (typeof cassette === "string") {
    throw new CliError(`${file}: ${cassette}`, FAILED);
  }
  return renderTree(cassette).join("\n");
}

/**
 * Whether a command's arguments ask for the help: --help or -h before any
 * `--` (after it, they are positional arguments, such as a file name).
 */
function asksForHelp(args: string[]): boolean {
  for (const arg of args) {
    if (arg === "--") {
      return false;
    }
    if (arg === "--help" || arg === "-h") {
      return true;
    }
  }
  return false;
}

/**
 * Runs the CLI. `env` is the shell's environment: pull and import add REINCARN8_BASE_URL,
 * PORT and REINCARN8_API_KEY from `cwd`'s .env where the shell does not set
 * them, and doctor reads the two apart, to say where each setting came from.
 */
export async function main(argv: string[], env: NodeJS.ProcessEnv, cwd: string = process.cwd()): Promise<number> {
  const [command, ...rest] = argv;
  try {
    const commandHelp = ["pull", "import", "inspect", "doctor"].includes(command ?? "") && asksForHelp(rest);
    if (command === undefined || command === "--help" || command === "-h" || command === "help" || commandHelp) {
      process.stdout.write(HELP);
      return command === undefined ? USAGE : OK;
    }
    if (command === "--version" || command === "-v") {
      process.stdout.write(`${VERSION}\n`);
      return OK;
    }
    if (command === "pull") {
      console.log(await pull(rest, withDotEnv(env, cwd)));
      return OK;
    }
    if (command === "import") {
      console.log(await importFile(rest, withDotEnv(env, cwd)));
      return OK;
    }
    if (command === "inspect") {
      console.log(await inspect(rest));
      return OK;
    }
    if (command === "doctor") {
      let result;
      try {
        result = await doctor(rest, { env, dotenv: readDotEnv(cwd), fetch: nodeFetch(), version: VERSION });
      } catch (error) {
        if (error instanceof DoctorUsageError) {
          throw new CliError(error.message, USAGE);
        }
        throw error;
      }
      console.log(result.lines.join("\n"));
      return result.exitCode;
    }
    throw new CliError(`Unknown command ${JSON.stringify(command)}. Run reincarn8 --help.`, USAGE);
  } catch (error) {
    if (error instanceof CliError) {
      console.error(`reincarn8: ${error.message}`);
      return error.exitCode;
    }
    // parseArgs: an unknown option or a missing value.
    if (error instanceof TypeError && "code" in error && typeof error.code === "string" && error.code.startsWith("ERR_PARSE_ARGS")) {
      console.error(`reincarn8: ${error.message}`);
      return USAGE;
    }
    console.error(`reincarn8: ${error instanceof Error ? error.message : String(error)}`);
    return FAILED;
  }
}

void main(process.argv.slice(2), process.env, process.cwd()).then((code) => {
  process.exitCode = code;
});
