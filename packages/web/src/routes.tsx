import type { RouteObject } from "react-router";

import { accountRoutes, signedInRoutes } from "./account-routes";
import { AppLayout } from "./components/AppLayout";
import { RequireConnection } from "./components/RequireConnection";
import { LIST_PATH } from "./lib/list-path";
import { ConnectPage } from "./pages/ConnectPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { lazyPage, RouteErrorPage } from "./pages/RouteErrorPage";
import { TraceListPage } from "./pages/TraceListPage";

/*
 * The trace detail and diff pages are loaded when first visited, each in its
 * own chunk (the transcript view, the JSON tree and the side-by-side diff
 * come with them), so the first page loads a smaller bundle. The router
 * keeps the current page shown while a chunk loads. A chunk that fails to
 * load (the server was upgraded while the tab was open) shows
 * RouteErrorPage, inside the layout, which offers a reload: see lazyPage.
 * The errorElements catch errors the pages throw.
 */

/** The page modules loaded on first visit; an object, so a test can make one fail. */
export const pageImports = {
  traceDetail: () => import("./pages/TraceDetailPage"),
  diff: () => import("./pages/DiffPage"),
};

export const routes: RouteObject[] = [
  { path: "/connect", element: <ConnectPage /> },
  ...accountRoutes,
  {
    element: (
      <RequireConnection>
        <AppLayout />
      </RequireConnection>
    ),
    errorElement: <RouteErrorPage />,
    children: [
      { path: LIST_PATH, element: <TraceListPage /> },
      ...signedInRoutes,
      {
        path: "traces/:traceId",
        errorElement: <RouteErrorPage />,
        lazy: () => lazyPage(() => pageImports.traceDetail(), (page) => page.TraceDetailPage),
      },
      {
        path: "diff",
        errorElement: <RouteErrorPage />,
        lazy: () => lazyPage(() => pageImports.diff(), (page) => page.DiffPage),
      },
      { path: "*", element: <NotFoundPage /> },
    ],
  },
];
