/**
 * The demo's synthetic runs, as POST /v1/spans takes them: the recorder
 * (scripts/record-demo.ts) posts them beside the example agent's real run
 * and its replay. Every time is an offset from one start, so a new deploy
 * does not change them.
 */
export interface DemoSpan {
  traceId: string;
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
}

type Step = Omit<DemoSpan, "traceId" | "spanId" | "parentSpanId" | "startTime" | "endTime" | "sequence" | "status"> & {
  /** Milliseconds from the run's start. */
  from: number;
  to: number;
};

const MINUTE = 60_000;

/**
 * When the runs start, after the oldest one. The example agent's real runs
 * are recorded ten minutes in; the last two come after them, so the runs
 * the demo had first keep their ids, which are given oldest first, and
 * links to them still work.
 */
export const REAL_RUNS_AT = 10 * MINUTE;
const LOOPING_AT = 14 * MINUTE;
const FAILED_AT = 18 * MINUTE;

/**
 * A run's spans: its root, then `steps`, all under it. They are given in the
 * order they started, which their sequence numbers record: without those a
 * run cannot be replayed or made a test.
 */
function run(traceId: string, start: number, root: Step, steps: Step[]): DemoSpan[] {
  // Unique across the runs, not only in one: the recorder renumbers spans by id.
  const id = (index: number) => traceId.slice(-4) + (index + 1).toString(16).padStart(12, "0");
  return [root, ...steps].map(({ from, to, ...step }, index) => ({
    traceId,
    spanId: id(index),
    ...(index === 0 ? {} : { parentSpanId: id(0) }),
    status: step.error === undefined ? "ok" : "error",
    startTime: new Date(start + from).toISOString(),
    endTime: new Date(start + to).toISOString(),
    sequence: index + 1,
    ...step,
  }));
}

const user = (content: string) => ({ role: "user", content });
const assistant = (content: string) => ({ role: "assistant", content });

/** Many LLM calls: priced models from the server's table, and one it has no price for. */
function researchRun(start: number): DemoSpan[] {
  // Each step has its own prompt, as a real agent's would: the same prompt
  // three times in a row reads as a loop.
  const calls = [
    {
      name: "plan",
      model: "claude-sonnet-5-5",
      provider: "anthropic",
      inputTokens: 2400,
      outputTokens: 320,
      prompt: (note: number) => `Plan the summary of note ${note}.`,
      answer: (note: number) => `Note ${note}: three points, then a one-line verdict.`,
    },
    {
      name: "summarize",
      model: "gpt-5.4-mini",
      provider: "openai",
      inputTokens: 5200,
      outputTokens: 610,
      prompt: (note: number) => `Summarize note ${note}.`,
      answer: (note: number) => `Note ${note}: a short synthetic summary.`,
    },
    {
      name: "check",
      model: "gemini-3.5-flash-lite",
      provider: "gemini",
      inputTokens: 1800,
      outputTokens: 90,
      prompt: (note: number) => `Check the summary of note ${note}.`,
      answer: () => "Consistent with the note.",
    },
  ];
  const steps: Step[] = [];
  for (let note = 0; note < 9; note += 1) {
    const offset = 1_000 + note * 10_000;
    steps.push({
      name: "search_notes",
      kind: "tool",
      from: offset,
      to: offset + 400,
      input: { query: `note ${note + 1}` },
      output: { matches: 3 },
    });
    calls.forEach((call, index) => {
      const begin = offset + 500 + index * 3_000;
      steps.push({
        name: call.name,
        kind: "llm",
        from: begin,
        to: begin + 2_500,
        input: [user(call.prompt(note + 1))],
        output: [assistant(call.answer(note + 1))],
        model: call.model,
        provider: call.provider,
        inputTokens: call.inputTokens + note * 100,
        outputTokens: call.outputTokens,
      });
    });
  }
  steps.push({
    name: "classify",
    kind: "llm",
    from: 91_000,
    to: 95_000,
    input: [user("Which theme does each note belong to?")],
    output: [assistant("Notes 1-3: cost; 4-6: speed; 7-9: quality.")],
    model: "demo-model-1",
    provider: "acme",
    inputTokens: 3000,
    outputTokens: 120,
  });
  return run(
    "c0570000000000000000000000000001",
    start,
    {
      name: "demo-research-agent",
      kind: "agent",
      from: 0,
      to: 96_000,
      input: { task: "Summarize the attached notes" },
      output: { summary: "Three themes run through the notes: (synthetic demo text)." },
    },
    steps,
  );
}

/**
 * A run that ends OK but went in circles: the same search five times, each
 * with nothing found, which the server flags as a repeated tool call. Each
 * turn sends the model all the turns before it, so the loop costs more and more.
 */
