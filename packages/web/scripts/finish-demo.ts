/**
 * The last step of npm run build:demo, after `vite build --mode demo`. Next
 * to the pages it puts the recorded runs (.demo/demo-data.json, from npm run
 * record:demo), the link previews' picture, and the landing page's large one.
 * The built index.html is the viewer: it writes a copy for every page of it a
 * link can name (src/demo/demo-pages.ts), and 404.html, a copy of the list's,
 * so that any other address still opens the app. The built landing.html,
 * rendered, then becomes the site's index.html, and setup.html is rendered in
 * place. docker-compose.yml, which the setup page downloads, is the repository's
 * docker-compose.image.yml.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isDemoData } from "../src/demo/demo-data";
import { demoPages, LANDING_PAGE, renderDemoPage, SETUP_PAGE, SOCIAL_CARD } from "../src/demo/demo-pages";
import { prerenderLanding, prerenderSetup } from "../src/demo/landing/prerender";
import { COMPOSE_FILE } from "../src/demo/landing/setup-samples";
import { MARK_LARGE } from "../src/demo/landing/Site";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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
copyFileSync(path.join(webDir, "..", "..", "docker-compose.image.yml"), path.join(out, COMPOSE_FILE));

const viewer = readFileSync(path.join(out, "index.html"), "utf8");
const landing = readFileSync(path.join(out, "landing.html"), "utf8");
const setup = readFileSync(path.join(out, "setup.html"), "utf8");
const pages = demoPages(data);
for (const page of pages) {
  const file = path.join(out, page.file);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, renderDemoPage(viewer, page, base));
}
copyFileSync(path.join(out, "traces.html"), path.join(out, "404.html"));
writeFileSync(path.join(out, LANDING_PAGE.file), renderDemoPage(prerenderLanding(landing, base), LANDING_PAGE, base));
rmSync(path.join(out, "landing.html"));
writeFileSync(path.join(out, SETUP_PAGE.file), renderDemoPage(prerenderSetup(setup, base), SETUP_PAGE, base));
console.log(`${path.basename(out)}/: demo-data.json, ${SOCIAL_CARD.file}, ${COMPOSE_FILE}, the landing and setup pages, ${pages.length} viewer pages and 404.html written.`);
