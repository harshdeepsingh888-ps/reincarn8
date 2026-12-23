/**
 * Settings for each of the server's own PostgreSQL connections.
 *
 * jit = off: the server's queries are short, and JIT compiling them never
 * pays. The planner still estimates a high cost for the list query's
 * recursive CTE, above jit_above_cost, and compiling it took 350-400 ms
 * on every request for traces of 2,000 spans (PostgreSQL 16).
 *
 * A SET on each new connection, not `options: "-c jit=off"` at startup:
 * PgBouncer, which often fronts managed PostgreSQL, rejects startup
 * parameters it does not know unless it is configured to ignore them.
 */
export const CONNECTION_SETTINGS = "SET jit = off";

/** A connection, as this module uses one. */
export interface SettingsClient {
  query(text: string): Promise<unknown>;
}

/** A pool, as this module uses one: pg's Pool. */
export interface SettingsPool {
  on(event: "connect", listener: (client: SettingsClient) => void): unknown;
}

/**
 * Runs CONNECTION_SETTINGS on each connection the pool opens. pg queues it
 * ahead of the connection's first query. A failure is logged and ignored:
 * the query then runs with the server's default, which is slower but right.
 */
export function applyConnectionSettings(
  pool: SettingsPool,
  log: (message: string) => void = (message) => console.error(message),
): void {
  pool.on("connect", (client) => {
    client.query(CONNECTION_SETTINGS).catch((error: unknown) => {
      log(`Could not run "${CONNECTION_SETTINGS}" on a new PostgreSQL connection; queries on it use the default: ${error instanceof Error ? error.message : String(error)}`);
    });
  });
}
