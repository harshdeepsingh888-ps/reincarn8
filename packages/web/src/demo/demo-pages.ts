import type { TraceSummary } from "../api/types";
import { pageTitle, tracePageName } from "../lib/page-title";
import { OTHER_RUNS, WHAT_IT_DOES } from "./demo-about";
import type { DemoData } from "./demo-data";
import { DOC_PAGES, type DocPage } from "./docs-list";

/*
 * The demo's pages as files (scripts/finish-demo.ts writes them). GitHub
 * Pages answers /traces/<id> with traces/<id>.html, so a deep link gets a
 * 200 and its own title and preview; with 404.html alone it got the app, but
 * a 404. Each file but the first page's is the built index.html with another
 * head: the app routes itself by the address. The first page is the landing
 * page, /setup the setup page, /open the way to the hosted app, and /docs and
 * what is under it the docs (all in src/demo/landing/): none is part of the app.
 */

/** Where the demo is served; previews need whole addresses. */
export const DEMO_ORIGIN = "https://harshdeepsingh888-ps.github.io";

/** The preview's picture, next to the page: 1200 by 630 pixels. */
export const SOCIAL_CARD = {
  file: "social-card.png",
  width: 1200,
  height: 630,
  alt: "Reincarn8: an agent's run with a failed get_weather call, and its replay from that call, which succeeds.",
} as const;

export interface DemoPage {
  /** Its address under the demo's base, with no leading slash; "" for the first page. */
  route: string;
  /** The file that answers it. */
  file: string;
  /** The tab's title, as the app sets it. */
  title: string;
  /** The title of a link's preview. */
  headline: string;
  description: string;
}

/** What a recorded run shows. */
function describeRun(trace: TraceSummary, isGuided: boolean): string {
  if (trace.replayOf !== null) {
    return "A replay from the call that failed: the steps before it come from the recording, and the rest ran again.";
  }
  if (isGuided) {
    return "A recorded run whose first get_weather call timed out. See why, then replay it from that call.";
  }
  const about = OTHER_RUNS.find((run) => run.name === trace.name)?.shows;
  return about === undefined ? "A recorded run of an AI agent, step by step." : about.charAt(0).toUpperCase() + about.slice(1);
}

/** The demo site's first page. */
export const LANDING_PAGE: DemoPage = {
  route: "",
  file: "index.html",
  title: "Reincarn8: rewind your AI agent to the step that broke",
  headline: "Your AI agent broke at step 7. Rewind to step 7.",
  description:
    "Reincarn8 records every LLM call and tool call your agent makes. Fix your code, press replay, and the steps before the bug come from the recording.",
};

/** How to run Reincarn8 on your own machine, outside the viewer too. */
export const SETUP_PAGE: DemoPage = {
  route: "setup",
  file: "setup.html",
  title: "Set up Reincarn8 on your own machine",
  headline: "Set up Reincarn8 on your own machine",
  description: "Start the server with Docker, open the viewer and record your first run. It needs no LLM key.",
};

/** Where the site's Sign in leads: it opens the hosted app once that is awake. */
export const OPEN_PAGE: DemoPage = {
  route: "open",
  file: "open.html",
  title: "Opening Reincarn8",
  headline: "Sign in to Reincarn8",
  description: "Opens the hosted Reincarn8, and wakes it up if it sleeps.",
};

/** The list of the docs. It has two files, like the viewer's list below. */
export const DOCS_INDEX: DemoPage[] = ["docs.html", "docs/index.html"].map((file) => ({
  route: "docs",
  file,
  title: "Docs · Reincarn8",
  headline: "Reincarn8 docs",
  description: "How to record, replay and test AI agents with Reincarn8, and run its server yourself.",
}));

/** Every page of the docs, with what it is made from. */
export const DOCS: (DemoPage & { doc: DocPage })[] = DOC_PAGES.map((doc) => ({
  doc,
  route: `docs/${doc.slug}`,
  file: `docs/${doc.slug}.html`,
  title: `${doc.name} · Reincarn8 docs`,
  headline: `${doc.name} · Reincarn8 docs`,
  description: doc.about,
}));

/**
 * Every page of the demo's viewer that a link can name. The list has two
 * files, since there is a folder traces/ too: Pages may answer with either.
 */
export function demoPages(data: Pick<DemoData, "traces">): DemoPage[] {
  const replayed = new Set(data.traces.flatMap((trace) => (trace.replayOf === null ? [] : [trace.replayOf.traceId])));
  const list = {
    route: "traces",
    title: pageTitle("Traces"),
    headline: "Reincarn8 demo: replay an AI agent's run from the step that failed",
    description: WHAT_IT_DOES,
  };
  return [
    { ...list, file: "traces.html" },
    { ...list, file: "traces/index.html" },
    ...data.traces.map((trace) => ({
      route: `traces/${trace.traceId}`,
      file: `traces/${trace.traceId}.html`,
      title: pageTitle(tracePageName(trace)),
      headline: `${tracePageName(trace)} · Reincarn8 demo`,
      description: describeRun(trace, replayed.has(trace.traceId)),
    })),
    {
      route: "diff",
      file: "diff.html",
      title: pageTitle("Compare traces"),
      headline: "A run and its replay, compared · Reincarn8 demo",
      description: "Two runs side by side: which steps came from the recording, and the first one that changed.",
    },
    {
      route: "connect",
      file: "connect.html",
      title: pageTitle("Connect"),
      headline: "Connect to your own server · Reincarn8 demo",
      description: WHAT_IT_DOES,
    },
  ];
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The built index.html (or landing.html, setup.html, open.html or docs.html) with the page's title, description and preview. `base` is the demo's sub-path, "/reincarn8/". */
export function renderDemoPage(html: string, page: DemoPage, base: string): string {
  const site = `${DEMO_ORIGIN}${base}`;
  const meta = (attribute: "name" | "property", key: string, content: string | number) =>
    `<meta ${attribute}="${key}" content="${escapeHtml(String(content))}" />`;
  const head = [
    `<title>${escapeHtml(page.title)}</title>`,
    meta("name", "description", page.description),
    `<link rel="canonical" href="${escapeHtml(site + page.route)}" />`,
    meta("property", "og:type", "website"),
    meta("property", "og:site_name", "Reincarn8"),
    meta("property", "og:title", page.headline),
    meta("property", "og:description", page.description),
    meta("property", "og:url", site + page.route),
    meta("property", "og:image", site + SOCIAL_CARD.file),
    meta("property", "og:image:width", SOCIAL_CARD.width),
    meta("property", "og:image:height", SOCIAL_CARD.height),
    meta("property", "og:image:alt", SOCIAL_CARD.alt),
    meta("name", "twitter:card", "summary_large_image"),
  ].join("\n    ");
  const parts = html.split(/<title>[^<]*<\/title>/);
  if (parts.length !== 2) {
    throw new Error("the built page must have exactly one <title>");
  }
  return parts.join(head);
}
