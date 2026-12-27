import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createMask, wrapGenAI, wrapOpenAI, type Mask } from "../src/index";
import { serializePayload } from "../src/serialize";
import { cassetteTest, outputEquals } from "../src/testing";
import type { Reincarn8Options } from "../src/types";
import { createFakeOpenAI, FakeStream } from "./helpers/fake-llm";
import { createTestTrace, only } from "./helpers/test-trace";

/** fixtures/contract/mask-cases.json: python/tests/test_mask.py runs the same cases through create_mask. */
const FIXTURE = path.join(__dirname, "..", "..", "..", "fixtures", "contract", "mask-cases.json");

interface MaskCase {
  name: string;
  text: string | string[];
  masked: string;
  path?: string[];
  options?: { secrets?: boolean; cardNumbers?: boolean; emails?: boolean; keys?: string[]; patterns?: string[] };
}

const { cases } = JSON.parse(readFileSync(FIXTURE, "utf8")) as { cases: MaskCase[] };

for (const { name, text, masked, path: names = [], options: { patterns, ...options } = {} } of cases) {
  test(`createMask: ${name}`, () => {
    const mask = createMask({ ...options, ...(patterns && { patterns: patterns.map((source) => new RegExp(source)) }) });
    const result = mask(Array.isArray(text) ? text.join("") : text, names);
    assert.equal(result, masked);
    assert.equal(mask(result, names), masked, "masking twice");
  });
}

test("createMask takes time in proportion to a text's length, whatever it repeats", () => {
  const mask = createMask({ emails: true, keys: ["ssn"] });
  const size = 200_000;
  for (const unit of ["a", "4", "\\", "sk-", "eyJ", "a@", "a.a@a.", "a://b:", "password ", 'password="', "Bearer ", "-----BEGIN PRIVATE KEY-----", "[", "@"]) {
    const started = performance.now();
    mask(unit.repeat(size / unit.length), []);
    const took = performance.now() - started;
    assert.ok(took < 2_000, `${JSON.stringify(unit)} repeated took ${Math.round(took)} ms`);
  }
});

test("JSON nested too deep to walk is masked as text", () => {
  const depth = 200_000;
  const result = createMask()(`${"[".repeat(depth)}"password=abc"${"]".repeat(depth)}`, []);
  assert.ok(result.includes("password=[masked]") && !result.includes("abc"));
});

const SECRET = "s3cret-value";
const hide: Mask = (text) => text.replaceAll(SECRET, "***");

test("inputs, outputs, attributes and errors are masked, and what the code gets is not", async () => {
  const trace = createTestTrace({ mask: hide });
  let got: unknown;
  const input = { note: `a ${SECRET}`, list: [SECRET], [`key ${SECRET}`]: 1, when: new Date(0), big: 5n };
  const returned = await trace.at.span("tool", { kind: "tool", input, attributes: { user: SECRET } }, (span) => {
    got = input.note;
    span.setAttributes({ later: { deep: SECRET } });
    return `out ${SECRET}`;
  });
  assert.equal(got, `a ${SECRET}`);
  assert.equal(returned, `out ${SECRET}`);
  const failed = trace.at.span("fails", () => {
    throw new Error(`no such user: ${SECRET}`);
  });
  await assert.rejects(failed, new RegExp(SECRET));

  const spans = await trace.sent();
  const tool = only(spans, "tool");
  assert.deepEqual(tool.input, { note: "a ***", list: ["***"], "key ***": 1, when: "1970-01-01T00:00:00.000Z", big: "5" });
  assert.equal(tool.output, "out ***");
  assert.equal(tool.attributes?.user, "***");
  assert.deepEqual(tool.attributes?.later, { deep: "***" });
  const { error } = only(spans, "fails");
  assert.equal(error?.message, "no such user: ***");
  assert.match(error?.stack ?? "", /no such user: \*\*\*/);
  assert.ok(!JSON.stringify(spans).includes(SECRET));
  assert.deepEqual(trace.problems, []);
});

