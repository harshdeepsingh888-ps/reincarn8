import type { TraceSummary } from "../api/types";
import { pageTitle, tracePageName } from "../lib/page-title";
import { OTHER_RUNS, WHAT_IT_DOES } from "./demo-about";
import type { DemoData } from "./demo-data";

/*
 * The demo's pages as files (scripts/finish-demo.ts writes them). GitHub
 * Pages answers /traces/<id> with traces/<id>.html, so a deep link gets a
 * 200 and its own title and preview; with 404.html alone it got the app, but
 * a 404. Every file is the built index.html with another head: the app
 * routes itself by the address.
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

/** Every page of the demo that a link can name. */
export function demoPages(data: Pick<DemoData, "traces">): DemoPage[] {
  const replayed = new Set(data.traces.flatMap((trace) => (trace.replayOf === null ? [] : [trace.replayOf.traceId])));
  return [
    {
      route: "",
      file: "index.html",
      title: pageTitle("Traces"),
      headline: "Reincarn8 demo: replay an AI agent's run from the step that failed",
      description: WHAT_IT_DOES,
    },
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

/** The built index.html with the page's title, description and preview. `base` is the demo's sub-path, "/reincarn8/". */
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
    throw new Error("index.html must have exactly one <title>");
  }
  return parts.join(head);
}
