import type { JsonValue, SpanOutlineNode, TraceOutline } from "../api/types";
import { SERVED_KINDS } from "./replay";
import { compareSpans } from "./tree";

/**
 * "Make this a test": the command that pulls a trace as a cassette into the
 * repository, and a test file that replays it offline and checks the
 * outcome, for TypeScript (@reincarn8/sdk/testing) and Python (the pytest
 * plugin). Pure functions; the panel only shows what they return.
 */

/** The server the CLI reads when REINCARN8_BASE_URL is not set. */
export const CLI_DEFAULT_BASE_URL = "http://127.0.0.1:4000";

/**
 * The REINCARN8_BASE_URL the CLI needs to reach the viewer's server, or
 * null when its default already does. The CLI avoids localhost (it can
 * resolve to ::1 first, and the server listens on IPv4 only by default),
 * so a localhost URL is given as 127.0.0.1.
 */
export function cliBaseUrl(viewerBaseUrl: string | undefined): string | null {
  if (viewerBaseUrl === undefined) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(viewerBaseUrl);
  } catch {
    return viewerBaseUrl;
  }
  if (url.hostname === "localhost") {
    url.hostname = "127.0.0.1";
  }
  const text = url.toString().replace(/\/+$/, "");
  return text === CLI_DEFAULT_BASE_URL ? null : text;
}

/**
 * The REINCARN8_BASE_URL to show for an SDK (TypeScript or Python) talking
 * to the viewer's server: always a URL, with localhost given as 127.0.0.1
 * for the same reason as cliBaseUrl (Python on Windows tries ::1 first).
 */
export function sdkBaseUrl(viewerBaseUrl: string): string {
  return cliBaseUrl(viewerBaseUrl) ?? CLI_DEFAULT_BASE_URL;
}

export type TestAvailability = { available: true } | { available: false; reason: string };

/**
 * Whether GET /v1/traces/:id/cassette can give this trace, by the server's
 * own rules (buildCassette): 409 trace_incomplete without a root span, 409
 * not_replayable when any span, an orphan too, has no sequence number.
 */
export function testAvailability(outline: TraceOutline): TestAvailability {
  const { trace, spans, orphans } = outline;
  if (trace.rootSpanId === null || trace.name === null) {
    return {
      available: false,
      reason: "This trace has no root span yet, so it cannot be pulled as a cassette. Refresh once it arrives.",
    };
  }
  let unsequenced = 0;
  const stack = [...spans, ...orphans];
  for (let span = stack.pop(); span !== undefined; span = stack.pop()) {
    if (span.sequence === null) {
      unsequenced += 1;
    }
    stack.push(...span.children);
  }
  if (unsequenced > 0) {
    return {
      available: false,
      reason:
        `${unsequenced} of this trace's spans have no sequence number: they came over OTLP or from another ` +
        "client, so a replay cannot follow them. Record the agent with the Reincarn8 SDK (TypeScript or Python) " +
        "to make tests from its runs. See docs/TESTING.md.",
    };
  }
  return { available: true };
}

/**
 * Where a failed run went wrong: the earliest failed span none of whose
 * children failed. A failed parent usually only passes its child's error
 * on, and replaying from the root would run everything live.
 */
export function failedStep(outline: TraceOutline): SpanOutlineNode | null {
  let first: SpanOutlineNode | null = null;
  const stack = [...outline.spans];
  for (let span = stack.pop(); span !== undefined; span = stack.pop()) {
    stack.push(...span.children);
    if (span.status !== "error" || span.children.some((child) => child.status === "error")) {
      continue;
    }
    if (first === null || compareSpans(span, first) < 0) {
      first = span;
    }
  }
  return first;
}

/**
 * The tool span names of the run, each once, in the order they first ran.
 * A tool inside another tool, LLM or retrieval call is left out: a replay
 * serves that call whole, so the test's toolCalled would never see it.
 */
export function toolNames(outline: TraceOutline): string[] {
  const tools: SpanOutlineNode[] = [];
  const stack = [...outline.spans];
  for (let span = stack.pop(); span !== undefined; span = stack.pop()) {
    if (span.kind === "tool") {
      tools.push(span);
    }
    if (!SERVED_KINDS.has(span.kind)) {
      stack.push(...span.children);
    }
  }
  return [...new Set(tools.sort(compareSpans).map((span) => span.name))];
}

