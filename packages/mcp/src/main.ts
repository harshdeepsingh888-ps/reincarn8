import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { serverUrl } from "../../cli/src/env";
import { type ApiClient, createApiClient, normalizeBaseUrl } from "../../web/src/api/client";
import { createMcpServer } from "./server";

declare const MCP_VERSION: string | undefined;
const VERSION = typeof MCP_VERSION === "string" ? MCP_VERSION : "0.0.0";

const HELP = `reincarn8-mcp: an MCP server that lets a coding agent read Reincarn8 traces

An MCP client starts it and talks to it over stdin and stdout; there is
nothing to type. It only reads: list_traces, get_trace, get_span,
find_failure, replay_snippet, compare_traces and test_snippet.

Usage:
  reincarn8-mcp                        Serve, over stdin and stdout
  reincarn8-mcp --help | --version

It reads its settings from the environment the client gives it:
  REINCARN8_API_KEY    an API key of the traces' project (required)
  REINCARN8_BASE_URL   the server (default http://127.0.0.1:4000, or the
                       port PORT names)
`;

/** The API client these settings name, or a sentence saying which is missing or wrong. Never the key's value. */
function apiFrom(env: NodeJS.ProcessEnv): ApiClient | string {
  const apiKey = env.REINCARN8_API_KEY?.trim() ?? "";
  if (apiKey === "") {
    return "REINCARN8_API_KEY is not set in this MCP server's environment. Create a key on the Reincarn8 server with npm run keys:create, and set it where the MCP client configures this server.";
  }
  const baseUrl = normalizeBaseUrl(serverUrl(env));
  if (baseUrl === null) {
    return "REINCARN8_BASE_URL in this MCP server's environment is not an http(s) URL. It has to be one like http://127.0.0.1:4000, with no user name, password, query or fragment.";
  }
  return createApiClient({ baseUrl, apiKey });
}

async function main(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const [option] = argv;
  if (option === "--help" || option === "-h") {
    process.stdout.write(HELP);
    return 0;
  }
  if (option === "--version" || option === "-v") {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (option !== undefined) {
    console.error(`reincarn8-mcp: unknown argument ${JSON.stringify(option)}. Run reincarn8-mcp --help.`);
    return 2;
  }
  const api = apiFrom(env);
  // From here on stdout is the protocol's: everything else goes to stderr.
  console.error(`reincarn8-mcp ${VERSION}: ${typeof api === "string" ? api : `reading traces from ${api.baseUrl}`}`);
  await createMcpServer({ api, version: VERSION }).connect(new StdioServerTransport());
  return 0;
}

main(process.argv.slice(2), process.env).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`reincarn8-mcp: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);
