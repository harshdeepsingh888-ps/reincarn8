import ts from "typescript";
import { describe, expect, test } from "vitest";

import replayDocs from "../../../../docs/REPLAY.md?raw";
import readme from "../../../../README.md?raw";
import type { SpanOutlineNode } from "../api/types";
import { exampleOutline, outlineSpan } from "../test/spans";
import { fullReplayRefusal, notReplayable, pythonReplaySnippet, replayPlan, replaySnippet } from "./replay";

/** The plan for a trace with these roots and no orphans. */
const planOf = (spans: SpanOutlineNode[], spanId: string) => replayPlan({ spans, orphans: [] }, spanId);

describe("replayPlan", () => {
  test("from the failed get_weather: the first chat is served, with its usage", () => {
    const { spans } = exampleOutline();

    expect(planOf(spans, "a000000000000003")).toEqual({
      available: true,
      steps: 1,
      inputTokens: 180,
      outputTokens: 20,
      costUsd: 0.000039,
      costEstimated: false,

      refusal: null,
    });
  });

  test("from the last chat: everything before it is served; from the root, nothing", () => {
    const { spans } = exampleOutline();

    expect(planOf(spans, "a000000000000005")).toMatchObject({ available: true, steps: 3, inputTokens: 180 });
    expect(planOf(spans, "a000000000000001")).toMatchObject({ available: true, steps: 0, costUsd: 0 });
  });

  test("a served span's subtree counts as served; ancestors and functions run", () => {
    const spans = [
      outlineSpan({ spanId: "b000000000000001", name: "agent", kind: "agent", sequence: 1 }, [
        outlineSpan({ spanId: "b000000000000002", name: "plan", kind: "function", sequence: 2 }, [
          outlineSpan({ spanId: "b000000000000003", name: "chat", kind: "llm", sequence: 3, inputTokens: 10 }),
        ]),
        outlineSpan({ spanId: "b000000000000004", name: "search", kind: "tool", sequence: 4, costUsd: 0.5 }, [
          outlineSpan({ spanId: "b000000000000005", name: "embed", kind: "llm", sequence: 5, inputTokens: 7 }),
        ]),
        outlineSpan({ spanId: "b000000000000006", name: "act", kind: "function", sequence: 6 }, [
          outlineSpan({ spanId: "b000000000000007", name: "tool", kind: "tool", sequence: 7 }),
        ]),
        outlineSpan({ spanId: "b000000000000008", name: "after", kind: "tool", sequence: 8, inputTokens: 99 }),
      ]),
    ];

    // From "tool" inside "act": chat (in a function that reruns), and search
    // with the embed under it, are served. "act" is an ancestor and runs.
    // The two model calls recorded no cost, so the total is unknown.
    expect(planOf(spans, "b000000000000007")).toEqual({
      available: true,
      steps: 2,
      inputTokens: 17,
      outputTokens: 0,
      costUsd: null,
      costEstimated: false,

      refusal: null,
    });
  });

  test("usage that is a total over the spans below a served span is counted once", () => {
    const spans = [
      outlineSpan({ spanId: "b000000000000001", name: "agent", kind: "agent", sequence: 1 }, [
        // A served tool whose usage the source reports as the sum of the two calls under it.
        outlineSpan(
          {
            spanId: "b000000000000002",
            name: "research",
            kind: "tool",
            sequence: 2,
            inputTokens: 100,
            outputTokens: 20,
            costUsd: 0.0004,
            tokensIncludeChildren: true,
            costIncludesChildren: true,
          },
          [
            outlineSpan({ spanId: "b000000000000003", name: "chat", kind: "llm", sequence: 3, inputTokens: 50, outputTokens: 10, costUsd: 0.0002 }),
            outlineSpan({ spanId: "b000000000000004", name: "chat", kind: "llm", sequence: 4, inputTokens: 50, outputTokens: 10, costUsd: 0.0002 }),
          ],
        ),
        outlineSpan({ spanId: "b000000000000005", name: "answer", kind: "tool", sequence: 5 }),
      ]),
    ];
    expect(planOf(spans, "b000000000000005")).toEqual({
      available: true,
      steps: 1,
      inputTokens: 100,
      outputTokens: 20,
      costUsd: 0.0004,
      costEstimated: false,

      refusal: null,
    });
  });

  test("a served step that spends no tokens adds nothing to the cost; one that does, without a cost, makes it unknown", () => {
    const spans = [
      outlineSpan({ spanId: "c000000000000001", name: "agent", kind: "agent", sequence: 1 }, [
        outlineSpan({ spanId: "c000000000000002", name: "lookup", kind: "tool", sequence: 2 }, [
          outlineSpan({ spanId: "c000000000000003", name: "parse", kind: "function", sequence: 3 }),
        ]),
        outlineSpan({ spanId: "c000000000000004", name: "chat", kind: "llm", sequence: 4, inputTokens: 80, costUsd: 0.25 }),
        outlineSpan({ spanId: "c000000000000005", name: "search", kind: "retrieval", sequence: 5 }),
        // A total over the priced call below it: that call's cost is the cost.
        outlineSpan(
          { spanId: "c000000000000006", name: "invoke", kind: "llm", sequence: 6, inputTokens: 20, tokensIncludeChildren: true },
          [outlineSpan({ spanId: "c000000000000007", name: "chat", kind: "llm", sequence: 7, inputTokens: 20, costUsd: 0.5 })],
        ),
        outlineSpan({ spanId: "c000000000000008", name: "embed", kind: "tool", sequence: 8, inputTokens: 5 }),
        outlineSpan({ spanId: "c000000000000009", name: "last", kind: "tool", sequence: 9 }),
      ]),
    ];

    expect(planOf(spans, "c000000000000004")).toMatchObject({ steps: 1, inputTokens: 0, costUsd: 0 });
    expect(planOf(spans, "c000000000000006")).toMatchObject({ steps: 3, inputTokens: 80, costUsd: 0.25 });
    expect(planOf(spans, "c000000000000008")).toMatchObject({ steps: 4, inputTokens: 100, costUsd: 0.75 });
    // "embed" is a tool, but it reports tokens, and nobody knows their cost.
    expect(planOf(spans, "c000000000000009")).toMatchObject({ steps: 5, inputTokens: 105, costUsd: null });
  });

  test("a model span with no usage of its own is covered by the priced call below it, as in the trace's unpriced count", () => {
    const invoke = (below: Partial<SpanOutlineNode>) => [
      outlineSpan({ spanId: "f000000000000001", name: "agent", kind: "agent", sequence: 1 }, [
        outlineSpan({ spanId: "f000000000000002", name: "invoke", kind: "llm", sequence: 2 }, [
          outlineSpan({ spanId: "f000000000000003", name: "attempt", kind: "function", sequence: 3 }, [
            outlineSpan({ name: "chat", kind: "llm", spanId: "f000000000000004", sequence: 4, inputTokens: 20, ...below }),
          ]),
        ]),
        outlineSpan({ spanId: "f000000000000005", name: "last", kind: "tool", sequence: 5 }),
      ]),
    ];

    expect(planOf(invoke({ costUsd: 0.5 }), "f000000000000005")).toMatchObject({ steps: 1, inputTokens: 20, costUsd: 0.5 });
    // The call below is the one without a cost.
    expect(planOf(invoke({ costUsd: null }), "f000000000000005")).toMatchObject({ steps: 1, inputTokens: 20, costUsd: null });
  });

  test("the cost is the sum only when every served model call recorded one", () => {
    const spans = [
      outlineSpan({ spanId: "d000000000000001", name: "agent", kind: "agent", sequence: 1 }, [
        outlineSpan({ spanId: "d000000000000002", name: "chat", kind: "llm", sequence: 2, costUsd: 0.25 }),
        outlineSpan({ spanId: "d000000000000003", name: "chat", kind: "llm", sequence: 3, costUsd: 0.5 }),
        outlineSpan({ spanId: "d000000000000004", name: "local", kind: "llm", sequence: 4 }),
        outlineSpan({ spanId: "d000000000000005", name: "chat", kind: "llm", sequence: 5 }),
      ]),
    ];

    expect(planOf(spans, "d000000000000004")).toMatchObject({ steps: 2, costUsd: 0.75 });
    // The unpriced "local" call is served too: its cost is unknown, not $0.
    expect(planOf(spans, "d000000000000005")).toMatchObject({ steps: 3, costUsd: null });
    // Nothing served: nothing spent.
    expect(planOf(spans, "d000000000000002")).toMatchObject({ steps: 0, costUsd: 0 });
  });

  test("a served cost the server estimated marks the total as an estimate", () => {
    const spans = [
      outlineSpan({ spanId: "e000000000000001", name: "agent", kind: "agent", sequence: 1 }, [
        outlineSpan({ spanId: "e000000000000002", name: "chat", kind: "llm", sequence: 2, costUsd: 0.25, costSource: "reported" }),
        outlineSpan({ spanId: "e000000000000003", name: "chat", kind: "llm", sequence: 3, costUsd: 0.000048, costSource: "estimated" }),
        outlineSpan({ spanId: "e000000000000004", name: "chat", kind: "llm", sequence: 4 }),
      ]),
    ];

    expect(planOf(spans, "e000000000000003")).toMatchObject({ costUsd: 0.25, costEstimated: false });
    expect(planOf(spans, "e000000000000004")).toMatchObject({ costUsd: 0.250048, costEstimated: true });
  });

  describe("a served span whose recorded result cannot be served", () => {
    const CUT = "its output was cut by maxPayloadBytes / max_payload_bytes";
    const SET = "its output was set with span.setOutput() / span.set_output(), so what the caller received was not recorded";
    const id = (n: number) => `f00000000000000${n}`;
    const agent = (children: SpanOutlineNode[]) => [
      outlineSpan({ spanId: id(1), name: "agent", kind: "agent", sequence: 1, unservable: SET }, children),
    ];
    const refusalFrom = (spans: SpanOutlineNode[], spanId: string) => {
      const plan = planOf(spans, spanId);
      return plan.available ? plan.refusal : undefined;
    };

    const spans = agent([
      outlineSpan({ spanId: id(2), name: "chat", kind: "llm", sequence: 2, inputTokens: 10, unservable: null }),
      outlineSpan({ spanId: id(5), name: "late", kind: "tool", sequence: 5, unservable: CUT }),
      // Listed after "late", started before it.
      outlineSpan({ spanId: id(3), name: "early", kind: "tool", sequence: 3, unservable: SET }),
      outlineSpan({ spanId: id(6), name: "step", kind: "function", sequence: 6, unservable: SET }),
      outlineSpan({ spanId: id(7), name: "last", kind: "llm", sequence: 7, unservable: CUT }),
    ]);

    test("the replay is refused: the first one in the order they started, its reason, and how many", () => {
      expect(refusalFrom(spans, id(7))).toMatchObject({ span: { spanId: id(3), name: "early" }, reason: SET, count: 2 });
      // What would be served stays the same.
      expect(planOf(spans, id(7))).toMatchObject({ available: true, steps: 3, inputTokens: 10 });
    });

    test("a replay from that span is not refused: it runs live, and what comes after it", () => {
      expect(refusalFrom(spans, id(3))).toBeNull();
    });

    test("spans the replay does not serve do not count: the point, its ancestors, functions, and those under a served span", () => {
      const inside = agent([
        outlineSpan({ spanId: id(2), name: "search", kind: "tool", sequence: 2, unservable: null }, [
          outlineSpan({ spanId: id(3), name: "embed", kind: "llm", sequence: 3, unservable: CUT }),
        ]),
        outlineSpan({ spanId: id(4), name: "act", kind: "function", sequence: 4, unservable: SET }, [
          outlineSpan({ spanId: id(5), name: "chat", kind: "llm", sequence: 5, unservable: CUT }),
        ]),
      ]);
      expect(refusalFrom(inside, id(5))).toBeNull();
    });

    test("from that span another call may be served, and be refused in turn; then it is an earlier one", () => {
      // "outer" was still running when "fill" started beside it, so it runs
      // live for a point inside it, and is served for "fill".
      const parallel = agent([
        outlineSpan({ spanId: id(2), name: "outer", kind: "tool", sequence: 2, unservable: SET }, [
          outlineSpan({ spanId: id(4), name: "inner", kind: "llm", sequence: 4 }),
        ]),
        outlineSpan({ spanId: id(3), name: "fill", kind: "tool", sequence: 3, unservable: CUT }),
      ]);
      expect(refusalFrom(parallel, id(4))).toMatchObject({ span: { name: "fill" }, reason: CUT, count: 1 });
      expect(refusalFrom(parallel, id(3))).toMatchObject({ span: { name: "outer" }, reason: SET, count: 1 });
      expect(refusalFrom(parallel, id(2))).toBeNull();
    });

    test("a server that does not send unservable: no refusal is foreseen", () => {
      const older = agent([
        outlineSpan({ spanId: id(2), name: "chat", kind: "llm", sequence: 2 }),
        outlineSpan({ spanId: id(3), name: "last", kind: "llm", sequence: 3 }),
      ]);
      expect(older[0]?.children[0]).not.toHaveProperty("unservable");
      expect(refusalFrom(older, id(3))).toBeNull();
    });
  });

  describe("fullReplayRefusal: a replay of the whole run, as in a cassette test", () => {
    const CUT = "its output was cut by maxPayloadBytes / max_payload_bytes";
    const ITERATOR = "it returned an iterator, whose values were not recorded";
    const id = (n: number) => `e10000000000000${n}`;
    const refusal = (spans: SpanOutlineNode[]) => {
      const found = fullReplayRefusal(spans);
      return found === null ? null : [found.span.name, found.reason, found.count];
    };

    test("every call is served, the last one too: the first that cannot be, and how many", () => {
      const spans = [
        outlineSpan({ spanId: id(1), name: "agent", kind: "agent", sequence: 1, unservable: CUT }, [
          outlineSpan({ spanId: id(4), name: "last", kind: "tool", sequence: 4, unservable: CUT }),
          outlineSpan({ spanId: id(2), name: "step", kind: "function", sequence: 2, unservable: CUT }, [
            outlineSpan({ spanId: id(3), name: "rows", kind: "tool", sequence: 3, unservable: ITERATOR }),
          ]),
        ]),
        // Another root's tree is not replayed.
        outlineSpan({ spanId: id(5), name: "second root", kind: "tool", sequence: 5, unservable: CUT }),
      ];
      expect(refusal(spans)).toEqual(["rows", ITERATOR, 2]);
    });

    test("none for calls inside a served one, a run that can be served, an older server or an empty trace", () => {
      const inside = [
        outlineSpan({ spanId: id(1), name: "agent", kind: "agent", sequence: 1, unservable: null }, [
          outlineSpan({ spanId: id(2), name: "search", kind: "tool", sequence: 2, unservable: null }, [
            outlineSpan({ spanId: id(3), name: "embed", kind: "llm", sequence: 3, unservable: CUT }),
          ]),
        ]),
      ];
      expect(refusal(inside)).toBeNull();
      expect(refusal(exampleOutline().spans)).toBeNull();
      expect(refusal([])).toBeNull();
    });

    test("a root that is itself a call is served whole, with the calls inside it", () => {
      const root = (unservable: string | null) => [
        outlineSpan({ spanId: id(1), name: "lookup", kind: "tool", sequence: 1, unservable }, [
          outlineSpan({ spanId: id(2), name: "fetch", kind: "tool", sequence: 2, unservable: ITERATOR }),
        ]),
      ];
      expect(refusal(root(CUT))).toEqual(["lookup", CUT, 1]);
      expect(refusal(root(null))).toBeNull();
    });
  });

  test("is unavailable for a span outside the first root, and in a trace with no root", () => {
    const roots = [
      outlineSpan({ spanId: "c000000000000001", name: "agent", sequence: 1 }),
      outlineSpan({ spanId: "c000000000000003", name: "second root", sequence: 3 }),
    ];
    expect(planOf(roots, "c000000000000003")).toMatchObject({
      available: false,
      reason: expect.stringMatching(/not under the trace's first root/),
    });
    expect(planOf([], "c000000000000001")).toMatchObject({ available: false });
  });

  describe("notReplayable: a trace no replay can start from, whichever span is chosen", () => {
    const id = (n: number) => `c00000000000000${n}`;
    const step = (n: number, sequence: number | null) => outlineSpan({ spanId: id(n), name: `step ${n}`, sequence });
    const trace = (children: SpanOutlineNode[], orphans: SpanOutlineNode[] = [], more: SpanOutlineNode[] = []) => ({
      spans: [outlineSpan({ spanId: id(1), name: "agent", sequence: 1 }, children), ...more],
      orphans,
    });

    test("one span with no sequence: which, and that the server gives no cassette", () => {
      const reason =
        `This trace can't be replayed: its span "step 3" (${id(3)}) has no sequence number, so its place in the run is unknown, ` +
        "and the server refuses to give such a trace's cassette. Spans recorded by a Reincarn8 SDK with replay support have one.";
      const child = trace([step(2, 2), step(3, null), step(4, 4)]);
      expect(notReplayable(child)).toBe(reason);
      // From every span, before what is wrong with the span itself.
      for (const spanId of [id(1), id(2), id(3), "f".repeat(16)]) {
        expect(replayPlan(child, spanId)).toEqual({ available: false, reason });
      }
      // Though no replay reaches an orphan, or a second root.
      expect(notReplayable(trace([step(2, 2)], [step(3, null)]))).toBe(reason);
      expect(notReplayable(trace([step(2, 2)], [], [step(3, null)]))).toBe(reason);
    });

    test("several with none: how many, and the first in the tree", () => {
      expect(notReplayable(trace([step(2, 2), step(3, null), step(4, null)], [step(5, null)]))).toContain(
        `: 3 of its spans have no sequence number, the first "step 3" (${id(3)}), so their place in the run is unknown, and the server`,
      );
    });

    test("two spans with the same sequence: the lowest one repeated, and both spans", () => {
      expect(notReplayable(trace([step(2, 7), step(3, 2), step(4, 7)], [step(5, 2)]))).toBe(
        `This trace can't be replayed: sequence 2 appears twice, on its spans "step 3" (${id(3)}) and "step 5" (${id(5)}), so which of them started first is unknown.`,
      );
    });

    test("null when every span has a sequence of its own", () => {
      expect(notReplayable(trace([step(2, 2)], [step(3, 3)], [step(4, 4)]))).toBeNull();
      expect(notReplayable(exampleOutline())).toBeNull();
    });
  });

  test("says plainly that a trace with no sequence anywhere, such as an OTLP trace, cannot be replayed, and what can", () => {
    const otlp = [
      outlineSpan({ spanId: "d000000000000001", name: "agent", sequence: null }, [
        outlineSpan({ spanId: "d000000000000002", name: "chat", kind: "llm", sequence: null }),
      ]),
    ];
    const plan = planOf(otlp, "d000000000000002");
    expect(plan).toMatchObject({ available: false, reason: expect.stringMatching(/^This trace can.t be replayed: its spans don.t record their place in the run, as with OpenTelemetry \(OTLP\) traces\./) });
    expect(plan).toMatchObject({ reason: expect.stringMatching(/Record the run with the Reincarn8 SDK to replay it\.$/) });
  });
});

describe("the replay code", () => {
  /** The first code block of a language in a Markdown text. */
  const firstBlock = (markdown: string, language: string) =>
    new RegExp(`^\`\`\`${language}\n(.*?)\n\`\`\`$`, "ms").exec(markdown.replace(/\r\n/g, "\n"))?.[1];

  test("is what docs/REPLAY.md starts with, in both languages", () => {
    // The docs' example ids.
    const ids = ["4bf92f3577b34da6a3ce929d0e0e4736", "a1b2c3d4e5f60718"] as const;

    expect(replaySnippet(...ids)).toBe(firstBlock(replayDocs, "ts"));
    expect(pythonReplaySnippet(...ids)).toBe(firstBlock(replayDocs, "python"));
  });

  test("is what the README's replay section gives", () => {
    const section = readme.slice(readme.indexOf("In your own code, wrap the agent's entry point in `r8.replay`"));

    expect(replaySnippet("<trace id>", "<span id>")).toBe(firstBlock(section, "ts"));
  });

  test("replays with the agent's own r8: another one would serve nothing, and run the whole agent live", () => {
    const typescript = replaySnippet("0af7651916cd43dd8448eb211c80319c", "a000000000000003");
    const python = pythonReplaySnippet("0af7651916cd43dd8448eb211c80319c", "a000000000000003");

    expect(typescript).toContain('import { r8, runAgent } from "./agent";');
    expect(python).toContain("from agent import r8, run_agent");
    expect(typescript + python).not.toContain("Reincarn8(");
  });

  test("parses as pasted, in a file where top-level await works", () => {
    const snippet = replaySnippet("0af7651916cd43dd8448eb211c80319c", "a000000000000003");
    const { diagnostics } = ts.transpileModule(snippet, {
      fileName: "replay.mts",
      reportDiagnostics: true,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });

    expect(diagnostics?.map((each) => ts.flattenDiagnosticMessageText(each.messageText, "\n"))).toEqual([]);
  });
});
