import { describe, expect, test } from "vitest";

import otlp from "../../../../docs/OTLP.md?raw";
import replay from "../../../../docs/REPLAY.md?raw";
import testing from "../../../../docs/TESTING.md?raw";
import pythonReadme from "../../../../python/README.md?raw";
import readme from "../../../../README.md?raw";
import { CAPTURING_CONTENT_DOCS } from "../components/SpanPanel";
import { QUICK_START_URL } from "../demo/demo-links";
import { EXAMPLE_URL } from "../demo/landing/Landing";
import { docUrl, DOCS_REF, REPO_URL } from "./repo";

/** The anchor GitHub gives each heading of a Markdown page. */
function anchors(markdown: string): string[] {
  return markdown
    .split(/\r?\n/)
    .flatMap((line) => /^#{1,6} (.+)$/.exec(line)?.[1] ?? [])
    .map((heading) =>
      heading
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .replace(/\s/g, "-"),
    );
}

describe("the viewer's links to the docs", () => {
  test.each([
    { url: QUICK_START_URL, page: REPO_URL, markdown: readme },
    { url: EXAMPLE_URL, page: `${REPO_URL}/blob/${DOCS_REF}/python/README.md`, markdown: pythonReadme },
    { url: CAPTURING_CONTENT_DOCS, page: `${REPO_URL}/blob/${DOCS_REF}/docs/OTLP.md`, markdown: otlp },
    {
      url: docUrl("REPLAY.md", "what-can-be-replayed"),
      page: `${REPO_URL}/blob/${DOCS_REF}/docs/REPLAY.md`,
      markdown: replay,
    },
  ])("$url is a section of its page", ({ url, page, markdown }) => {
    const [before, anchor] = url.split("#");
    expect(before).toBe(page);
    expect(anchors(markdown)).toContain(anchor);
  });

  test.each([
    { file: "REPLAY.md", markdown: replay },
    { file: "TESTING.md", markdown: testing },
  ])("docs/$file is linked on GitHub, on master", ({ file, markdown }) => {
    expect(docUrl(file)).toBe(`${REPO_URL}/blob/${DOCS_REF}/docs/${file}`);
    expect(anchors(markdown).length).toBeGreaterThan(0);
  });
});
