#!/usr/bin/env node
// The packages as npm would publish them: packs @reincarn8/sdk,
// @reincarn8/cli and @reincarn8/mcp (built first: npm run build), installs
// the tarballs in an empty temp project, and checks
// - the SDK and @reincarn8/sdk/testing import from ESM and require from CJS,
//   and share one tracer (cassetteTest accepts a Reincarn8 the main entry made);
// - the types resolve under TypeScript's nodenext and bundler resolution;
// - the reincarn8 bin runs: --help, --version, inspect on a cassette and
//   pull from a stub server;
// - the reincarn8-mcp bin serves an MCP client: its tools, and a call to a
//   stub server.
//
//   node scripts/pack-test.mjs [--node <path to another node>]
//
// With --node, the packages are packed, installed and type-checked with this
// Node, and everything that runs them runs with the other one: CI uses it to
// try them on Node 20.0.0, the lowest version their engines fields declare.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WINDOWS = process.platform === "win32";
const dir = mkdtempSync(path.join(tmpdir(), "reincarn8-pack-"));
const nodeFlag = process.argv.indexOf("--node");
/** The Node that runs the installed packages. */
const NODE = nodeFlag === -1 ? process.execPath : path.resolve(process.argv[nodeFlag + 1] ?? "");

function run(command, args, cwd = dir) {
  // A shell on Windows for npm and npx only, to find npm.cmd and the .cmd
  // bin shims; node itself runs without one (its path has a space).
  const shell = WINDOWS && command !== process.execPath && command !== NODE;
  return execFileSync(command, args, { cwd, encoding: "utf8", shell, stdio: ["ignore", "pipe", "inherit"] });
}

async function step(name, fn) {
  process.stdout.write(`- ${name} ... `);
  const result = await fn();
  console.log(result ?? "ok");
}

/** Runs the installed CLI with NODE, without blocking this process (the stub server answers meanwhile). */
function cli(args) {
  const env = { ...process.env };
  for (const key of ["REINCARN8_API_KEY", "REINCARN8_BASE_URL", "PORT"]) delete env[key];
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [path.join(dir, "node_modules", "@reincarn8", "cli", "bin", "reincarn8.js"), ...args], {
      cwd: dir,
      env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout: stdout.replace(/\r\n/g, "\n"), stderr }));
  });
}

