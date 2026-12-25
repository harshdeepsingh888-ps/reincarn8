import ts from "typescript";
import { describe, expect, test } from "vitest";

import type { SpanOutlineNode, TraceOutline } from "../api/types";
import { exampleOutline, outlineSpan } from "../test/spans";
// The helpers' source, to check the generated imports against its exports.
import testingSource from "../../../sdk/src/testing.ts?raw";
import { notReplayable, pythonReplaySnippet } from "./replay";
import { cliBaseUrl, failedStep, makeTest, outputCheck, sdkBaseUrl, slug, testAvailability, toolNames } from "./make-test";

/**
 * The generated test files are never run here, so each is held to what can
 * be checked: the samples for a hostile trace name are committed (the
 * Python one is parsed by python/tests/test_generated_test.py), the
 * TypeScript one must parse, and both may import only what the testing
 * helpers export.
 */

/** Relative to this file, as toMatchFileSnapshot reads it. */
const FIXTURES = "./__fixtures__/make-test";
const HOSTILE = {
  traceId: "0123456789abcdef0123456789abcdef",
  name: 'say "hi"\n`tick` ${x}   \'q\' \\ end',
  tools: ['get "weather"', "send`email`"],
  output: { kind: "contains", text: 'It\'s "7°C" ${not} `code`\\' } as const,
};

function withSequence(outline: TraceOutline, sequence: (span: SpanOutlineNode) => number | null): TraceOutline {
  const map = (spans: SpanOutlineNode[]): SpanOutlineNode[] =>
    spans.map((span) => ({ ...span, sequence: sequence(span), children: map(span.children) }));
  return { ...outline, spans: map(outline.spans), orphans: map(outline.orphans) };
}

describe("testAvailability: the server's cassette rules", () => {
  test("an SDK trace can be made a test", () => {
    expect(testAvailability(exampleOutline())).toEqual({ available: true });
  });

  test("not without a root span, nor with any span lacking a sequence", () => {
    const outline = exampleOutline();
    expect(testAvailability({ ...outline, trace: { ...outline.trace, rootSpanId: null } }).available).toBe(false);
    expect(testAvailability({ ...outline, trace: { ...outline.trace, name: null } }).available).toBe(false);
    const one = withSequence(outline, (span) => (span.spanId === "a000000000000004" ? null : span.sequence));
    expect(testAvailability(one)).toEqual({ available: false, reason: notReplayable(one), seeDocs: true });
    expect(notReplayable(one)).toMatch(/has no sequence number/);
    const twice = withSequence(outline, (span) => (span.spanId === "a000000000000004" ? 1 : span.sequence));
    expect(testAvailability(twice)).toEqual({ available: false, reason: notReplayable(twice), seeDocs: true });
    expect(notReplayable(twice)).toMatch(/sequence 1 appears twice/);
  });
});

describe("failedStep", () => {
  test("is the earliest failed span with no failed child", () => {
    const outline = exampleOutline();
    const failedRoot = {
      ...outline,
      spans: outline.spans.map((root) => ({ ...root, status: "error" as const })),
    };
    expect(failedStep(failedRoot)?.spanId).toBe("a000000000000003");
  });

  test("is the root when nothing under it failed, and null when nothing failed", () => {
    const root = outlineSpan({ name: "agent", status: "error", sequence: 1 }, [outlineSpan({ name: "llm", sequence: 2 })]);
    const outline = { ...exampleOutline(), spans: [root] };
    expect(failedStep(outline)?.name).toBe("agent");
    expect(failedStep({ ...outline, spans: [{ ...root, status: "ok" }] })).toBeNull();
  });
});

test("toolNames: each tool once, in the order it first ran", () => {
  const outline = exampleOutline();
  const root = outline.spans[0] as SpanOutlineNode;
  const extra = outlineSpan({ name: "search", kind: "tool", sequence: 0, startTime: "2026-01-01T11:59:59.000Z" });
  expect(toolNames({ ...outline, spans: [{ ...root, children: [...root.children, extra] }] })).toEqual(["search", "get_weather"]);
});

test("toolNames leaves out a tool inside another tool, LLM or retrieval call", () => {
  const inner = outlineSpan({ name: "fetch_forecast", kind: "tool", sequence: 3 });
  const outer = outlineSpan({ name: "get_weather", kind: "tool", sequence: 2 }, [inner]);
  const inLlm = outlineSpan({ name: "llm_tool", kind: "tool", sequence: 5 });
  const llm = outlineSpan({ name: "chat", kind: "llm", sequence: 4 }, [inLlm]);
  const step = outlineSpan({ name: "step", kind: "function", sequence: 6 }, [outlineSpan({ name: "search", kind: "tool", sequence: 7 })]);
  const root = outlineSpan({ name: "agent", kind: "agent", sequence: 1 }, [outer, llm, step]);
  expect(toolNames({ ...exampleOutline(), spans: [root] })).toEqual(["get_weather", "search"]);
});

