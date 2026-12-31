import path from "node:path";
import { fileURLToPath } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

/** Where `npm run dev:web` sends API calls; the server's default port. */
const apiTarget = process.env.REINCARN8_DEV_API_URL ?? "http://127.0.0.1:4000";

const SRC = fileURLToPath(new URL("./src/", import.meta.url));
const DEMO_DIR = path.join(SRC, "demo");
const DEMO_HTML = ["index.html", "landing.html", "setup.html", "open.html", "docs.html"].map((file) =>
  fileURLToPath(new URL(file, import.meta.url)),
);

/** The modules the demo build replaces, and with what (all under src/). */
const DEMO_SWAPS: Record<string, string> = {
  "main.tsx": "demo/main.tsx",
  "account-routes.tsx": "demo/account-routes.ts",
  "components/AppLayout.tsx": "demo/DemoAppLayout.tsx",
  "components/Dialog.tsx": "demo/DemoDialog.tsx",
  "components/DocLink.tsx": "demo/DemoDocLink.tsx",
  "components/Extras.tsx": "demo/DemoExtras.tsx",
  "lib/list-path.ts": "demo/list-path.ts",
  "lib/repo.ts": "demo/repo.ts",
  "pages/ConnectPage.tsx": "demo/DemoConnectPage.tsx",
};

/**
 * `vite build --mode demo` (npm run build:demo): the viewer with no server,
 * reading recorded runs. It swaps a few modules for the ones in src/demo/
 * (which may still import the originals), so the normal build bundles
 * nothing of the demo's: where the demo adds to a page, the page has a
 * component of components/Extras.tsx, which is empty outside the demo.
 * It also builds landing.html, the demo site's first page, setup.html,
 * open.html and docs.html, which have their own scripts and one stylesheet;
 * scripts/finish-demo.ts puts the pages in place.
 */
function demoSwaps(): Plugin {
  const swaps = new Map(
    Object.entries(DEMO_SWAPS).map(([from, to]) => [path.normalize(path.join(SRC, from)), path.join(SRC, to)]),
  );
  return {
    name: "reincarn8-demo-swaps",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (importer !== undefined && path.normalize(importer).startsWith(DEMO_DIR + path.sep)) {
        return null;
      }
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (resolved === null) {
        return null;
      }
      return swaps.get(path.normalize(resolved.id)) ?? resolved;
    },
  };
}

export default defineConfig(({ mode }) => {
  const demo = mode === "demo";
  return {
    plugins: demo ? [demoSwaps(), react(), tailwindcss()] : [react(), tailwindcss()],
    // The demo is served under a sub-path (GitHub Pages: /reincarn8/).
    ...(demo ? { base: process.env.VITE_DEMO_BASE ?? "/reincarn8/" } : {}),
    server: {
      port: 5173,
      // The page and the API share an origin in development, as they do when
      // the server serves the built UI, so no CORS setup is needed.
      proxy: {
        "/v1": { target: apiTarget, changeOrigin: true },
        // The Host stays the page's: the server takes a form only from its own origin.
        "/api": { target: apiTarget },
        "/health": { target: apiTarget, changeOrigin: true },
      },
    },
    build: {
      outDir: demo ? "dist-demo" : "dist",
      // Every asset is a file: the server's Content-Security-Policy allows
      // only same-origin resources, so no data: URIs.
      assetsInlineLimit: 0,
      ...(demo ? { rollupOptions: { input: DEMO_HTML } } : {}),
    },
    test: {
      environment: "jsdom",
      // Every other stylesheet is empty in a test: Landing.test.tsx needs this one, which chooses what each theme shows.
      css: { include: [/landing\.css/] },
      setupFiles: ["./src/test/setup.ts"],
      include: ["src/**/*.test.{ts,tsx}"],
      exclude: ["e2e/**", "node_modules/**", "dist/**"],
      env: { TZ: "UTC" },
      // jsdom renders are slow on some machines when files run in parallel.
      testTimeout: 15_000,
      restoreMocks: true,
    },
  };
});
