import type { Pool } from "pg";

import { describeError } from "../../shared/describe-error";
import { isSample } from "../samples/sample-runs";
import type { ProjectId } from "../tracing/types";
import { describeReached, isReached, PER_MS, type AlertRule, type Counted } from "./alert";
import type { Webhooks } from "./webhooks";

/**
 * Checks the alerts of a project a little after its runs, or scores, come in.
 * While nothing is recorded nothing is checked, so that a server nobody uses
 * leaves its database alone.
 *
 * An alert sends one message an hour (or a day) at most, and counts the last
 * hour (or day), so no run is in two of its messages. Several servers on one
 * database can check the same alert: the one that moves its next_at sends.
 */

/** From a project's first new run to the check, which so covers all that came until then. */
export const CHECK_AFTER_MS = 60_000;
/** After a message that did not get through and may the next time. */
const AGAIN_MS = 60_000;
/** Messages on their way at a time. */
const AT_ONCE = 5;

interface Waiting extends AlertRule, Counted {
  id: string;
  projectId: ProjectId;
  project: string;
  webhookUrl: string;
  viewerUrl: string | null;
}

/** A replay is somebody trying something, and a sample run is nobody's agent. */
const COUNTS = `t.source_trace_id IS NULL AND NOT ${isSample("t.trace_id")} AND (alert.agent IS NULL OR t.name = alert.agent)`;

/** Runs count by when they ended, or a run of two hours would be in no "last hour"; those longer than a day are not looked for. */
const IN_TIME = `t.started_at >= $2::timestamptz - alert.length - interval '1 day' AND t.started_at < $2::timestamptz + interval '1 day'
  AND t.ended_at >= $2::timestamptz - alert.length AND ${COUNTS}`;

/**
 * Bad runs count by when they were first called bad, which can be days after
 * they ended: by whoever used the agent, or by a second check of the same run.
 */
const BAD_RUNS = `
  (SELECT trace_id, max(scored_at) AS said_at FROM scores WHERE project_id = alert.project_id AND NOT good AND scored_at >= $2::timestamptz - alert.length GROUP BY trace_id) AS said
  JOIN traces AS t ON t.project_id = alert.project_id AND t.trace_id = said.trace_id AND NOT t.good AND ${COUNTS}
    AND NOT EXISTS (SELECT 1 FROM scores AS earlier WHERE earlier.project_id = alert.project_id AND earlier.trace_id = said.trace_id AND NOT earlier.good AND earlier.scored_at < $2::timestamptz - alert.length)`;

/** The alerts that may send now, and what each one counts. */
const WAITING_SQL = `
  SELECT alert.id, alert.project_id AS "projectId", p.name AS project, alert.metric, alert.at_least AS "atLeast", alert.per, alert.agent,
    alert.webhook_url AS "webhookUrl", alert.viewer_url AS "viewerUrl", counted.*, called.*
  FROM (SELECT *, ('1 ' || per)::interval AS length FROM alerts) AS alert
  JOIN projects AS p ON p.id = alert.project_id
  CROSS JOIN LATERAL (
    SELECT count(*)::int AS runs, count(*) FILTER (WHERE t.status = 'error')::int AS failed, coalesce(sum(t.cost_usd), 0)::float8 AS cost
    FROM traces AS t WHERE alert.metric <> 'bad' AND t.project_id = alert.project_id AND ${IN_TIME}
  ) AS counted
  CROSS JOIN LATERAL (SELECT count(*)::int AS bad FROM ${BAD_RUNS} WHERE alert.metric = 'bad') AS called
  WHERE alert.project_id = ANY ($1::uuid[]) AND alert.next_at <= $2::timestamptz`;

/** The run to look at: the last that failed, or the one that cost most. */
const RUN_SQL = `
  SELECT t.trace_id FROM (SELECT *, ('1 ' || per)::interval AS length FROM alerts) AS alert
  JOIN traces AS t ON t.project_id = alert.project_id AND ${IN_TIME}
  WHERE alert.id = $1 AND (alert.metric = 'cost' OR t.status = 'error')
  ORDER BY CASE WHEN alert.metric = 'cost' THEN t.cost_usd END DESC NULLS LAST, t.ended_at DESC, t.trace_id
  LIMIT 1`;

/** The one that was called bad last. */
const BAD_RUN_SQL = `
  SELECT t.trace_id FROM (SELECT *, ('1 ' || per)::interval AS length FROM alerts) AS alert
  CROSS JOIN LATERAL (SELECT t.trace_id, said.said_at FROM ${BAD_RUNS}) AS t
  WHERE alert.id = $1
  ORDER BY t.said_at DESC, t.trace_id
  LIMIT 1`;

export interface AlertChecks {
  /** That runs of this project came in, or what is said of them changed. */
  noticed(projectId: ProjectId): void;
  /** Checks what was noticed now. */
  check(): Promise<void>;
  stop(): void;
}

interface AlertChecksDeps {
  pool: Pool;
  webhooks: Pick<Webhooks, "send">;
  afterMs?: number;
  now?: () => Date;
  log?: (line: string) => void;
}

export function createAlertChecks({ pool, webhooks, afterMs = CHECK_AFTER_MS, now = () => new Date(), log = console.error }: AlertChecksDeps): AlertChecks {
  const projects = new Set<ProjectId>();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  function noticed(projectId: ProjectId): void {
    if (stopped) {
      return;
    }
    projects.add(projectId);
    timer ??= setTimeout(() => {
      timer = undefined;
      void check();
    }, afterMs).unref();
  }

  async function send(alert: Waiting, at: Date): Promise<void> {
    const next = new Date(at.getTime() + PER_MS[alert.per]);
    const mine = await pool.query("UPDATE alerts SET next_at = $2 WHERE id = $1 AND next_at <= $3", [alert.id, next, at]);
    if (mine.rowCount === 0) {
      return;
    }
    const run = alert.viewerUrl === null ? undefined : (await pool.query<{ trace_id: string }>(alert.metric === "bad" ? BAD_RUN_SQL : RUN_SQL, [alert.id, at])).rows[0];
    const sent = await webhooks.send(alert.webhookUrl, {
      text: `Reincarn8: ${describeReached(alert, alert, alert.project)}${run === undefined ? "" : alert.metric === "cost" ? " The one that cost most:" : " The last one:"}`,
      link: run === undefined ? null : `${alert.viewerUrl}/traces/${run.trace_id}`,
    });
    if (sent.ok) {
      await pool.query("UPDATE alerts SET last_sent_at = $2, problem = NULL WHERE id = $1", [alert.id, at]);
      return;
    }
    await pool.query("UPDATE alerts SET problem = $2, next_at = $3 WHERE id = $1", [alert.id, sent.problem, sent.again ? new Date(at.getTime() + AGAIN_MS) : next]);
    if (sent.again) {
      // Until it gets there, or what it is about is over.
      noticed(alert.projectId);
    }
  }

  async function check(): Promise<void> {
    const checked = [...projects];
    projects.clear();
    if (checked.length === 0) {
      return;
    }
    try {
      const at = now();
      const { rows } = await pool.query<Waiting>(WAITING_SQL, [checked, at]);
      const reached = rows.filter((alert) => isReached(alert, alert));
      for (let i = 0; i < reached.length; i += AT_ONCE) {
        await Promise.all(reached.slice(i, i + AT_ONCE).map((alert) => send(alert, at)));
      }
    } catch (error) {
      log(`Alerts: the check failed and is tried again in a minute: ${describeError(error)}`);
      checked.forEach(noticed);
    }
  }

  return {
    noticed,
    check,
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
