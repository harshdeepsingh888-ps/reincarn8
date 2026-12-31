/**
 * The last step of npm run build:demo, after `vite build --mode demo`. Next
 * to the pages it puts the recorded runs (.demo/demo-data.json, from npm run
 * record:demo), the link previews' picture, and the landing page's large one.
 * The built index.html is the viewer: it writes a copy for every page of it a
 * link can name (src/demo/demo-pages.ts), and 404.html, a copy of the list's,
 * so that any other address still opens the app. The built landing.html,
 * rendered, then becomes the site's index.html, setup.html and open.html are
 * rendered in place, and docs.html is rendered once for each of the repository's docs that
 * the site has (src/demo/docs-list.ts). docker-compose.yml, which the setup page downloads, is the repository's
 * docker-compose.image.yml.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isDemoData } from "../src/demo/demo-data";
import {
  demoPages,
  DOCS,
  DOCS_INDEX,
  LANDING_PAGE,
  OPEN_PAGE,
  renderDemoPage,
  SETUP_PAGE,
  SOCIAL_CARD,
  type DemoPage,
} from "../src/demo/demo-pages";
import { prerenderDoc, prerenderDocsIndex, prerenderLanding, prerenderOpen, prerenderSetup } from "../src/demo/landing/prerender";
import { COMPOSE_FILE } from "../src/demo/landing/setup-samples";
import { MARK_LARGE } from "../src/demo/landing/Site";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoDir = path.resolve(webDir, "..", "..");
const base = process.env.VITE_DEMO_BASE ?? "/reincarn8/";
const dataFile = path.join(webDir, ".demo", "demo-data.json");
/** An argument names another build to finish. */
const out = path.resolve(process.argv[2] ?? path.join(webDir, "dist-demo"));

if (!existsSync(dataFile)) {
  console.error(`No ${path.relative(webDir, dataFile)}: record the demo's runs first, with npm run record:demo.`);
  process.exit(1);
}
const data: unknown = JSON.parse(readFileSync(dataFile, "utf8"));
if (!isDemoData(data)) {
  console.error(`${path.relative(webDir, dataFile)} is not demo data: record it again, with npm run record:demo.`);
  process.exit(1);
}
copyFileSync(dataFile, path.join(out, "demo-data.json"));
copyFileSync(path.join(webDir, "src", "demo", SOCIAL_CARD.file), path.join(out, SOCIAL_CARD.file));
copyFileSync(path.join(webDir, "src", "demo", "landing", MARK_LARGE), path.join(out, MARK_LARGE));

// The setup page's commands download this one, under the name Compose looks for.
copyFileSync(path.join(repoDir, "docker-compose.image.yml"), path.join(out, COMPOSE_FILE));

const viewer = readFileSync(path.join(out, "index.html"), "utf8");
const landing = readFileSync(path.join(out, "landing.html"), "utf8");
const setup = readFileSync(path.join(out, "setup.html"), "utf8");
const open = readFileSync(path.join(out, "open.html"), "utf8");
const docs = readFileSync(path.join(out, "docs.html"), "utf8");

function write(page: DemoPage, html: string): void {
  const file = path.join(out, page.file);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, renderDemoPage(html, page, base));
}

const pages = demoPages(data);
for (const page of pages) {
  write(page, viewer);
}
copyFileSync(path.join(out, "traces.html"), path.join(out, "404.html"));
write(LANDING_PAGE, prerenderLanding(landing, base));
rmSync(path.join(out, "landing.html"));
write(SETUP_PAGE, prerenderSetup(setup, base));
write(OPEN_PAGE, prerenderOpen(open, base));
for (const page of DOCS_INDEX) {
  write(page, prerenderDocsIndex(docs, base));
}
for (const page of DOCS) {
  write(page, prerenderDoc(docs, base, page.doc, readFileSync(path.join(repoDir, page.doc.file), "utf8")));
}
console.log(`${path.basename(out)}/: demo-data.json, ${SOCIAL_CARD.file}, ${COMPOSE_FILE}, the landing, setup and open pages, ${DOCS.length} docs, ${pages.length} viewer pages and 404.html written.`);