test("cliBaseUrl: nothing for the CLI's default server, localhost given as 127.0.0.1", () => {
  expect(cliBaseUrl(undefined)).toBeNull();
  expect(cliBaseUrl("http://127.0.0.1:4000")).toBeNull();
  expect(cliBaseUrl("http://localhost:4000")).toBeNull();
  expect(cliBaseUrl("http://localhost:4000/")).toBeNull();
  expect(cliBaseUrl("http://localhost:4612")).toBe("http://127.0.0.1:4612");
  expect(cliBaseUrl("https://reincarn8.internal")).toBe("https://reincarn8.internal");
});

test("sdkBaseUrl: always a URL, localhost given as 127.0.0.1", () => {
  expect(sdkBaseUrl("http://localhost:4000")).toBe("http://127.0.0.1:4000");
  expect(sdkBaseUrl("http://localhost:4000/")).toBe("http://127.0.0.1:4000");
  expect(sdkBaseUrl("http://127.0.0.1:4000")).toBe("http://127.0.0.1:4000");
  expect(sdkBaseUrl("http://localhost:4612")).toBe("http://127.0.0.1:4612");
  expect(sdkBaseUrl("https://reincarn8.internal")).toBe("https://reincarn8.internal");
});

test("slug: the CLI's file names", () => {
  expect(slug("Weather Agent: v2!")).toBe("weather-agent-v2");
  expect(slug("")).toBe("trace");
  expect(slug(null)).toBe("trace");
  expect(slug(`${"a".repeat(59)} b`)).toBe("a".repeat(59));
});

test("outputCheck: the first line of a text the run returned, else nothing", () => {
  expect(outputCheck("\n  Yes, take an umbrella.  \nMore")).toEqual({ kind: "contains", text: "Yes, take an umbrella." });
  expect(outputCheck("x".repeat(100), {})).toEqual({ kind: "contains", text: "x".repeat(60) });
  // Set with setOutput / set_output: not what run returns, which the checks see.
  expect(outputCheck("Yes, take an umbrella.", { "reincarn8.output.source": "set_output" })).toBeNull();
  // Never an equals check of a value: it can hold what changes every run (a trace id).
  expect(outputCheck({ answer: "yes" })).toBeNull();
  expect(outputCheck(["yes"])).toBeNull();
  expect(outputCheck(42)).toBeNull();
  expect(outputCheck(undefined)).toBeNull();
  expect(outputCheck(null)).toBeNull();
  expect(outputCheck("   ")).toBeNull();
});

