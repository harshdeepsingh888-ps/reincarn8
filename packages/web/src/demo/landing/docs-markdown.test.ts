import { describe, expect, test } from "vitest";

import { REPO_URL } from "../../lib/repo";
import { DOC_PAGES } from "../docs-list";
import { renderDoc, siteLink } from "./docs-markdown";

const BASE = "/reincarn8/";
const files = import.meta.glob<string>(
  [
    "../../../../../docs/*.md",
    "../../../../../packages/*/README.md",
    "../../../../../python/README.md",
    "../../../../../actions/*/README.md",
  ],
  { query: "?raw", import: "default", eager: true },
);
/** The files' Markdown, by their path from the repository's root. */
const markdown = new Map(
  Object.entries(files).map(([file, text]) => [
    new URL(file, "http://repo/packages/web/src/demo/landing/").pathname.slice(1),
    text,
  ]),
);

const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");
const site = new Map(
  DOC_PAGES.map((page) => {
    const text = markdown.get(page.file);
    if (text === undefined) throw new Error(`no ${page.file}`);
    const doc = renderDoc(text, page.file, BASE);
    return [`${BASE}docs/${page.slug}`, { page, doc, body: parse(doc.html).body }];
  }),
);

describe("the repository's docs on the site", () => {
  test("are all of docs/, but for what is about working on Reincarn8 itself", () => {
    const left = [...markdown.keys()]
      .filter((file) => file.startsWith("docs/"))
      .filter((file) => DOC_PAGES.every((page) => page.file !== file));
    expect(left.sort()).toEqual(["docs/RELEASING.md", "docs/VISION.md"]);
  });

  test.each([...site])("%s has a title, an id for each section, and links that lead somewhere", (address, { page, doc, body }) => {
    expect(doc.title).not.toBe("");
    expect(body.querySelector("h1")).toBeNull();
    const ids = [...body.querySelectorAll("[id]")].map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(doc.sections.map(({ id }) => id)));

    for (const link of body.querySelectorAll("a")) {
      const href = link.getAttribute("href") ?? "";
      if (/^https?:/.test(href)) {
        // Only the source is on GitHub: no page of the docs, nor the README.
        const file = href.startsWith(`${REPO_URL}/blob/`) ? href.replace(/^.*\/blob\/[^/]+\//, "").replace(/#.*/, "") : "";
        expect(DOC_PAGES.some((other) => other.file === file) || file === "README.md", `${page.file}: ${href}`).toBe(false);
        continue;
      }
      const [path = "", section] = href.split("#");
      if (path === BASE || path === `${BASE}setup`) continue;
      const target = site.get(path === "" ? address : path);
      expect(target, `${page.file}: ${href}`).toBeDefined();
      if (section !== undefined) {
        expect(target?.body.querySelector(`[id="${section}"]`), `${page.file}: ${href}`).not.toBeNull();
      }
    }
  });
});

describe("a link of a file", () => {
  test.each([
    ["TESTING.md#record-modes", "docs/REPLAY.md", "/reincarn8/docs/testing#record-modes"],
    ["../python/README.md#replay", "docs/REPLAY.md", "/reincarn8/docs/python#replay"],
    ["../actions/replay-tests", "docs/TESTING.md", "/reincarn8/docs/github-action"],
    [`${REPO_URL}/blob/master/docs/COSTS.md#limits`, "python/README.md", "/reincarn8/docs/costs#limits"],
    [`${REPO_URL}#quickstart-the-first-10-minutes`, "python/README.md", "/reincarn8/setup"],
    ["../README.md#quickstart-the-first-10-minutes", "docs/OTLP.md", "/reincarn8/setup"],
    [REPO_URL, "packages/cli/README.md", "/reincarn8/"],
    [`${REPO_URL}/releases`, "packages/cli/README.md", `${REPO_URL}/releases`],
    ["#concepts", "docs/REPLAY.md", "#concepts"],
    ["../Dockerfile", "docs/SELF_HOSTING.md", `${REPO_URL}/blob/master/Dockerfile`],
    ["https://mastra.ai", "docs/MASTRA.md", "https://mastra.ai"],
  ])("%s in %s goes to %s", (href, from, to) => {
    expect(siteLink(href, from, BASE).href).toBe(to);
  });
});

describe("the Markdown", () => {
  const body = (text: string) => parse(renderDoc(text, "docs/REPLAY.md", BASE).html).body;

  test("code in a language has its name and a Copy key; what a program prints has neither", () => {
    const page = body('```ts\nconst a = "<b>";\n```\n\n```text\n1 passed\n```\n');
    const sample = page.querySelector(".code");
    expect(sample?.querySelector(".where > span")?.textContent).toBe("TypeScript");
    expect(sample?.querySelector("pre")?.textContent).toBe('const a = "<b>";');
    expect(page.querySelectorAll("button[data-copy]")).toHaveLength(1);
    expect(page.querySelector("pre.prints")?.textContent).toBe("1 passed");
  });

  test("a page that the docs call by its file's name has the name the site gives it", () => {
    const links = body("See [TESTING.md](TESTING.md#record-modes), [`docs/COSTS.md`](COSTS.md), [the API](INGESTION_API.md) and [VISION.md](VISION.md).");
    expect([...links.querySelectorAll("a")].map((link) => link.textContent)).toEqual([
      "Runs as tests",
      "Estimated costs",
      "the API",
      "VISION.md",
    ]);
  });

  test("a long name can break, and still reads and copies as it is", () => {
    const code = body("`r8.wrapAnthropic(client)`, `a <b> c` and `/v1/spans`").querySelectorAll("code");
    expect([...code].map((element) => element.textContent)).toEqual(["r8.wrapAnthropic(client)", "a <b> c", "/v1/spans"]);
    expect(code[0]?.innerHTML).toBe("r8.<wbr>wrap<wbr>Anthropic(<wbr>client)");
    expect(code[2]?.innerHTML).toBe("/v1/<wbr>spans");
  });

  test("two headings of one name get GitHub's two anchors, and only the first level-1 heading is the title", () => {
    const doc = renderDoc("# The `r8` page\n\n## Set up\n\n## Set up\n\n### More\n", "docs/REPLAY.md", BASE);
    expect(doc.title).toBe("The r8 page");
    expect(doc.sections).toEqual([
      { id: "set-up", title: "Set up" },
      { id: "set-up-1", title: "Set up" },
    ]);
  });

  test("what looks like HTML is shown, not run", () => {
    const page = body('blocked: <reason>\n\n<script>alert(1)</script>\n\n<img src="x" onerror="alert(1)">\n');
    expect(page.querySelector("script, img, reason")).toBeNull();
    expect(page.textContent).toContain("blocked: <reason>");
  });
});
