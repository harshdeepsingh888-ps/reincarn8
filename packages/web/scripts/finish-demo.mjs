// The last step of npm run build:demo, after `vite build --mode demo`: puts
// the recorded runs (.demo/demo-data.json, from npm run record:demo) next
// to the page, and copies index.html to 404.html, so that GitHub Pages
// answers a deep link (/reincarn8/traces/...) with the app, which then
// routes it.
import { copyFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const data = path.join(webDir, ".demo", "demo-data.json");
const out = path.join(webDir, "dist-demo");

if (!existsSync(data)) {
  console.error(`No ${path.relative(webDir, data)}: record the demo's runs first, with npm run record:demo.`);
  process.exit(1);
}
copyFileSync(data, path.join(out, "demo-data.json"));
copyFileSync(path.join(out, "index.html"), path.join(out, "404.html"));
console.log("dist-demo/: demo-data.json and 404.html added.");
