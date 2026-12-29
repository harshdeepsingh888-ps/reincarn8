#!/usr/bin/env node
// The `reincarn8-mcp` command. It only loads the built server, dist/main.js.
//
// npm links a package's command at install time and silently skips it when
// its file is missing. dist/ is not in a fresh clone, so the command points
// at this committed file instead, as the CLI's does.
const { existsSync } = require("node:fs");
const path = require("node:path");

const main = path.join(__dirname, "..", "dist", "main.js");
if (existsSync(main)) {
  require(main);
} else {
  console.error("reincarn8-mcp: the MCP server is not built. Run `npm run build` in the repository first.");
  process.exitCode = 1;
}
