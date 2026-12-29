import { Navigate, type RouteObject } from "react-router";

import { PATHS } from "./lib/paths";
import { PasswordOnly } from "./pages/account/AccessGate";
import { CreateAccountPage } from "./pages/account/CreateAccountPage";
import { ForgotPage } from "./pages/account/ForgotPage";
import { JoinPage } from "./pages/account/JoinPage";
import { ResetPage } from "./pages/account/ResetPage";
import { SignInPage } from "./pages/account/SignInPage";
import { StartPage } from "./pages/account/StartPage";
import { lazyPage, RouteErrorPage } from "./pages/RouteErrorPage";

/** The pages before the runs, for someone who is not signed in, and the run that a shared link shows. The demo build, which has no accounts, has none. */
export const accountRoutes: RouteObject[] = [
  { path: PATHS.createAccount, element: <CreateAccountPage />, errorElement: <RouteErrorPage /> },
  { path: PATHS.signIn, element: <SignInPage />, errorElement: <RouteErrorPage /> },
  { path: PATHS.forgot, element: <PasswordOnly><ForgotPage /></PasswordOnly>, errorElement: <RouteErrorPage /> },
  { path: PATHS.join, element: <JoinPage />, errorElement: <RouteErrorPage /> },
  { path: PATHS.reset, element: <PasswordOnly><ResetPage /></PasswordOnly>, errorElement: <RouteErrorPage /> },
  {
    path: `${PATHS.shared}/:token`,
    errorElement: <RouteErrorPage />,
    lazy: () => lazyPage(() => import("./pages/SharedRunPage"), (page) => page.SharedRunPage),
  },
];

/** The pages in the layout of the runs that need a server, and mostly someone who is signed in. */
export const signedInRoutes: RouteObject[] = [
  {
    path: PATHS.trends,
    errorElement: <RouteErrorPage />,
    lazy: () => lazyPage(() => import("./pages/TrendsPage"), (page) => page.TrendsPage),
  },
  {
    path: PATHS.tests,
    errorElement: <RouteErrorPage />,
    lazy: () => lazyPage(() => import("./pages/TestRunsPage"), (page) => page.TestRunsPage),
  },
  {
    path: `${PATHS.tests}/:testRunId`,
    errorElement: <RouteErrorPage />,
    lazy: () => lazyPage(() => import("./pages/TestRunPage"), (page) => page.TestRunPage),
  },
  { path: PATHS.start, element: <StartPage /> },
  { path: PATHS.settings, element: <Navigate to={PATHS.keys} replace /> },
  {
    path: `${PATHS.settings}/:section`,
    errorElement: <RouteErrorPage />,
    lazy: () => lazyPage(() => import("./pages/settings/SettingsPage"), (page) => page.SettingsPage),
  },
];
