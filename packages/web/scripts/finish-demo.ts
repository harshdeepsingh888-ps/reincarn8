/**
 * The last step of npm run build:demo, after `vite build --mode demo`. Next
 * to the pages it puts the recorded runs (.demo/demo-data.json, from npm run
 * record:demo), the link previews' picture, and the landing page's pictures
 * and its fonts' licence. The built index.html is the viewer: it writes a copy
 * for every page of it a link can name (src/demo/demo-pages.ts), and
 * 404.html, a copy of the list's, so that any other address still opens the
 * app. The built landing.html, rendered, then becomes the site's index.html.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isDemoData } from "../src/demo/demo-data";
import { demoPages, LANDING_PAGE, renderDemoPage, SOCIAL_CARD } from "../src/demo/demo-pages";
import { MARK_LARGE, MARK_SMALL } from "../src/demo/landing/Landing";
import { prerenderLanding } from "../src/demo/landing/prerender";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const landingDir = path.join(webDir, "src", "demo", "landing");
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
for (const picture of [MARK_SMALL, MARK_LARGE]) {
  copyFileSync(path.join(landingDir, picture), path.join(out, picture));
}
copyFileSync(path.join(landingDir, "fonts", "OFL.txt"), path.join(out, "assets", "OFL.txt"));

const viewer = readFileSync(path.join(out, "index.html"), "utf8");
const landing = readFileSync(path.join(out, "landing.html"), "utf8");
const pages = demoPages(data);
for (const page of pages) {
  const file = path.join(out, page.file);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, renderDemoPage(viewer, page, base));
}
copyFileSync(path.join(out, "traces.html"), path.join(out, "404.html"));
writeFileSync(path.join(out, LANDING_PAGE.file), renderDemoPage(prerenderLanding(landing, base), LANDING_PAGE, base));
rmSync(path.join(out, "landing.html"));
console.log(`${path.basename(out)}/: demo-data.json, ${SOCIAL_CARD.file}, the landing page, ${pages.length} viewer pages and 404.html written.`);
