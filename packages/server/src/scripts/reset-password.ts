import "../config/env";

import { parseArgs } from "node:util";

import { pool } from "../config/db";
import { createAccountsRepository } from "../modules/accounts/accounts.repo";
import { createResetToken } from "../modules/accounts/accounts.service";
import { browserOrigin } from "../modules/auth/first-key";
import { describeError } from "../shared/describe-error";

const USAGE = "Usage: npm run users:reset -- --email asha@example.com";

/**
 * Prints a link that sets a new password for one account, for an owner who
 * forgot theirs: the server sends no email, and whoever can run this on the
 * server can read its database anyway. The link works once, for an hour.
 */
async function main(): Promise<void> {
  const { values } = parseArgs({ options: { email: { type: "string" } } });
  const email = values.email?.trim().toLowerCase() ?? "";

  if (email === "") {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  if (process.env.DATABASE_URL === undefined || process.env.DATABASE_URL.trim() === "") {
    console.error("DATABASE_URL is not set. Copy .env.example to .env first.");
    process.exitCode = 1;
    return;
  }

  try {
    const reset = await createResetToken(createAccountsRepository(pool), email);
    if (reset === null) {
      console.error(`No account on this server has the email ${email}.`);
      process.exitCode = 1;
      return;
    }
    const link = browserOrigin(process.env.HOST?.trim() || "127.0.0.1", Number(process.env.PORT) || 4000);
    link.pathname = "/reset";
    link.hash = reset.token;
    console.log(`A link to set a new password for ${reset.user.name} (${email}). It works once, for an hour:`);
    console.log("");
    console.log(`  ${link.href}`);
    console.log("");
    console.log("If you open Reincarn8 at another address, put that address in front of /reset.");
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error("Could not make a reset link:", describeError(error));
  process.exitCode = 1;
});