/** The CLI's file-name slug (packages/cli/src/cassette.ts). */
export function slug(text: string | null): string {
  const result = (text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return result === "" ? "trace" : result;
}

/**
 * A string literal both TypeScript and Python read as `text`: JSON's
 * escapes, plus the line and paragraph separators, which JSON leaves raw
 * and an editor would show as a line break.
 */
export function quote(text: string): string {
  return JSON.stringify(text).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/** A TypeScript literal for a JSON value. */
export function typescriptLiteral(value: JsonValue): string {
  return JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/** A Python literal for a JSON value: strings as JSON escapes them, which Python reads the same. */
export function pythonLiteral(value: JsonValue): string {
  if (value === null) {
    return "None";
  }
  if (value === true) {
    return "True";
  }
  if (value === false) {
    return "False";
  }
  if (typeof value === "number") {
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    return quote(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(pythonLiteral).join(", ")}]`;
  }
  return `{${Object.entries(value)
    .map(([key, item]) => `${quote(key)}: ${pythonLiteral(item)}`)
    .join(", ")}}`;
}

/** The longest output shown whole in an outputEquals check; larger ones get no output check. */
const MAX_EQUALS_JSON = 400;
/** The excerpt of a text output that the test looks for. */
const EXCERPT_LENGTH = 60;

/**
 * The output check for the generated test, from the root span's recorded
 * output: a text output's first line (up to EXCERPT_LENGTH characters) as
 * a contains check, a small JSON output as an equals check, nothing else.
 * Offline, the model's answers are served, so the output only changes
 * when the agent's own code does.
 */
export type OutputCheck = { kind: "contains"; text: string } | { kind: "equals"; value: JsonValue } | null;

export function outputCheck(output: JsonValue | undefined): OutputCheck {
  if (output === undefined || output === null) {
    return null;
  }
  if (typeof output === "string") {
    const text = (output.split(/\r?\n/).find((line) => line.trim() !== "") ?? "").trim().slice(0, EXCERPT_LENGTH);
    return text === "" ? null : { kind: "contains", text };
  }
  return JSON.stringify(output).length <= MAX_EQUALS_JSON ? { kind: "equals", value: output } : null;
}

export interface TestFile {
  /** The command that writes the cassette where the test reads it. */
  command: string;
  /** Where the cassette goes, relative to the project (TypeScript) or the tests folder's parent (Python). */
  cassettePath: string;
  /** Suggested name of the test file. */
  fileName: string;
  /** The test file. */
  code: string;
}

export interface MadeTest {
  typescript: TestFile;
  python: TestFile;
}

export interface MakeTestInput {
  traceId: string;
  name: string;
  tools: readonly string[];
  output: OutputCheck;
}

/**
 * The command and test file for each language. The cassette path in the
 * command is the one the test reads: for Python, the reincarn8_cassette
 * fixture's tests/cassettes/<test name>.json.
 */
export function makeTest({ traceId, name, tools, output }: MakeTestInput): MadeTest {
  const base = slug(name);
  const short = traceId.slice(0, 8);
  // The trace id in every name, so a second test from the same agent does
  // not overwrite the first one's cassette.
  const tsCassette = `test/cassettes/${base}-${short}.cassette.json`;
  const pyTest = `test_${base.replace(/-/g, "_")}_${short}`;
  const pyCassette = `tests/cassettes/${pyTest}.json`;
  const title = `${name} (trace ${short})`;

  const tsChecks = [
    ...(output === null
      ? []
      : [output.kind === "contains" ? `outputMatches(${quote(output.text)})` : `outputEquals(${typescriptLiteral(output.value)})`]),
    ...tools.map((tool) => `toolCalled(${quote(tool)})`),
  ];
  const tsImports = ["cassetteTest", ...(output === null ? [] : [output.kind === "contains" ? "outputMatches" : "outputEquals"]), ...(tools.length > 0 ? ["toolCalled"] : [])];
  const typescript: TestFile = {
    command: `npx reincarn8 pull ${traceId} -o ${tsCassette}`,
    cassettePath: tsCassette,
    fileName: `test/${base}-${short}.cassette.test.ts`,
    code: [
      'import test from "node:test";',
      "",
      'import { createReincarn8 } from "@reincarn8/sdk";',
      `import { ${tsImports.join(", ")} } from "@reincarn8/sdk/testing";`,
      "",
      "// TODO: import your agent's entry point.",
      'import { runAgent } from "../src/agent";',
      "",
      `test(${quote(title)}, async () => {`,
      "  const r8 = createReincarn8({ enabled: false }); // no key, nothing sent",
      "  await cassetteTest({",
      "    reincarn8: r8,",
      `    cassette: ${quote(tsCassette)},`,
      "    // TODO: call it as the recorded run did, with the same input.",
      "    run: () => runAgent(r8),",
      "    expect: [",
      ...tsChecks.map((check) => `      ${check},`),
      "      // Add your own: satisfies(\"the answer is right\", ({ value }) => /* your check */ true),",
      "    ],",
      "  });",
      "});",
      "",
    ].join("\n"),
  };

  const pyChecks = [
    ...(output === null
      ? []
      : [output.kind === "contains" ? `output_matches(${quote(output.text)})` : `output_equals(${pythonLiteral(output.value)})`]),
    ...tools.map((tool) => `tool_called(${quote(tool)})`),
  ];
  const pyImports = [...(output === null ? [] : [output.kind === "contains" ? "output_matches" : "output_equals"]), ...(tools.length > 0 ? ["tool_called"] : [])];
  const python: TestFile = {
    command: `python -m reincarn8 pull ${traceId} -o ${pyCassette}`,
    cassettePath: pyCassette,
    fileName: `tests/${pyTest}.py`,
    code: [
      ...(pyImports.length > 0 ? [`from reincarn8.testing import ${pyImports.join(", ")}`, ""] : []),
      "# TODO: import your agent's entry point.",
      "from agent import run_agent",
      "",
      "",
      `def ${pyTest}(reincarn8_cassette):`,
      `    """Replays trace ${traceId} offline."""`,
      "    reincarn8_cassette(",
      "        # TODO: call it as the recorded run did, with the same input.",
      "        lambda: run_agent(),",
      "        expect=[",
      ...pyChecks.map((check) => `            ${check},`),
      '            # Add your own: satisfies("the answer is right", lambda run: True),',
      "        ],",
      "    )",
      "",
    ].join("\n"),
  };
  return { typescript, python };
}
