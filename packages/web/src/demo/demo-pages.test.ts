import { describe, expect, test } from "vitest";

import docsHtml from "../../docs.html?raw";
import indexHtml from "../../index.html?raw";
import landingHtml from "../../landing.html?raw";
import openHtml from "../../open.html?raw";
import setupHtml from "../../setup.html?raw";
import { traceSummary } from "../test/helpers";
import { OTHER_RUNS } from "./demo-about";
import { withoutHtmlFile } from "./demo-links";
import { demoPages, DOCS, DOCS_INDEX, LANDING_PAGE, OPEN_PAGE, renderDemoPage, SETUP_PAGE, type DemoPage } from "./demo-pages";
import { prerenderDoc, prerenderDocsIndex, prerenderLanding, prerenderOpen, prerenderSetup } from "./landing/prerender";

const SOURCE = "a".repeat(32);
const REPLAY = "b".repeat(32);
const OTHER = "c".repeat(32);
const NEW = "d".repeat(32);
const pages = demoPages({
  traces: [
    traceSummary({ traceId: REPLAY, name: "weather-agent", replayOf: { traceId: SOURCE, spanId: "a000000000000003" } }),
    traceSummary({ traceId: SOURCE, name: "weather-agent" }),
    traceSummary({ traceId: OTHER, name: OTHER_RUNS[0]?.name ?? "" }),
    traceSummary({ traceId: NEW, name: "a-new-run" }),
  ],
});
const at = (route: string) => pages.find((page) => page.route === route) as DemoPage;