test("the mask is given the property names that lead to a text, a number as text, and unusual keys", () => {
  const calls: Array<[string, readonly string[]]> = [];
  const mask: Mask = (text, names) => {
    calls.push([text, [...names]]);
    return text === "7" ? "seven" : text;
  };
  const value = { a: [{ b: "x" }], n: 7, m: 1.5, ok: true, none: null, "bob@example.com": "y" };
  assert.deepEqual(serializePayload(value, 10_000, mask)?.value, { ...value, n: "seven" });
  assert.deepEqual(calls, [
    ["x", ["a", "b"]],
    ["7", ["n"]],
    ["1.5", ["m"]],
    ["y", ["bob@example.com"]],
    ["bob@example.com", []],
  ]);
});

test("a secret used as an object's key is hidden", () => {
  const key = ["sk", "-proj-abc123def456ghi789"].join("");
  const value = { [key]: 1, model: "m", "gen_ai.usage.input_tokens": 2, "claude-sonnet-4-5-20250929": 3 };
  const masked = serializePayload(value, 10_000, createMask())?.value;
  assert.deepEqual(masked, { "[masked]": 1, model: "m", "gen_ai.usage.input_tokens": 2, "claude-sonnet-4-5-20250929": 3 });
});

test("keys masked to the same text are all kept", () => {
  const value = { "a@example.com": 1, "b@example.com": 2, "c@example.com": 3 };
  assert.deepEqual(serializePayload(value, 10_000, createMask({ emails: true }))?.value, {
    "[masked email]": 1,
    "[masked email] (2)": 2,
    "[masked email] (3)": 3,
  });
});

test("a secret at the place where a value is cut is hidden whole, and the hash is of the masked value", () => {
  for (let before = 900; before <= 1100; before += 1) {
    const text = `${"x".repeat(before)}${SECRET}${"y".repeat(2000)}`;
    const payload = serializePayload(text, 1024, hide);
    assert.equal(payload?.truncated, true);
    assert.ok(!JSON.stringify(payload?.value).includes(SECRET.slice(0, 4)), `cut after ${before}`);
    assert.deepEqual(payload?.value, serializePayload(hide(text, []), 1024)?.value);
  }
});

test("a mask that fails hides the text, is reported, and does not reach the code", async () => {
  const failing: unknown[] = [
    () => {
      throw new Error("bug");
    },
    () => undefined,
    async () => {
      throw new Error("later");
    },
  ];
  for (const mask of failing) {
    const trace = createTestTrace({ mask: mask as Mask });
    assert.equal(await trace.at.span("tool", { input: { q: SECRET } }, () => SECRET), SECRET);
    const [span] = await trace.sent();
    assert.deepEqual([span?.input, span?.output], [{ q: "[mask failed]" }, "[mask failed]"]);
    assert.deepEqual([...new Set(trace.problems.map((problem) => problem.type))], ["mask_failed"]);
  }
});

test("a mask option that is not a function hides every text, and says so", async () => {
  const trace = createTestTrace({ mask: true } as unknown as Partial<Reincarn8Options>);
  await trace.at.span("tool", { input: { q: SECRET } }, () => SECRET);
  const [span] = await trace.sent();
  assert.deepEqual([span?.input, span?.output], [{ q: "[mask failed]" }, "[mask failed]"]);
  assert.deepEqual(trace.problems.map((problem) => problem.type), ["invalid_option"]);
});

