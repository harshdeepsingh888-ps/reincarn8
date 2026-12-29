/** The addresses of the pages about accounts. The server prints links to the first, "join" and "reset". */
export const PATHS = {
  createAccount: "/create-account",
  signIn: "/sign-in",
  forgot: "/forgot",
  join: "/join",
  reset: "/reset",
  /** For a server or a project with no runs yet. */
  start: "/start",
  settings: "/settings",
  keys: "/settings/keys",
  people: "/settings/people",
  usage: "/settings/usage",
  workspace: "/settings/workspace",
  account: "/settings/account",
  connect: "/connect",
} as const;
