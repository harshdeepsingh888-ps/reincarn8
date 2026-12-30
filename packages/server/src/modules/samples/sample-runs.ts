import { createHash } from "node:crypto";

import type { ProjectId, TraceId } from "../tracing/types";

/**
 * Four runs to look around in, for someone who has no agent at hand yet: one
 * that failed, its replay with the fix, one that went in circles, and one
 * with many model calls. Their spans are what the SDK sends for such runs.
 */

/**
 * How the ids of sample runs start; no other run's do. The viewer goes by it
 * too (packages/web/src/lib/sample-runs.ts).
 */
export const SAMPLE_PREFIX = "5a3b1e5a3b1e";

/** Whether the trace id in `column` is a sample run's, in SQL. */
export const isSample = (column: string) => `starts_with(${column}, '${SAMPLE_PREFIX}')`;

/** The failed run, its replay, the looping one and the long one. */
const RUNS = 4;

/** The same for a project each time, so that loading them twice adds nothing, and of no two projects: a link to a run does not say which one it is in. */
export function sampleTraceIds(projectId: ProjectId): TraceId[] {
  const project = createHash("sha256").update(projectId).digest("hex").slice(0, 18);
  return Array.from({ length: RUNS }, (_, run) => `${SAMPLE_PREFIX}${(run + 1).toString(16).padStart(2, "0")}${project}`);
}

/** As POST /v1/spans takes it. */
export interface SampleSpan {
  traceId: TraceId;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: "agent" | "llm" | "tool";
  status: "ok" | "error";
  startTime: string;
  endTime: string;
  sequence: number;
  input?: unknown;
  output?: unknown;
  error?: { type: string; message: string };
  model?: string;
  provider?: string;
  inputTokens?: number;
  outputTokens?: number;
  attributes?: Record<string, unknown>;
}

type Step = Pick<SampleSpan, "name" | "kind" | "input" | "output" | "error" | "model" | "provider" | "inputTokens" | "outputTokens" | "attributes"> & {
  /** How long it took, in milliseconds. */
  took: number;
};

const MINUTE = 60_000;
/** Between two steps. */
const PAUSE_MS = 20;

const system = (content: string) => ({ role: "system", content });
const user = (content: string) => ({ role: "user", content });
const assistant = (content: string) => ({ role: "assistant", content });
const toolResult = (content: unknown) => ({ role: "tool", content: JSON.stringify(content) });

/** Of the step at `index`, the root being 0. */
const spanId = (index: number) => (index + 1).toString(16).padStart(16, "0");

/** A root with `steps` below it, one after the other, numbered as they started: without that a run can't be replayed or made a test. */
function run(traceId: TraceId, start: number, root: Omit<Step, "took">, steps: readonly Step[]): SampleSpan[] {
  let at = start + PAUSE_MS;
  const spans = steps.map(({ took, ...step }, index): SampleSpan => {
    const span = timed({ traceId, spanId: spanId(index + 1), parentSpanId: spanId(0), sequence: index + 1, ...step }, at, at + took);
    at += took + PAUSE_MS;
    return span;
  });
  return [timed({ traceId, spanId: spanId(0), sequence: 0, ...root }, start, at), ...spans];
}

function timed(span: Omit<SampleSpan, "status" | "startTime" | "endTime">, from: number, to: number): SampleSpan {
  return {
    ...span,
    status: span.error === undefined ? "ok" : "error",
    startTime: new Date(from).toISOString(),
    endTime: new Date(to).toISOString(),
  };
}

const GPT = { model: "gpt-5.4-mini", provider: "openai" };
const HAIKU = { model: "claude-haiku-5-5", provider: "anthropic" };
const GEMINI = { model: "gemini-3.5-flash-lite", provider: "gemini" };

const REQUEST = "My desk lamp arrived broken. I'd like my money back. The order is A-1042.";
const POLICY = "Something that arrives broken is refunded in full, within 30 days.";
const RULE = "Decide what to refund. Answer as JSON, with the order and the amount in euros.";
/** What the replay's prompt says as well: the fix. */
const FIX = "An order's total is in cents.";
const ORDER = { order: "A-1042", item: "Desk lamp", total: 4990, daysAgo: 6 };

/** What both refund runs do up to the decision. */
const REFUND_START: readonly Step[] = [
  {
    name: "read_request",
    kind: "llm",
    took: 1_450,
    input: [system(`You handle refunds for a shop. ${POLICY}`), user(REQUEST)],
    output: assistant("Broken on arrival, so a full refund. I need order A-1042."),
    ...GPT,
    inputTokens: 3_200,
    outputTokens: 38,
  },
  { name: "get_order", kind: "tool", took: 180, input: { order: "A-1042" }, output: ORDER },
];

function decide(rule: string, amount: string, inputTokens: number): Step {
  return {
    name: "decide_refund",
    kind: "llm",
    took: 1_120,
    input: [system(rule), user(REQUEST), toolResult(ORDER)],
    output: assistant(JSON.stringify({ order: "A-1042", amount })),
    ...GPT,
    inputTokens,
    outputTokens: 24,
  };
}

/** The model took the total, in cents, for euros: the step that fails is not the one that went wrong. */
function failedRefund(traceId: TraceId, start: number): SampleSpan[] {
  const error = { type: "RefundRejectedError", message: "a refund of 4990.00 EUR is more than the 49.90 EUR that were paid" };
  return run(traceId, start, { name: "sample-refund-agent", kind: "agent", input: { request: REQUEST }, error }, [
    ...REFUND_START,
    decide(RULE, "4990.00", 940),
    { name: "issue_refund", kind: "tool", took: 260, input: { order: "A-1042", amount: "4990.00" }, error },
  ]);
}