test("a masked recording replays: the model and the tools before the step are not called", async () => {
  const { at } = createTestTrace({ mask: createMask({ emails: true }) });
  const replies = [
    { id: "1", object: "chat.completion", created: 1, model: "gpt", choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "login", arguments: '{ "user": "bob@example.com", "password": "hunter2" }' } }] } }] },
    { id: "2", object: "chat.completion", created: 2, model: "gpt", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Hello bob@example.com" } }] },
  ];
  const { client, completions } = createFakeOpenAI(({ messages }) => replies[(messages as unknown[]).length === 1 ? 0 : 1]);
  const openai = wrapOpenAI(client, { reincarn8: at });
  const logins: unknown[] = [];
  const login = at.wrap((args: { user: string; password: string }) => {
    logins.push(args);
    return { ok: true, user: args.user };
  }, { name: "login", kind: "tool" });
  const agent = () => at.trace("agent", async () => {
    const messages: unknown[] = [{ role: "user", content: "log in bob@example.com" }];
    for (;;) {
      const reply = (await openai.chat.completions.create({ model: "gpt", messages } as never)) as { choices: Array<{ message: { content: string | null; tool_calls?: Array<{ id: string; function: { arguments: string } }> } }> };
      const message = reply.choices[0]?.message;
      const call = message?.tool_calls?.[0];
      if (call === undefined) {
        return message?.content;
      }
      messages.push(message, { role: "tool", tool_call_id: call.id, content: JSON.stringify(login(JSON.parse(call.function.arguments))) });
    }
  });

  const recorded = await at.record(agent);
  assert.deepEqual(recorded.outcome, { ok: true, value: "Hello bob@example.com" });
  assert.deepEqual(logins, [{ user: "bob@example.com", password: "hunter2" }]);
  const text = JSON.stringify(recorded.cassette);
  assert.ok(!text.includes("bob@") && !text.includes("hunter2"), text);

  const before = completions.calls.length;
  const replayed = await at.replay({ cassette: recorded.cassette }, agent);
  assert.deepEqual(replayed.divergences, []);
  assert.deepEqual(replayed.outcome, { ok: true, value: "Hello [masked email]" });
  assert.equal(completions.calls.length, before);
  assert.equal(logins.length, 1);
});

test("a secret split over a stream's chunks is hidden, for OpenAI and for Gemini", async () => {
  const trace = createTestTrace({ mask: hide });
  const halves = [`it is ${SECRET.slice(0, 5)}`, `${SECRET.slice(5)}, ok`];
  const { client } = createFakeOpenAI(
    () => new FakeStream(halves.map((content) => ({ id: "1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] }))),
  );
  const openai = wrapOpenAI(client, { reincarn8: trace.at });
  for await (const _ of (await openai.chat.completions.create({ model: "gpt", messages: [], stream: true } as never)) as unknown as AsyncIterable<unknown>);

  const gemini = wrapGenAI(
    {
      models: {
        generateContent: async (_params: { model: string; contents: unknown }) => ({}),
        generateContentStream: async (_params: { model: string; contents: unknown }) =>
          (async function* () {
            yield* halves.map((text) => ({ candidates: [{ index: 0, content: { role: "model", parts: [{ text }] } }] }));
          })(),
      },
    },
    { reincarn8: trace.at },
  );
  const seen: unknown[] = [];
  for await (const chunk of await gemini.models.generateContentStream({ model: "gemini", contents: "hi" })) {
    seen.push(chunk);
  }
  assert.equal(seen.length, 2);

  const spans = await trace.sent();
  assert.equal(spans.length, 2);
  const text = JSON.stringify(spans);
  assert.ok(!text.includes(SECRET.slice(0, 5)) && !text.includes(SECRET.slice(5)), text);
  assert.equal(text.split("it is ***, ok").length - 1, 2, "both outputs");
  const chunks = spans[1]?.attributes?.["reincarn8.genai.chunks"] as Array<{ candidates: Array<{ content: { parts: Array<{ text: string }> } }> }>;
  const texts = chunks.map((chunk) => chunk.candidates[0]?.content.parts[0]?.text ?? "");
  assert.deepEqual([texts.length, texts.join("")], [2, "it is ***, ok"]);
});

test("a cassette test compares masked with masked", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "r8-mask-"));
  try {
    const { at } = createTestTrace({ mask: hide });
    const options = {
      cassette: path.join(dir, "run.cassette.json"),
      reincarn8: at,
      run: () => at.trace("agent", () => `made for ${SECRET}`),
      expect: [outputEquals("made for ***")],
      compareOutput: true,
    };
    assert.deepEqual(await cassetteTest({ ...options, record: "missing" }), { value: `made for ${SECRET}`, recorded: true });
    assert.ok(!readFileSync(options.cassette, "utf8").includes(SECRET));
    assert.equal((await cassetteTest({ ...options, record: "none" })).recorded, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
