import type { ReactElement } from "react";
import { renderToString } from "react-dom/server";

import { Landing } from "./Landing";
import { Setup } from "./Setup";

const EMPTY_ROOT = '<div id="root"></div>';

/** A built page with its content in it, so its text and links are there without JavaScript. */
function prerender(html: string, file: string, page: ReactElement): string {
  const parts = html.split(EMPTY_ROOT);
  if (parts.length !== 2) {
    throw new Error(`${file} must have exactly one empty #root`);
  }
  return parts.join(`<div id="root">${renderToString(page)}</div>`);
}

/** The built landing.html, rendered. `base` is the demo's sub-path. */
export function prerenderLanding(html: string, base: string): string {
  return prerender(html, "landing.html", <Landing base={base} />);
}

/** The built setup.html, rendered. */
export function prerenderSetup(html: string, base: string): string {
  return prerender(html, "setup.html", <Setup base={base} />);
}
