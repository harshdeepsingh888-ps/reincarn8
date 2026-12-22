import assert from "node:assert/strict";
import test from "node:test";

import { createReincarn8, type CassetteSpan } from "@reincarn8/sdk";

import { loadRecordedRun, recordedMessages, runCiDoctor } from "../src/claude-agent";

test("the recorded Claude Agent SDK run becomes the trace a live one would", async () => {
  const r8 = createReincarn8({ apiKey: "", logger: () => {} }); // r8.record needs no server or key.
  const run = loadRecordedRun();
  const recorded = await r8.record(() => runCiDoctor(r8, run, 0));
  assert.ok(recorded.outcome.ok);
  assert.match(recorded.outcome.value.answer ?? "", /imports 'foo'/);

  const spans = [...recorded.cassette.spans].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
  const byId = new Map(spans.map((span) => [span.spanId, span]));
  const parentName = (span: CassetteSpan) => (span.parentSpanId ? byId.get(span.parentSpanId)?.name : undefined);
  assert.deepEqual(
    spans.map((span) => [span.kind, span.name, parentName(span) ?? null]),
    [
      ["agent", "ci-doctor", null],
      ["agent", "claude-agent", "ci-doctor"],
      ["llm", "chat claude-opus-5-5", "claude-agent"],
      ["tool", "Read", "claude-agent"],
      ["llm", "chat claude-opus-5-5", "claude-agent"],
      ["tool", "Agent", "claude-agent"],
      ["llm", "chat claude-opus-5-5", "Agent"],
      ["tool", "Grep", "Agent"],
      ["llm", "chat claude-opus-5-5", "claude-agent"],
    ],
  );
  const grep = spans.find((span) => span.name === "Grep");
  assert.equal(grep?.status, "error");
  assert.equal(grep?.output, "Path does not exist: /repo/lib"); // What the model was shown.
  const agent = spans.find((span) => span.name === "claude-agent");
  assert.equal(agent?.status, "ok");
  assert.equal((agent?.attributes as Record<string, unknown>)["claude_agent.total_cost_usd"], 0.1234);
  const firstCall = spans.find((span) => span.kind === "llm");
  // Two frames of one message, merged into one call.
  const blocks = (firstCall?.output as { content: Array<{ type: string }> }).content;
  assert.deepEqual(blocks.map((block) => block.type), ["text", "tool_use"]);
});

test("the recorded messages come out in order, untouched", async () => {
  const run = loadRecordedRun();
  const out: unknown[] = [];
  for await (const message of recordedMessages(run, 0)) {
    out.push(message);
  }
  assert.deepEqual(out, run.messages.map((entry) => entry.message));
});
