/**
 * The last step of npm run build:demo, after `vite build --mode demo`. Next
 * to the page it puts the recorded runs (.demo/demo-data.json, from npm run
 * record:demo) and the link previews' picture. Then it writes a file for
 * every page a link can name (src/demo/demo-pages.ts), and 404.html, a copy
 * of the first page, so that any other address still opens the app.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isDemoData } from "../src/demo/demo-data";
import { demoPages, renderDemoPage, SOCIAL_CARD } from "../src/demo/demo-pages";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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

const index = readFileSync(path.join(out, "index.html"), "utf8");
const pages = demoPages(data);
for (const page of pages) {
  const file = path.join(out, page.file);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, renderDemoPage(index, page, process.env.VITE_DEMO_BASE ?? "/reincarn8/"));
}
copyFileSync(path.join(out, "index.html"), path.join(out, "404.html"));
console.log(`${path.basename(out)}/: demo-data.json, ${SOCIAL_CARD.file}, ${pages.length} pages and 404.html written.`);