/** The same run again from decide_refund, with FIX in the prompt: what came before is served from the recording. */
function replayedRefund(traceId: TraceId, start: number, source: TraceId): SampleSpan[] {
  const replayed = (index: number, mode: "cached" | "live", isChanged = false) => ({
    "reincarn8.replay.mode": mode,
    "reincarn8.replay.source_span_id": spanId(index),
    ...(isChanged ? { "reincarn8.replay.divergence": "input_mismatch" } : {}),
  });
  const answer = "Sorry about the lamp. Your 49.90 EUR are on their way back to your card.";
  const refund = { refund: "R-7731", status: "paid" };
  return run(
    traceId,
    start,
    {
      name: "sample-refund-agent",
      kind: "agent",
      input: { request: REQUEST },
      output: { answer },
      attributes: { ...replayed(0, "live"), "reincarn8.replay.source_trace_id": source, "reincarn8.replay.from_span_id": spanId(3) },
    },
    [
      // A served step used no tokens this time.
      ...REFUND_START.map(({ inputTokens: _in, outputTokens: _out, ...step }, index) => ({
        ...step,
        took: 1,
        attributes: replayed(index + 1, "cached"),
      })),
      { ...decide(`${RULE} ${FIX}`, "49.90", 948), attributes: replayed(3, "live", true) },
      {
        name: "issue_refund",
        kind: "tool",
        took: 640,
        input: { order: "A-1042", amount: "49.90" },
        output: refund,
        attributes: replayed(4, "live", true),
      },
      {
        name: "answer",
        kind: "llm",
        took: 980,
        input: [user(REQUEST), toolResult(refund)],
        output: assistant(answer),
        ...GPT,
        inputTokens: 610,
        outputTokens: 31,
        attributes: { "reincarn8.replay.mode": "live" },
      },
    ],
  );
}

/** Ends well, but searched for the same thing five times, each time with all that came before in the prompt. */
function loopingSearch(traceId: TraceId, start: number): SampleSpan[] {
  const question = "Which port does the staging database use?";
  const reply = assistant("I'll search the docs for the port of the staging database.");
  const nothing = { results: [] };
  const answer = "I could not find the port in the docs.";
  const messages: unknown[] = [user(question)];
  const steps: Step[] = [];
  for (let turn = 0; turn < 5; turn += 1) {
    steps.push(
      { name: "decide", kind: "llm", took: 1_200, input: [...messages], output: reply, ...HAIKU, inputTokens: 900 + turn * 450, outputTokens: 40 },
      { name: "search_docs", kind: "tool", took: 340, input: { query: "staging database port" }, output: nothing },
    );
    messages.push(reply, toolResult(nothing));
  }
  steps.push({ name: "answer", kind: "llm", took: 1_300, input: messages, output: assistant(answer), ...HAIKU, inputTokens: 3_150, outputTokens: 60 });
  return run(traceId, start, { name: "sample-looping-agent", kind: "agent", input: { question }, output: { answer } }, steps);
}

/** Many calls, to models of three providers: where the tokens and the money go. */
function longResearch(traceId: TraceId, start: number): SampleSpan[] {
  const topics = ["pricing", "support", "onboarding", "speed", "security"];
  const steps = topics.flatMap((topic, index): Step[] => {
    const notes = `Customers' notes about ${topic}: 40 of them, as recorded.`;
    const summary = `On ${topic}: most are content, and a third ask for clearer docs.`;
    return [
      { name: "find_notes", kind: "tool", took: 420, input: { topic }, output: { notes: 40, text: notes } },
      {
        name: "summarize",
        kind: "llm",
        took: 2_600,
        input: [system("Summarize the notes in one sentence."), user(notes)],
        output: assistant(summary),
        ...GPT,
        inputTokens: 5_200 + index * 640,
        outputTokens: 210,
      },
      {
        name: "check_summary",
        kind: "llm",
        took: 900,
        input: [system("Does the summary say what the notes say?"), user(notes), user(summary)],
        output: assistant("Yes."),
        ...GEMINI,
        inputTokens: 5_400 + index * 640,
        outputTokens: 4,
      },
    ];
  });
  const report = "Customers are content on the whole. What they ask for most, on every topic, is clearer docs.";
  steps.push({
    name: "write_report",
    kind: "llm",
    took: 4_800,
    input: [system("Write the report from the summaries."), ...topics.map((topic) => user(`On ${topic}: most are content, and a third ask for clearer docs.`))],
    output: assistant(report),
    ...HAIKU,
    inputTokens: 1_480,
    outputTokens: 620,
  });
  return run(traceId, start, { name: "sample-research-agent", kind: "agent", input: { task: "What do our customers ask for?" }, output: { report } }, steps);
}

/** The runs, as if they had ended in the half hour before `now`. */
export function sampleRuns(projectId: ProjectId, now: Date): SampleSpan[] {
  const [failed, replay, looping, long] = sampleTraceIds(projectId);
  const ago = (minutes: number) => now.getTime() - minutes * MINUTE;
  return [
    ...failedRefund(failed, ago(9)),
    ...replayedRefund(replay, ago(4), failed),
    ...loopingSearch(looping, ago(17)),
    ...longResearch(long, ago(28)),
  ];
}
