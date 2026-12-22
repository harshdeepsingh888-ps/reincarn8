import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";

import { AppProviders } from "./connection/ConnectionProvider";
import { takeKeyFromFragment } from "./connection/fragment";
import { browserStorage } from "./connection/storage";
import "./index.css";
import { routes } from "./routes";

// Before the router reads the location: a #key= link saves its key and opens the trace list.
takeKeyFromFragment(window.location, window.history, browserStorage());
const router = createBrowserRouter(routes);
const root = document.getElementById("root");
if (root === null) {
  throw new Error("index.html has no #root element");
}

createRoot(root).render(
  <StrictMode>
    <AppProviders>
      <RouterProvider router={router} />
    </AppProviders>
  </StrictMode>,
);
