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

/**
 * The same, again at the start of each transaction that runs the server's
 * recursive queries (ingest, with its trace summaries; the snapshot reads,
 * with their LLM counts), for a connection the SET above did not reach: one
 * behind a PgBouncer in transaction mode, which hands each transaction a
 * server connection of its own, or one whose SET failed. Those estimates are
 * far above jit_above_cost however small the trace (the planner guesses
 * thousands of rows for a recursion that walks a few dozen), and compiling
 * the summary query, where JIT is on, took about 0.65 s at a million stored
 * spans (PostgreSQL 16, measured in psql with its default jit = on), for a
 * query that runs in 6 ms without it. With the SET above in place, ingest
 * never paid that; this guards the connections it misses. SET LOCAL ends
 * with the transaction, so nothing leaks to the next one.
 */
export const TRANSACTION_SETTINGS = "SET LOCAL jit = off";

/** A connection, as this module uses one. */
export interface SettingsClient {
  query(text: string): Promise<unknown>;
}

/**
 * The Pool option onConnect: runs CONNECTION_SETTINGS on each connection
 * the pool opens. pg-pool awaits it before handing the connection out, so
 * the SET has finished before the first query is sent (sending a query
 * while one runs is deprecated in pg 8 and an error in pg 9).
 *
 * A failure is logged and swallowed: a hook that rejects makes pg-pool
 * close the connection and fail the checkout, while a connection with the
 * database's default runs every query right, only slower. For the same
 * reason a pg-pool too old to know onConnect, which ignores the option,
 * leaves JIT on and changes nothing else.
 */
export function connectionSettings(
  log: (message: string) => void = (message) => console.error(message),
): (client: SettingsClient) => Promise<void> {
  return async (client) => {
    try {
      await client.query(CONNECTION_SETTINGS);
    } catch (error) {
      log(
        `Could not run "${CONNECTION_SETTINGS}" on a new PostgreSQL connection; queries on it use the default: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
}
