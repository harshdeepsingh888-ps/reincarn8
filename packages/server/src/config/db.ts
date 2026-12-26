import { Pool } from "pg";

import { connectionSettings } from "./connection-settings";

/** How long a query waits for a free connection, or to open one, before it fails. */
export const CONNECTION_TIMEOUT_MS = 10_000;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  onConnect: connectionSettings(),
  // pg waits forever by default: with every connection busy, a request
  // would hang instead of failing with a 500.
  connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
});

// When PostgreSQL restarts it closes every connection, and pg emits "error"
// for each. Unhandled, that would end the server; handled, the pool drops
// the connection and opens a new one for the next query.
pool.on("error", (error) => {
  console.error(`PostgreSQL closed an idle connection; the next query opens a new one: ${error.message}`);
});
// The pool listens only while a connection is idle. One in use fails its
// query too, and whoever sent the query reports that.
pool.on("connect", (client) => {
  client.on("error", () => undefined);
});

export async function checkDatabaseConnection(): Promise<void> {
  await pool.query("SELECT 1");
}