describe("makeTest", () => {
  test("for a hostile name: the committed samples, a TypeScript file that parses, and real imports only", async () => {
    const made = makeTest(HOSTILE);
    await expect(made.typescript.code).toMatchFileSnapshot(`${FIXTURES}/hostile.cassette.test.ts.txt`);
    await expect(made.python.code).toMatchFileSnapshot(`${FIXTURES}/test_hostile.py.txt`);
    // The failed-run panel's Python replay code, parsed by the same Python test.
    await expect(pythonReplaySnippet(HOSTILE.traceId, "0123456789abcdef")).toMatchFileSnapshot(`${FIXTURES}/replay.py.txt`);

    const source = ts.createSourceFile("generated.test.ts", made.typescript.code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const diagnostics = (source as unknown as { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics;
    expect(diagnostics.map((each) => ts.flattenDiagnosticMessageText(each.messageText, "\n"))).toEqual([]);

    // The title is the name, whole: it survives as one string literal.
    const titles: string[] = [];
    source.forEachChild(function visit(node) {
      if (ts.isCallExpression(node) && node.expression.getText(source) === "test") {
        const first = node.arguments[0];
        if (first !== undefined && ts.isStringLiteral(first)) {
          titles.push(first.text);
        }
      }
      node.forEachChild(visit);
    });
    expect(titles).toEqual([`${HOSTILE.name} (trace 01234567)`]);

    const exported = new Set(
      [...testingSource.matchAll(/^export (?:async )?(?:function|class) (\w+)/gm)].map((match) => match[1]),
    );
    const imported = /import \{ ([^}]+) \} from "@reincarn8\/sdk\/testing"/.exec(made.typescript.code)?.[1]?.split(", ") ?? [];
    expect(imported).toEqual(["cassetteTest", "outputMatches", "toolCalled"]);
    for (const name of imported) {
      expect(exported).toContain(name);
    }
  });

  // Checked by hand against reincarn8.testing.cassette_path_for(fileName, test name): the fixture reads each
  // of these paths, and none is hashed (cassette_file_name keeps a name of at most 100 of [a-z0-9_]).
  test.each([
    ["Weather Agent", "test_weather_agent_0af76519"],
    [`${"a".repeat(80)} agent ${"b".repeat(113)}`, `test_${"a".repeat(60)}_0af76519`],
    ["Météo agent ☂", "test_m_t_o_agent_0af76519"],
  ])("the Python cassette path is the fixture's for %s", (name, test) => {
    const made = makeTest({ traceId: "0af7651916cd43dd8448eb211c80319c", name, tools: [], output: null });
    expect(made.python.fileName).toBe(`tests/${test}.py`);
    expect(made.python.code).toContain(`def ${test}(reincarn8_cassette):`);
    expect(made.python.cassettePath).toBe(`tests/cassettes/${test}/${test}.json`);
    expect(test.length).toBeLessThanOrEqual(100);
    expect(test).toMatch(/^[a-z0-9_]+$/);
  });

  test("the command writes the cassette where the test reads it", () => {
    const made = makeTest({ traceId: "ab".repeat(16), name: "Weather Agent", tools: [], output: null });
    // npx runs @reincarn8/cli's bin only where it is installed, so the install line comes with it.
    expect(made.typescript.install).toBe("npm install --save-dev @reincarn8/sdk @reincarn8/cli");
    expect(made.typescript.command).toBe(
      `npx reincarn8 pull ${"ab".repeat(16)} -o test/cassettes/weather-agent-abababab.cassette.json`,
    );
    expect(made.python.install).toBe("pip install reincarn8");
    expect(made.typescript.code).toContain('cassette: "test/cassettes/weather-agent-abababab.cassette.json",');
    // The pytest fixture reads tests/cassettes/<test file stem>/<test name>.json.
    expect(made.python.command).toBe(
      `python -m reincarn8 pull ${"ab".repeat(16)} -o tests/cassettes/test_weather_agent_abababab/test_weather_agent_abababab.json`,
    );
    expect(made.python.code).toContain("def test_weather_agent_abababab(reincarn8_cassette):");
    // The trace id in every name: a second test from the same agent overwrites nothing.
    expect(made.python.fileName).toBe("tests/test_weather_agent_abababab.py");
    expect(made.typescript.fileName).toBe("test/weather-agent-abababab.cassette.test.ts");
    // Nothing to import from reincarn8.testing when there is nothing to check; Reincarn8 always.
    expect(made.python.code).not.toContain("from reincarn8.testing import");
    expect(made.python.code).toContain("from reincarn8 import Reincarn8\n");
    expect(made.typescript.code).toContain('import { cassetteTest } from "@reincarn8/sdk/testing";');
  });

  test("without an output check, both tests compare the recorded output, and both say how to add one", () => {
    const made = makeTest({ traceId: "ab".repeat(16), name: "x", tools: ["lookup"], output: null });
    expect(made.typescript.code).toContain("    compareOutput: true,\n");
    expect(made.typescript.code).toContain("// Add a check of what it returns: satisfies(");
    expect(made.typescript.code).not.toMatch(/outputEquals|outputMatches/);
    expect(made.python.code).toContain("        reincarn8=r8,\n        # What the run recorded as its output");
    expect(made.python.code).toContain("        compare_output=True,\n        expect=[\n");
    expect(made.python.code).toContain("# Add a check of what it returns: satisfies(");
    expect(made.python.code).toContain("from reincarn8.testing import tool_called\n");
    expect(made.python.code).not.toMatch(/output_equals|output_matches/);
  });

  test("the Python test makes a Reincarn8 that sends nothing, and passes it to the fixture", () => {
    const made = makeTest({ traceId: "ab".repeat(16), name: "x", tools: [], output: null });
    expect(made.python.code).toContain("    r8 = Reincarn8(enabled=False)  # no key, nothing sent\n");
    expect(made.python.code).toContain("        lambda: run_agent(r8),\n        reincarn8=r8,\n");
    expect(made.python.code).toContain("pass r8 to your agent");
    // With an output check, the exact compare is left to it.
    const checked = makeTest({ traceId: "ab".repeat(16), name: "x", tools: [], output: { kind: "contains", text: "hi" } });
    expect(checked.typescript.code).not.toContain("compareOutput");
    expect(checked.python.code).not.toContain("compare_output");
  });
});
