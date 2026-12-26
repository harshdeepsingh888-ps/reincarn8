import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";

import { AppProviders } from "../connection/ConnectionProvider";
import { API_KEY_STORAGE_KEY, SERVER_URL_STORAGE_KEY, type KeyValueStorage } from "../connection/storage";
import "./demo.css";
import { routes } from "../routes";
import { isDemoData } from "./demo-data";
import { createDemoFetch } from "./demo-fetch";
import { demoAssetUrl, DEMO_SERVER_URL, withoutHtmlFile } from "./demo-links";

/**
 * The demo build's entry (vite.config.ts swaps it in for src/main.tsx): the
 * normal app, connected for good to the recorded runs in demo-data.json
 * instead of a server. The connection is in memory: the demo saves nothing but a chosen theme.
 */
function demoStorage(): KeyValueStorage {
  const data = new Map<string, string>([
    [SERVER_URL_STORAGE_KEY, DEMO_SERVER_URL],
    [API_KEY_STORAGE_KEY, "demo"],
  ]);
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

const fetchImpl = createDemoFetch(async () => {
  const response = await fetch(demoAssetUrl("demo-data.json"));
  const body: unknown = await response.json();
  if (!response.ok || !isDemoData(body)) {
    throw new Error("demo-data.json is missing or not demo data");
  }
  return body;
});

const { pathname, search, hash } = window.location;
if (withoutHtmlFile(pathname) !== pathname) {
  window.history.replaceState(null, "", withoutHtmlFile(pathname) + search + hash);
}
const router = createBrowserRouter(routes, { basename: import.meta.env.BASE_URL.replace(/\/$/, "") || "/" });
const root = document.getElementById("root");
if (root === null) {
  throw new Error("index.html has no #root element");
}

createRoot(root).render(
  <StrictMode>
    <AppProviders storage={demoStorage()} fetchImpl={fetchImpl}>
      <RouterProvider router={router} />
    </AppProviders>
  </StrictMode>,
);
