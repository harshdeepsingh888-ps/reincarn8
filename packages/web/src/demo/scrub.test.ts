import { describe, expect, it } from "vitest";

import { scrubFindings } from "./scrub";

describe("the demo's scrub", () => {
  it("finds keys, local paths, other hosts and emails", () => {
    const kinds = (text: string, hosts: string[] = []) => scrubFindings(text, hosts).map((finding) => finding.kind);

    expect(kinds('{"key":"at_live_0123456789abcdefghij"}')).toEqual(["API key"]);
    expect(kinds("sk-proj-0123456789abcdefghij")).toEqual(["API key"]);
    expect(kinds("Authorization: Bearer abcdefghij0123456789")).toEqual(["API key"]);
    expect(kinds('"stack":"at run (C:\\\\Users\\\\me\\\\agent.ts:4:2)"')).toEqual(["Windows path"]);
    expect(kinds("at run (D:/Dev/agent.ts:4:2)")).toEqual(["Windows path"]);
    expect(kinds("at run (/home/runner/work/agent.ts:4:2)")).toEqual(["home path"]);
    expect(kinds("at run (/Users/me/agent.ts:4:2)")).toEqual(["home path"]);
    expect(kinds("write to someone@example.org")).toEqual(["email"]);
    expect(kinds("see https://internal.example.net/x")).toEqual(["host"]);
  });

  it("lets through what the demo may show", () => {
    expect(
      scrubFindings(
        [
          '{"traceId":"4bf92f3577b34da6a3ce929d0e0e4736","stack":"at run (/reincarn8/examples/basic-agent/src/agent.ts:4:2)"}',
          "http://localhost:4000/v1/traces and http://127.0.0.1:4000",
          "https://platform.claude.com/docs/en/about-claude/pricing",
          "react@19.2.7, node:internal/process, 2026-03-02T09:00:00.000Z, 12:30",
          "the weather API timed out: retry at 10:00",
        ].join("\n"),
        ["platform.claude.com"],
      ),
    ).toEqual([]);
  });
});