function loopingRun(start: number): DemoSpan[] {
  const question = "Which port does the staging database use?";
  const model = { model: "claude-haiku-5-5", provider: "anthropic" };
  const messages = [user(question)];
  const steps: Step[] = [];
  const turns = 5;
  for (let turn = 0; turn < turns; turn += 1) {
    const offset = 50 + turn * 1_600;
    const reply = assistant("I'll search the docs for the staging database port.");
    steps.push({
      name: "decide",
      kind: "llm",
      from: offset,
      to: offset + 1_200,
      input: [...messages],
      output: [reply],
      ...model,
      inputTokens: 900 + turn * 450,
      outputTokens: 40,
    });
    steps.push({
      name: "search_docs",
      kind: "tool",
      from: offset + 1_220,
      to: offset + 1_560,
      input: { query: "staging database port" },
      output: { results: [] },
    });
    messages.push(reply, { role: "tool", content: "No results." });
  }
  const answer = "I could not find the port in the docs.";
  const last = 50 + turns * 1_600;
  steps.push({
    name: "answer",
    kind: "llm",
    from: last,
    to: last + 1_300,
    input: [...messages],
    output: [assistant(answer)],
    ...model,
    inputTokens: 900 + turns * 450,
    outputTokens: 60,
  });
  return run(
    "c0570000000000000000000000000002",
    start,
    { name: "demo-looping-agent", kind: "agent", from: 0, to: last + 1_350, input: { question }, output: { answer } },
    steps,
  );
}

/** A run that fails: its last step times out three times, and the agent gives up. */
function failedRun(start: number): DemoSpan[] {
  const task = "Book a table for two in Oslo, tonight at 19:00.";
  const found = "Free at 19:00: Demo Bistro, table 12; Sample Grill, table 4.";
  const model = { model: "gpt-5.4-mini", provider: "openai" };
  const attempt = (from: number): Step => ({
    name: "book_table",
    kind: "tool",
    from,
    to: from + 4_000,
    input: { restaurant: "Demo Bistro", table: 12, time: "19:00", people: 2 },
    error: { type: "BookingTimeoutError", message: "the booking service did not answer within 4 s" },
  });
  return run(
    "c0570000000000000000000000000003",
    start,
    {
      name: "demo-failed-booking",
      kind: "agent",
      from: 0,
      to: 17_600,
      input: { task },
      error: { type: "BookingFailedError", message: "gave up on Demo Bistro after 3 tries: the booking service timed out" },
    },
    [
      {
        name: "plan",
        kind: "llm",
        from: 40,
        to: 1_340,
        input: [user(task)],
        output: [assistant("I'll look for a free table, then book it.")],
        ...model,
        inputTokens: 640,
        outputTokens: 45,
      },
      {
        name: "find_tables",
        kind: "tool",
        from: 1_360,
        to: 1_900,
        input: { city: "Oslo", time: "19:00", people: 2 },
        output: found,
      },
      {
        name: "choose",
        kind: "llm",
        from: 1_920,
        to: 3_020,
        input: [user(task), assistant("I'll look for a free table, then book it."), { role: "tool", content: found }],
        output: [assistant("Demo Bistro, table 12. Booking it now.")],
        ...model,
        inputTokens: 760,
        outputTokens: 35,
      },
      // Each try starts a longer pause after the one before it. Nothing
      // follows the last: a later step would mean the run recovered from it.
      attempt(3_050),
      attempt(8_050),
      attempt(13_550),
    ],
  );
}

/** The synthetic runs' spans, the oldest run starting at `start` (milliseconds since 1970). */
export function syntheticRuns(start: number): DemoSpan[] {
  return [...researchRun(start), ...loopingRun(start + LOOPING_AT), ...failedRun(start + FAILED_AT)];
}

/** What is said about some of the runs, by name, as POST /v1/traces/:id/scores takes it: neither of them failed. */
export const DEMO_SCORES: ReadonlyArray<{ run: string; score: { name: string; good: boolean; value?: number; note?: string } }> = [
  { run: "demo-looping-agent", score: { name: "review", good: false, note: "Searched for the same thing five times, and never found the port." } },
  { run: "demo-looping-agent", score: { name: "answers-the-question", good: false, value: 0.1, note: "The answer says that it was not found." } },
  { run: "demo-research-agent", score: { name: "cites-every-note", good: true, value: 1 } },
];

/** Every run in the demo, newest first: what the recorder must find, and the list shows. */
export const DEMO_RUNS = [
  "demo-failed-booking",
  "demo-looping-agent",
  // The example agent's replay, then its run.
  "weather-agent",
  "weather-agent",
  "demo-research-agent",
] as const;