describe("the demo's pages", () => {
  test("the list, every run, the comparison and the connect page have a file, which GitHub Pages serves at the address without .html", () => {
    expect(pages.map((page) => [page.route, page.file])).toEqual([
      // Two files: Pages may answer /traces with the file or with the folder.
      ["traces", "traces.html"],
      ["traces", "traces/index.html"],
      ...[REPLAY, SOURCE, OTHER, NEW].map((id) => [`traces/${id}`, `traces/${id}.html`]),
      ["diff", "diff.html"],
      ["connect", "connect.html"],
    ]);
  });

  test("the landing page is the site's first page, with a head of its own", () => {
    expect([LANDING_PAGE.route, LANDING_PAGE.file]).toEqual(["", "index.html"]);
    expect(pages.map((page) => page.title)).not.toContain(LANDING_PAGE.title);
    const html = renderDemoPage(prerenderLanding(landingHtml, "/reincarn8/"), LANDING_PAGE, "/reincarn8/");
    const page = new DOMParser().parseFromString(html, "text/html");
    expect(page.title).toBe(LANDING_PAGE.title);
    expect(page.querySelector('link[rel="canonical"]')?.getAttribute("href")).toBe(
      "https://harshdeepsingh888-ps.github.io/reincarn8/",
    );
    expect(page.querySelector('meta[property="og:image"]')?.getAttribute("content")).toBe(
      "https://harshdeepsingh888-ps.github.io/reincarn8/social-card.png",
    );
    expect(page.querySelectorAll("h1")).toHaveLength(1);
  });

  test("the setup page is served at /setup, with a head of its own", () => {
    expect([SETUP_PAGE.route, SETUP_PAGE.file]).toEqual(["setup", "setup.html"]);
    const html = renderDemoPage(prerenderSetup(setupHtml, "/reincarn8/"), SETUP_PAGE, "/reincarn8/");
    const page = new DOMParser().parseFromString(html, "text/html");
    expect(page.title).toBe(SETUP_PAGE.title);
    expect(page.querySelector('meta[property="og:url"]')?.getAttribute("content")).toBe(
      "https://harshdeepsingh888-ps.github.io/reincarn8/setup",
    );
    expect(page.querySelectorAll("h1")).toHaveLength(1);
  });

  test("the page that opens the app is served at /open, with a head of its own", () => {
    expect([OPEN_PAGE.route, OPEN_PAGE.file]).toEqual(["open", "open.html"]);
    const html = renderDemoPage(prerenderOpen(openHtml, "/reincarn8/"), OPEN_PAGE, "/reincarn8/");
    const page = new DOMParser().parseFromString(html, "text/html");
    expect(page.title).toBe(OPEN_PAGE.title);
    expect(page.querySelectorAll("h1")).toHaveLength(1);
  });

  test("the docs are at /docs, a page for each, with a head of its own", () => {
    expect(DOCS_INDEX.map((page) => [page.route, page.file])).toEqual([
      ["docs", "docs.html"],
      ["docs", "docs/index.html"],
    ]);
    expect(DOCS.map((page) => [page.route, page.file])).toContainEqual(["docs/replay", "docs/replay.html"]);
    for (const what of ["route", "title", "description"] as const) {
      expect(new Set(DOCS.map((page) => page[what])).size, what).toBe(DOCS.length);
    }
    const [replay] = DOCS;
    if (replay === undefined) throw new Error("the site has no docs");
    const html = renderDemoPage(
      prerenderDoc(docsHtml, "/reincarn8/", replay.doc, "# Replay\n\nText.\n\n## Limits\n"),
      replay,
      "/reincarn8/",
    );
    const page = new DOMParser().parseFromString(html, "text/html");
    expect(page.title).toBe("Replay from any step · Reincarn8 docs");
    expect(page.querySelector('meta[property="og:url"]')?.getAttribute("content")).toBe(
      "https://harshdeepsingh888-ps.github.io/reincarn8/docs/replay",
    );
    expect([...page.querySelectorAll("h1")].map((heading) => heading.textContent)).toEqual(["Replay"]);
    // The header alone is in the root that the page's script brings to life (the link preloads its picture).
    expect([...page.querySelectorAll("#root > :not(link)")].map((child) => child.tagName)).toEqual(["HEADER"]);
    expect(page.querySelector('nav a[aria-current="page"]')).not.toBeNull();
  });

  test("the list of docs links every one of them, and the setup page", () => {
    const page = new DOMParser().parseFromString(prerenderDocsIndex(docsHtml, "/reincarn8/"), "text/html");
    const links = [...page.querySelectorAll("main a")].map((link) => link.getAttribute("href"));
    expect(links).toEqual(["/reincarn8/setup", ...DOCS.map((doc) => `/reincarn8/${doc.route}`)]);
  });

  test("a run's page says what it shows, in the intro's words where it has some", () => {
    expect(at(`traces/${REPLAY}`)).toMatchObject({
      title: "weather-agent (replay) · Reincarn8",
      description: expect.stringMatching(/^A replay /) as string,
    });
    expect(at(`traces/${SOURCE}`).description).toMatch(/get_weather call timed out/);
    expect(at(`traces/${OTHER}`).description).toMatch(/^A run that fails\. book_table timed out/);
    expect(at(`traces/${NEW}`).description).toBe("A recorded run of an AI agent, step by step.");
  });

  test("the page's title, description and preview go into the built page, escaped, with whole addresses", () => {
    const page: DemoPage = { route: "traces/x", file: "traces/x.html", title: "a <b>", headline: 'say "hi" & go', description: "1 < 2" };
    const html = renderDemoPage(indexHtml, page, "/reincarn8/");
    const head = new DOMParser().parseFromString(html, "text/html").head;
    const content = (selector: string) => head.querySelector(selector)?.getAttribute("content");
    expect(head.querySelectorAll("title")).toHaveLength(1);
    expect(head.querySelector("title")?.textContent).toBe("a <b>");
    expect(content('meta[name="description"]')).toBe("1 < 2");
    expect(content('meta[property="og:title"]')).toBe('say "hi" & go');
    expect(content('meta[property="og:url"]')).toBe("https://harshdeepsingh888-ps.github.io/reincarn8/traces/x");
    expect(content('meta[property="og:image"]')).toBe("https://harshdeepsingh888-ps.github.io/reincarn8/social-card.png");
    expect(content('meta[name="twitter:card"]')).toBe("summary_large_image");
    expect(head.querySelector('link[rel="canonical"]')?.getAttribute("href")).toBe(
      "https://harshdeepsingh888-ps.github.io/reincarn8/traces/x",
    );
    expect(html).toContain('<div id="root"></div>');
    expect(() => renderDemoPage("<html></html>", page, "/")).toThrow(/exactly one <title>/);
  });

  test("an address that names a page's file is the page's", () => {
    expect(withoutHtmlFile(`/reincarn8/traces/${SOURCE}.html`)).toBe(`/reincarn8/traces/${SOURCE}`);
    for (const file of ["/reincarn8/traces.html", "/reincarn8/traces/index.html", "/reincarn8/traces/", "/reincarn8/traces"]) {
      expect(withoutHtmlFile(file), file).toBe("/reincarn8/traces");
    }
    expect(withoutHtmlFile("/reincarn8/diff")).toBe("/reincarn8/diff");
  });
});
