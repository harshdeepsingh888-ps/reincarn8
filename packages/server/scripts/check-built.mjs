// Runs before `npm start` (prestart): without a build, `node dist/server.js` fails with Node's
// MODULE_NOT_FOUND, which does not say what to do. No dependencies, so it runs before `npm install`'s
// tools are needed. The Docker image deletes this hook: its dist/ is always built, and scripts/ is
// not copied into it.
//
// Usage: node scripts/check-built.mjs [package folder]   (default: this package's folder)
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const folder = process.argv[2] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (!existsSync(path.join(folder, "dist", "server.js"))) {
  process.stderr.write("Reincarn8 is not built yet: run npm run build in the repository root, then npm start.\n");
  process.exit(1);
}
