import type { ReactElement } from "react";
import { renderToStaticMarkup, renderToString } from "react-dom/server";

import type { DocPage } from "../docs-list";
import { DocArticle, DocsIndex } from "./Docs";
import { renderDoc } from "./docs-markdown";
import { Landing } from "./Landing";
import { Open } from "./Open";
import { Setup } from "./Setup";
import { Header } from "./Site";

const EMPTY_ROOT = '<div id="root"></div>';

function fillRoot(html: string, file: string, content: string): string {
  const parts = html.split(EMPTY_ROOT);
  if (parts.length !== 2) {
    throw new Error(`${file} must have exactly one empty #root`);
  }
  return parts.join(content);
}

/** A built page with its content in it, so its text and links are there without JavaScript. */
function prerender(html: string, file: string, page: ReactElement): string {
  return fillRoot(html, file, `<div id="root">${renderToString(page)}</div>`);
}

/** The built docs.html around one page of the docs: the header is the only part that the browser's script knows. */
function prerenderDocs(html: string, base: string, page: ReactElement): string {
  const header = renderToString(<Header base={base} page="docs" />);
  return fillRoot(html, "docs.html", `<div class="r8 docs" id="top"><div id="root">${header}</div>${renderToStaticMarkup(page)}</div>`);
}

/** The built landing.html, rendered. `base` is the demo's sub-path. */
export function prerenderLanding(html: string, base: string): string {
  return prerender(html, "landing.html", <Landing base={base} />);
}

/** The built setup.html, rendered. */
export function prerenderSetup(html: string, base: string): string {
  return prerender(html, "setup.html", <Setup base={base} />);
}

/** The built open.html, rendered. */
export function prerenderOpen(html: string, base: string): string {
  return prerender(html, "open.html", <Open base={base} />);
}

/** The built docs.html as the list of all docs. */
export function prerenderDocsIndex(html: string, base: string): string {
  return prerenderDocs(html, base, <DocsIndex base={base} />);
}

/** The built docs.html as one page, made from the Markdown of its file. */
export function prerenderDoc(html: string, base: string, page: DocPage, markdown: string): string {
  return prerenderDocs(html, base, <DocArticle base={base} page={page} doc={renderDoc(markdown, page.file, base)} />);
}
