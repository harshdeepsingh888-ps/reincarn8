/** The addresses of the pages about accounts. The server prints links to the first, "join" and "reset". */
export const PATHS = {
  createAccount: "/create-account",
  signIn: "/sign-in",
  forgot: "/forgot",
  join: "/join",
  reset: "/reset",
  /** How an agent records into the project: its first one, or another. */
  start: "/start",
  trends: "/trends",
  tests: "/tests",
  settings: "/settings",
  keys: "/settings/keys",
  people: "/settings/people",
  usage: "/settings/usage",
  alerts: "/settings/alerts",
  sharedRuns: "/settings/shared-runs",
  workspace: "/settings/workspace",
  account: "/settings/account",
  connect: "/connect",
  /** With a link's token after it. */
  shared: "/shared",
} as const;
