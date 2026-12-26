/** The addresses of the pages that make an account and sign in. The server prints links to the first, "join" and "reset". */
export const PATHS = {
  createAccount: "/create-account",
  signIn: "/sign-in",
  forgot: "/forgot",
  join: "/join",
  reset: "/reset",
  /** For a server or a project with no runs yet. */
  start: "/start",
  connect: "/connect",
} as const;