try {
  console.log(`Running the packages with Node ${run(NODE, ["--version"]).trim()}`);
  const tarballs = [];
  await step("npm pack", () => {
    for (const pkg of ["packages/sdk", "packages/cli", "packages/mcp"]) {
      const [packed] = JSON.parse(run("npm", ["pack", "--json", "--pack-destination", dir], path.join(ROOT, pkg)));
      const files = packed.files.map((file) => file.path);
      for (const required of ["LICENSE", "README.md", "package.json"]) {
        if (!files.includes(required)) throw new Error(`${packed.name}: the tarball has no ${required}`);
      }
      const strays = files.filter((file) => !/^(bin\/|dist\/|LICENSE$|README\.md$|package\.json$)/.test(file));
      if (strays.length > 0) throw new Error(`${packed.name}: unexpected files in the tarball: ${strays.join(", ")}`);
      tarballs.push(path.join(dir, packed.filename));
    }
    return tarballs.map((file) => path.basename(file)).join(", ");
  });

  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "pack-test", version: "0.0.0", private: true }));
  await step("npm install the tarballs", () => {
    run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", ...tarballs]);
  });

  const check = `
    const at = sdk.createReincarn8({ enabled: false });
    if (typeof sdk.reincarn8Middleware !== "function" || typeof sdk.wrapOpenAI !== "function") throw new Error("SDK exports missing");
    const recorded = await at.record(() => at.trace("pack", async () => 42));
    if (recorded.outcome.value !== 42 || recorded.cassette.spans.length !== 1) throw new Error("at.record");
    let error;
    try {
      await testing.cassetteTest({ reincarn8: at, cassette: "missing.cassette.json", record: "none", run: () => 1 });
    } catch (caught) { error = caught; }
    if (!(error instanceof testing.CassetteTestError)) throw new Error("cassetteTest did not throw CassetteTestError: " + error);
    console.log("SDK " + sdk.SDK_VERSION);
  `;
  await step("ESM import", () => {
    writeFileSync(path.join(dir, "esm.mjs"), `import * as sdk from "@reincarn8/sdk";\nimport * as testing from "@reincarn8/sdk/testing";\n${check}`);
    return run(NODE, ["esm.mjs"]).trim();
  });
  await step("CJS require", () => {
    writeFileSync(
      path.join(dir, "cjs.cjs"),
      `const sdk = require("@reincarn8/sdk");\nconst testing = require("@reincarn8/sdk/testing");\n(async () => {${check}})().catch((e) => { console.error(e); process.exit(1); });`,
    );
    return run(NODE, ["cjs.cjs"]).trim();
  });

  await step("every subpath of the SDK's exports, imported and required", () => {
    // Read from package.json, so a new subpath is checked without listing it here.
    const { exports } = JSON.parse(readFileSync(path.join(ROOT, "packages", "sdk", "package.json"), "utf8"));
    const subpaths = Object.keys(exports)
      .filter((key) => key !== "./package.json")
      .map((key) => `@reincarn8/sdk${key.slice(1)}`);
    const load = (specifier) => `(m) => { if (Object.keys(m).length === 0) throw new Error(${JSON.stringify(specifier)} + " has no exports"); }`;
    writeFileSync(
      path.join(dir, "subpaths.mjs"),
      subpaths.map((specifier) => `(${load(specifier)})(await import(${JSON.stringify(specifier)}));`).join("\n"),
    );
    writeFileSync(
      path.join(dir, "subpaths.cjs"),
      subpaths.map((specifier) => `(${load(specifier)})(require(${JSON.stringify(specifier)}));`).join("\n"),
    );
    run(NODE, ["subpaths.mjs"]);
    run(NODE, ["subpaths.cjs"]);
    return subpaths.join(", ");
  });

  await step("types (nodenext and bundler)", () => {
    writeFileSync(
      path.join(dir, "types.mts"),
      [
        'import { createReincarn8, reincarn8Middleware, type Cassette } from "@reincarn8/sdk";',
        'import { cassetteTest, CassetteTestError, type CassetteTestOptions } from "@reincarn8/sdk/testing";',
        "const at = createReincarn8({ enabled: false });",
        "const options: CassetteTestOptions<number> = { reincarn8: at, cassette: 'x.cassette.json', run: () => 1 };",
        "export const used: unknown[] = [reincarn8Middleware, cassetteTest, CassetteTestError, options, null as Cassette | null];",
        "",
      ].join("\n"),
    );
    const tsc = path.join(ROOT, "node_modules", "typescript", "bin", "tsc");
    const common = ["--noEmit", "--strict", "--target", "es2022", "--typeRoots", path.join(ROOT, "node_modules", "@types"), "--types", "node", "types.mts"];
    run(process.execPath, [tsc, "--module", "nodenext", "--moduleResolution", "nodenext", ...common]);
    run(process.execPath, [tsc, "--module", "esnext", "--moduleResolution", "bundler", ...common]);
  });

  await step("reincarn8 --help", () => {
    const help = run("npx", ["--no-install", "reincarn8", "--help"]);
    if (!help.includes("reincarn8 pull <traceId>")) throw new Error(`unexpected help:\n${help}`);
    return run("npx", ["--no-install", "reincarn8", "--version"]).trim();
  });
  await step("reincarn8 --version and inspect", async () => {
    const version = await cli(["--version"]);
    if (version.code !== 0) throw new Error(`--version exited ${version.code}: ${version.stderr}`);
    // The first of the cases both CLIs check (fixtures/cli-inspect-cases.json), byte for byte.
    const [first] = JSON.parse(readFileSync(path.join(ROOT, "fixtures", "cli-inspect-cases.json"), "utf8"));
    writeFileSync(path.join(dir, "inspect.cassette.json"), JSON.stringify(first.cassette));
    const inspected = await cli(["inspect", "inspect.cassette.json"]);
    if (inspected.code !== first.code || inspected.stdout !== first.stdout) {
      throw new Error(`inspect printed:\n${inspected.stdout}${inspected.stderr}\nnot:\n${first.stdout}`);
    }
    return version.stdout.trim();
  });

  await step("reincarn8 pull from a stub server, its key and server only in .env", async () => {
    const [first] = JSON.parse(readFileSync(path.join(ROOT, "fixtures", "cli-inspect-cases.json"), "utf8"));
    const traceId = first.cassette.trace.traceId;
    const server = createServer((request, response) => {
      const ok = request.headers.authorization === "Bearer at_pack" && request.url === `/v1/traces/${traceId}/cassette`;
      response.writeHead(ok ? 200 : 404, { "content-type": "application/json" });
      response.end(JSON.stringify(ok ? first.cassette : { error: { code: "not_found", message: "no" } }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      // Only in .env, so the pull proves the CLI read it.
      writeFileSync(
        path.join(dir, ".env"),
        `REINCARN8_BASE_URL=http://127.0.0.1:${server.address().port}\nREINCARN8_API_KEY=at_pack\n`,
      );
      const pulled = await cli(["pull", traceId, "-o", "pulled.cassette.json"]);
      if (pulled.stderr !== "") throw new Error(`pull wrote to stderr: ${pulled.stderr}`);
      if (pulled.code !== 0) throw new Error(`pull exited ${pulled.code}: ${pulled.stderr}`);
      const written = readFileSync(path.join(dir, "pulled.cassette.json"), "utf8");
      if (written !== `${JSON.stringify(first.cassette, null, 2)}\n`) throw new Error("pull wrote other bytes");
      return pulled.stdout.trim();
    } finally {
      server.close();
    }
  });
  await step("reincarn8-mcp --version, then an MCP client's calls over stdio", async () => {
    const { version } = JSON.parse(readFileSync(path.join(ROOT, "packages", "mcp", "package.json"), "utf8"));
    const printed = run("npx", ["--no-install", "reincarn8-mcp", "--version"]).trim();
    if (printed !== version) throw new Error(`--version printed ${printed}, not ${version}`);
    const server = createServer((request, response) => {
      const ok = request.headers.authorization === "Bearer at_pack" && request.url === "/v1/traces?limit=20";
      response.writeHead(ok ? 200 : 404, { "content-type": "application/json" });
      response.end(JSON.stringify(ok ? { traces: [], nextCursor: null } : { error: { code: "NOT_FOUND", message: "no" } }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      // The installed MCP SDK's own client, run with NODE too: it starts the server with its own Node.
      writeFileSync(
        path.join(dir, "mcp.mjs"),
        [
          'import path from "node:path";',
          'import { Client } from "@modelcontextprotocol/sdk/client/index.js";',
          'import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";',
          'const client = new Client({ name: "pack-test", version: "0.0.0" });',
          "await client.connect(new StdioClientTransport({",
          "  command: process.execPath,",
          '  args: [path.resolve("node_modules/@reincarn8/mcp/bin/reincarn8-mcp.js")],',
          "  env: { REINCARN8_API_KEY: 'at_pack', REINCARN8_BASE_URL: process.argv[2] },",
          "}));",
          "const { tools } = await client.listTools();",
          'const { content } = await client.callTool({ name: "list_traces", arguments: {} });',
          'console.log(tools.map((tool) => tool.name).join(", ") + "; " + content[0].text);',
          "await client.close();",
          "",
        ].join("\n"),
      );
      const said = await new Promise((resolve, reject) => {
        const child = spawn(NODE, ["mcp.mjs", `http://127.0.0.1:${server.address().port}`], { cwd: dir, stdio: ["ignore", "pipe", "inherit"] });
        let stdout = "";
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve(stdout.trim()) : reject(new Error(`the MCP client exited ${code}`))));
      });
      const expected = "list_traces, get_trace, get_span, find_failure, replay_snippet, compare_traces, test_snippet; No runs are recorded in this project.";
      if (said !== expected) throw new Error(`the MCP server answered: ${said}`);
      return `${printed}: ${said}`;
    } finally {
      server.close();
    }
  });
  console.log("pack test OK");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
