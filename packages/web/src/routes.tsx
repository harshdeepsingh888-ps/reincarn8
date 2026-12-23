import type { RouteObject } from "react-router";

import { AppLayout } from "./components/AppLayout";
import { RequireConnection } from "./components/RequireConnection";
import { ConnectPage } from "./pages/ConnectPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { TraceListPage } from "./pages/TraceListPage";

/*
 * The trace detail and diff pages are loaded when first visited, each in its
 * own chunk (the transcript view, the JSON tree and the side-by-side diff
 * come with them), so the first page loads a smaller bundle. The router
 * keeps the current page shown while a chunk loads.
 */

export const routes: RouteObject[] = [
  { path: "/connect", element: <ConnectPage /> },
  {
    element: (
      <RequireConnection>
        <AppLayout />
      </RequireConnection>
    ),
    children: [
      { index: true, element: <TraceListPage /> },
      {
        path: "traces/:traceId",
        lazy: async () => ({ Component: (await import("./pages/TraceDetailPage")).TraceDetailPage }),
      },
      { path: "diff", lazy: async () => ({ Component: (await import("./pages/DiffPage")).DiffPage }) },
      { path: "*", element: <NotFoundPage /> },
    ],
  },
];
