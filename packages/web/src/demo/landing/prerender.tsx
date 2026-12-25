import { renderToString } from "react-dom/server";

import { Landing } from "./Landing";

const EMPTY_ROOT = '<div id="root"></div>';

/**
 * The built landing.html with the page in it, so its text and links are there
 * without JavaScript. `base` is the demo's sub-path.
 */
export function prerenderLanding(html: string, base: string): string {
  const parts = html.split(EMPTY_ROOT);
  if (parts.length !== 2) {
    throw new Error("landing.html must have exactly one empty #root");
  }
  return parts.join(`<div id="root">${renderToString(<Landing base={base} />)}</div>`);
}
