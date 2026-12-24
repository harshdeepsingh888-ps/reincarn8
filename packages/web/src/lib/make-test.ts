import type { JsonObject, JsonValue, SpanOutlineNode, TraceOutline } from "../api/types";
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

/** The excerpt of a text output that the test looks for. */
const EXCERPT_LENGTH = 60;
/** Set by the SDKs when the root span's output came from setOutput / set_output, not the return value. */
const OUTPUT_SOURCE_ATTRIBUTE = "reincarn8.output.source";

/**
 * The output check for the generated test, from the root span's recorded
 * output. The test's checks see what `run` returns, so there is one only
 * when the recorded output is that value: a text the function returned
 * (not one set with setOutput), its first line (up to EXCERPT_LENGTH
 * characters) as a contains check. Never an equals check of a whole value:
 * a returned object can hold what changes every run (a trace id, a time),
 * and both tests compare the root span's recorded output instead
 * (compareOutput, compare_output). Offline, the model's answers are served, so the output
 * only changes when the agent's own code does.
 */
export type OutputCheck = { kind: "contains"; text: string } | null;

export function outputCheck(output: JsonValue | undefined, attributes?: JsonObject): OutputCheck {
  if (typeof output !== "string" || attributes?.[OUTPUT_SOURCE_ATTRIBUTE] === "set_output") {
    return null;
  }
  const text = (output.split(/\r?\n/).find((line) => line.trim() !== "") ?? "").trim().slice(0, EXCERPT_LENGTH);
  return text === "" ? null : { kind: "contains", text };
}

/**
 * What the pull command and the test need installed. In TypeScript, the
 * command is `npx reincarn8` from @reincarn8/cli: in a folder without it,
 * npx would fetch the unrelated placeholder package `reincarn8`, so the
 * dialog always shows this line beside it.
 */
export const TYPESCRIPT_INSTALL = "npm install --save-dev @reincarn8/sdk @reincarn8/cli";
export const PYTHON_INSTALL = "pip install reincarn8";

export interface TestFile {
  /** The command that installs the packages the pull command and the test use. */
  install: string;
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
 * fixture's tests/cassettes/<test file stem>/<test name>.json
 * (reincarn8.testing.cassette_path_for). The fixture hashes a name with
 * characters outside [A-Za-z0-9_.\-[\]=] or longer than 100 characters
 * (cassette_file_name); pyTest is neither: slug() gives at most 60 of
 * [a-z0-9-], so pyTest is at most 74 of [a-z0-9_].
 */
export function makeTest({ traceId, name, tools, output }: MakeTestInput): MadeTest {
  const base = slug(name);
  const short = traceId.slice(0, 8);
  // The trace id in every name, so a second test from the same agent does
  // not overwrite the first one's cassette.
  const tsCassette = `test/cassettes/${base}-${short}.cassette.json`;
  const pyTest = `test_${base.replace(/-/g, "_")}_${short}`;
  const pyCassette = `tests/cassettes/${pyTest}/${pyTest}.json`;
  const title = `${name} (trace ${short})`;

  const tsChecks = [
    ...(output === null ? [] : [`outputMatches(${quote(output.text)})`]),
    ...tools.map((tool) => `toolCalled(${quote(tool)})`),
  ];
  const tsImports = ["cassetteTest", ...(output === null ? [] : ["outputMatches"]), ...(tools.length > 0 ? ["toolCalled"] : [])];
  const typescript: TestFile = {
    install: TYPESCRIPT_INSTALL,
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
      ...(output === null
        ? [
            "    // What the run recorded as its output (its return value, or what it set with",
            "    // setOutput) must come out the same in the replay.",
            "    compareOutput: true,",
          ]
        : []),
      "    expect: [",
      ...tsChecks.map((check) => `      ${check},`),
      output === null
        ? "      // Add a check of what it returns: satisfies(\"the answer is right\", ({ value }) => /* your check */ true),"
        : "      // Add your own: satisfies(\"the answer is right\", ({ value }) => /* your check */ true),",
      "    ],",
      "  });",
      "});",
      "",
    ].join("\n"),
  };

  const pyChecks = [
    ...(output === null ? [] : [`output_matches(${quote(output.text)})`]),
    ...tools.map((tool) => `tool_called(${quote(tool)})`),
  ];
  const pyImports = [...(output === null ? [] : ["output_matches"]), ...(tools.length > 0 ? ["tool_called"] : [])];
  const python: TestFile = {
    install: PYTHON_INSTALL,
    command: `python -m reincarn8 pull ${traceId} -o ${pyCassette}`,
    cassettePath: pyCassette,
    fileName: `tests/${pyTest}.py`,
    code: [
      "from reincarn8 import Reincarn8",
      ...(pyImports.length > 0 ? [`from reincarn8.testing import ${pyImports.join(", ")}`] : []),
      "",
      "# TODO: import your agent's entry point.",
      "from agent import run_agent",
      "",
      "",
      `def ${pyTest}(reincarn8_cassette):`,
      `    """Replays trace ${traceId} offline."""`,
      "    r8 = Reincarn8(enabled=False)  # no key, nothing sent",
      "    reincarn8_cassette(",
      "        # TODO: call it as the recorded run did, with the same input, and pass r8 to your agent.",
      "        lambda: run_agent(r8),",
      "        reincarn8=r8,",
      ...(output === null
        ? [
            "        # What the run recorded as its output (its return value, or what it set with",
            "        # set_output) must come out the same in the replay.",
            "        compare_output=True,",
          ]
        : []),
      "        expect=[",
      ...pyChecks.map((check) => `            ${check},`),
      output === null
        ? '            # Add a check of what it returns: satisfies("the answer is right", lambda run: True),'
        : '            # Add your own: satisfies("the answer is right", lambda run: True),',
      "        ],",
      "    )",
      "",
    ].join("\n"),
  };
  return { typescript, python };
}
