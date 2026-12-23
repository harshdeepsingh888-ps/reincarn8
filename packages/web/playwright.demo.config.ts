import { createRequire } from "node:module";
import path from "node:path";

import { defineConfig } from "@playwright/test";

const require = createRequire(import.meta.url);

/**
 * The demo's test: `npm run test:demo`, after npm run record:demo and
 * npm run build:demo. No server and no database: it serves dist-demo/ with
 * `vite preview` under the sub-path GitHub Pages uses.
 */
const PORT = Number(process.env.DEMO_PREVIEW_PORT ?? 4173);
/** The sub-path the demo is built for (vite.config.ts). */
export const DEMO_BASE = process.env.VITE_DEMO_BASE ?? "/reincarn8/";

export default defineConfig({
  testDir: "./e2e",
  testMatch: "demo.spec.ts",
  outputDir: "./test-results/demo",
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: [["list"]],
  webServer: {
    command: `node ${JSON.stringify(path.join(path.dirname(require.resolve("vite/package.json")), "bin", "vite.js"))} preview --mode demo --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}${DEMO_BASE}`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
  use: {
    browserName: "chromium",
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1440, height: 900 },
    colorScheme: "light",
    trace: "retain-on-failure",
  },
});
