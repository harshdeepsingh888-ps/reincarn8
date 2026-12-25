import { readFileSync } from "node:fs";

import { defineConfig } from "tsup";

const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };

// One CommonJS file, as the CLI's. The code it shares with the CLI and the
// web viewer is imported from their sources and ends up in this file; the
// two dependencies stay outside it, for npm to install.
export default defineConfig({
  entry: ["src/main.ts"],
  format: ["cjs"],
  clean: true,
  target: "node20",
  platform: "node",
  banner: { js: "#!/usr/bin/env node" },
  define: { MCP_VERSION: JSON.stringify(version) },
});
