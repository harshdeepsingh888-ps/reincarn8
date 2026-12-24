import { describe, expect, test } from "vitest";

import type { SpanOutlineNode } from "../api/types";
import { exampleOutline, outlineSpan } from "../test/spans";
import { fullReplayRefusal, replayPlan, replaySnippet } from "./replay";

describe("replayPlan", () => {
  test("from the failed get_weather: the first chat is served, with its usage", () => {
    const { spans } = exampleOutline();

    expect(replayPlan(spans, "a000000000000003")).toEqual({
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

    expect(replayPlan(spans, "a000000000000005")).toMatchObject({ available: true, steps: 3, inputTokens: 180 });
    expect(replayPlan(spans, "a000000000000001")).toMatchObject({ available: true, steps: 0, costUsd: 0 });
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
    // Only search recorded a cost, so the total is unknown.
    expect(replayPlan(spans, "b000000000000007")).toEqual({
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
    expect(replayPlan(spans, "b000000000000005")).toEqual({
      available: true,
      steps: 1,
      inputTokens: 100,
      outputTokens: 20,
      costUsd: 0.0004,
      costEstimated: false,

      refusal: null,
    });
  });

  test("the cost is the sum only when every served span recorded one", () => {
    const spans = [
      outlineSpan({ spanId: "d000000000000001", name: "agent", kind: "agent", sequence: 1 }, [
        outlineSpan({ spanId: "d000000000000002", name: "chat", kind: "llm", sequence: 2, costUsd: 0.25 }),
        outlineSpan({ spanId: "d000000000000003", name: "chat", kind: "llm", sequence: 3, costUsd: 0.5 }),
        outlineSpan({ spanId: "d000000000000004", name: "local", kind: "llm", sequence: 4 }),
        outlineSpan({ spanId: "d000000000000005", name: "chat", kind: "llm", sequence: 5 }),
      ]),
    ];

    expect(replayPlan(spans, "d000000000000004")).toMatchObject({ steps: 2, costUsd: 0.75 });
    // The unpriced "local" call is served too: its cost is unknown, not $0.
    expect(replayPlan(spans, "d000000000000005")).toMatchObject({ steps: 3, costUsd: null });
    // Nothing served: nothing spent.
    expect(replayPlan(spans, "d000000000000002")).toMatchObject({ steps: 0, costUsd: 0 });
  });

  test("a served cost the server estimated marks the total as an estimate", () => {
    const spans = [
      outlineSpan({ spanId: "e000000000000001", name: "agent", kind: "agent", sequence: 1 }, [
        outlineSpan({ spanId: "e000000000000002", name: "chat", kind: "llm", sequence: 2, costUsd: 0.25, costSource: "reported" }),
        outlineSpan({ spanId: "e000000000000003", name: "chat", kind: "llm", sequence: 3, costUsd: 0.000048, costSource: "estimated" }),
        outlineSpan({ spanId: "e000000000000004", name: "chat", kind: "llm", sequence: 4 }),
      ]),
    ];

    expect(replayPlan(spans, "e000000000000003")).toMatchObject({ costUsd: 0.25, costEstimated: false });
    expect(replayPlan(spans, "e000000000000004")).toMatchObject({ costUsd: 0.250048, costEstimated: true });
  });

  describe("a served span whose recorded result cannot be served", () => {
    const CUT = "its output was cut by maxPayloadBytes / max_payload_bytes";
    const SET = "its output was set with span.setOutput() / span.set_output(), so what the caller received was not recorded";
    const id = (n: number) => `f00000000000000${n}`;
    const agent = (children: SpanOutlineNode[]) => [
      outlineSpan({ spanId: id(1), name: "agent", kind: "agent", sequence: 1, unservable: SET }, children),
    ];
    const refusalFrom = (spans: SpanOutlineNode[], spanId: string) => {
      const plan = replayPlan(spans, spanId);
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
      expect(replayPlan(spans, id(7))).toMatchObject({ available: true, steps: 3, inputTokens: 10 });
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
    const both = (spans: SpanOutlineNode[]) =>
      [false, true].map((rootRuns) => {
        const refusal = fullReplayRefusal(spans, { rootRuns });
        return refusal === null ? null : [refusal.span.name, refusal.reason, refusal.count];
      });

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
      expect(both(spans)).toEqual([
        ["rows", ITERATOR, 2],
        ["rows", ITERATOR, 2],
      ]);
    });

    test("none for calls inside a served one, a run that can be served, an older server or an empty trace", () => {
      const inside = [
        outlineSpan({ spanId: id(1), name: "agent", kind: "agent", sequence: 1, unservable: null }, [
          outlineSpan({ spanId: id(2), name: "search", kind: "tool", sequence: 2, unservable: null }, [
            outlineSpan({ spanId: id(3), name: "embed", kind: "llm", sequence: 3, unservable: CUT }),
          ]),
        ]),
      ];
      expect(both(inside)).toEqual([null, null]);
      expect(both(exampleOutline().spans)).toEqual([null, null]);
      expect(both([])).toEqual([null, null]);
    });

    test("a root that is itself a call is served by the TypeScript SDK and run by the Python SDK", () => {
      const root = (children: SpanOutlineNode[]) => [
        outlineSpan({ spanId: id(1), name: "lookup", kind: "tool", sequence: 1, unservable: CUT }, children),
      ];
      expect(both(root([]))).toEqual([["lookup", CUT, 1], null]);
      const fetched = outlineSpan({ spanId: id(2), name: "fetch", kind: "tool", sequence: 2, unservable: ITERATOR });
      expect(both(root([fetched]))).toEqual([
        ["lookup", CUT, 1],
        ["fetch", ITERATOR, 1],
      ]);
    });
  });

  test("is unavailable for a span with no sequence, or one outside the first root", () => {
    const noSequence = [
      outlineSpan({ spanId: "c000000000000001", name: "agent", sequence: 1 }, [
        outlineSpan({ spanId: "c000000000000002", name: "legacy", sequence: null }),
      ]),
      outlineSpan({ spanId: "c000000000000003", name: "second root", sequence: 3 }),
    ];

    expect(replayPlan(noSequence, "c000000000000002")).toMatchObject({
      available: false,
      reason: expect.stringMatching(/no sequence number/),
    });
    expect(replayPlan(noSequence, "c000000000000003")).toMatchObject({
      available: false,
      reason: expect.stringMatching(/not under the trace's first root/),
    });
    expect(replayPlan([], "c000000000000001")).toMatchObject({ available: false });
  });

  test("says plainly that a trace with no sequence anywhere, such as an OTLP trace, cannot be replayed, and what can", () => {
    const otlp = [
      outlineSpan({ spanId: "d000000000000001", name: "agent", sequence: null }, [
        outlineSpan({ spanId: "d000000000000002", name: "chat", kind: "llm", sequence: null }),
      ]),
    ];
    const plan = replayPlan(otlp, "d000000000000002");
    expect(plan).toMatchObject({ available: false, reason: expect.stringMatching(/^This trace can.t be replayed: its spans don.t record their place in the run, as with OpenTelemetry \(OTLP\) traces\./) });
    expect(plan).toMatchObject({ reason: expect.stringMatching(/Record the run with the Reincarn8 SDK to replay it\.$/) });
  });
});

test("replaySnippet fills in the ids as string literals", () => {
  expect(replaySnippet("0af7651916cd43dd8448eb211c80319c", "a000000000000003")).toBe(
    [
      "const result = await r8.replay(",
      "  {",
      '    sourceTraceId: "0af7651916cd43dd8448eb211c80319c",',
      '    fromSpanId: "a000000000000003",',
      "  },",
      "  // TODO: your agent's entry point, called as the recorded run was.",
      "  () => runAgent(),",
      ");",
      "console.log(result.traceId, result.divergences);",
    ].join("\n"),
  );
});

test("replaySnippet parses as pasted", () => {
  const snippet = replaySnippet("0af7651916cd43dd8448eb211c80319c", "a000000000000003");
  // Compiled, not run: inside an async function, as the user's program would have it.
  expect(() => new Function("r8", "runAgent", `return (async () => {\n${snippet}\n})`)).not.toThrow();
});
