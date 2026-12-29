import type { Pool } from "pg";

import { TokenBuckets } from "../../middleware/rate-limit";
import { ConflictError, ForbiddenError, NotFoundError, RateLimitedError } from "../../shared/errors";
import type { Role, User } from "../accounts/accounts.repo";
import { fieldError } from "../accounts/accounts.validation";
import type { ProjectId } from "../tracing/types";
import { aPer, describeRule, type AlertRule } from "./alert";
import type { Webhooks } from "./webhooks";

/** An alert as Settings lists it: without its address, which lets whoever has it write there. */
export interface ListedAlert extends AlertRule {
  id: string;
  projectId: ProjectId;
  project: string;
  /** Such as "Slack". */
  sendsTo: string;
  createdAt: Date;
  lastSentAt: Date | null;
  /** Why the last message did not get there; null when it did. */
  problem: string | null;
}

export interface NewAlert extends AlertRule {
  webhookUrl: string;
  viewerUrl: string | null;
}

/**
 * The owner of a workspace makes and deletes its alerts, since each one
 * tells people outside of it about its runs. Everyone in it sees them.
 */
export interface AlertsService {
  list(workspaceId: string): Promise<ListedAlert[]>;
  /** Refuses anyone who may not make alerts for this project. make does it too. */
  requireOwner(user: User, projectId: ProjectId): Promise<void>;
  /** Sends a first message, and makes the alert only if that gets there. */
  make(user: User, projectId: ProjectId, alert: NewAlert): Promise<ListedAlert>;
  delete(user: User, alertId: string): Promise<void>;
}

/** The most alerts of one workspace. */
export const MAX_ALERTS = 20;
/** First messages a minute, for each person: this server must not flood a chat for someone. */
const TRIES_PER_MINUTE = 5;

type Row = Omit<ListedAlert, "sendsTo"> & { webhookUrl: string };

const LISTED = `a.id, a.project_id AS "projectId", p.name AS project, a.metric, a.at_least AS "atLeast", a.per, a.agent,
  a.webhook_url AS "webhookUrl", a.created_at AS "createdAt", a.last_sent_at AS "lastSentAt", a.problem`;

const onlyOwner = () => new ForbiddenError("Only the owner of this workspace can change its alerts.");

export function createAlertsService(pool: Pool, webhooks: Webhooks): AlertsService {
  const tries = new TokenBuckets(TRIES_PER_MINUTE);
  const listed = ({ webhookUrl, ...row }: Row): ListedAlert => ({ ...row, sendsTo: webhooks.serviceOf(webhookUrl) ?? "An address this server no longer sends to" });

  /** The project, for its owner. */
  async function ownProject(user: User, projectId: ProjectId): Promise<{ name: string; alerts: number }> {
    const { rows } = await pool.query<{ role: Role; name: string; alerts: number }>(
      `SELECT m.role, p.name,
         (SELECT count(*)::int FROM alerts AS a JOIN projects AS other ON other.id = a.project_id WHERE other.workspace_id = p.workspace_id) AS alerts
       FROM projects AS p JOIN workspace_members AS m ON m.workspace_id = p.workspace_id
       WHERE p.id = $1 AND m.user_id = $2`,
      [projectId, user.id],
    );
    if (rows[0] === undefined) {
      throw new NotFoundError("No project has this id");
    }
    if (rows[0].role !== "owner") {
      throw onlyOwner();
    }
    return rows[0];
  }

  return {
    async requireOwner(user, projectId) {
      await ownProject(user, projectId);
    },

    async list(workspaceId) {
      const { rows } = await pool.query<Row>(
        `SELECT ${LISTED} FROM alerts AS a JOIN projects AS p ON p.id = a.project_id WHERE p.workspace_id = $1 ORDER BY p.name, a.created_at, a.id`,
        [workspaceId],
      );
      return rows.map(listed);
    },

    async make(user, projectId, { metric, atLeast, per, agent, webhookUrl, viewerUrl }) {
      const project = await ownProject(user, projectId);
      if (project.alerts >= MAX_ALERTS) {
        throw new ConflictError("TOO_MANY_ALERTS", `This workspace has ${MAX_ALERTS} alerts, the most one can have. Delete one first.`);
      }
      if (webhooks.serviceOf(webhookUrl) === null) {
        throw fieldError("webhookUrl", `Paste the whole address. It begins with ${webhooks.expected}.`);
      }
      const taken = tries.take(user.id);
      if (!taken.ok) {
        throw new RateLimitedError(`That was many alerts in a minute; try again in ${taken.retryAfterSeconds} s`, taken.retryAfterSeconds);
      }
      const sent = await webhooks.send(webhookUrl, {
        text: `Reincarn8 will write here when ${describeRule({ metric, atLeast, per, agent })}, in the project ${project.name}. At most one message ${aPer(per)}.`,
        link: null,
      });
      if (!sent.ok) {
        throw fieldError("webhookUrl", `The first message did not get there: ${sent.problem}`);
      }
      const made = await pool.query<Row>(
        `WITH a AS (
           INSERT INTO alerts (project_id, metric, at_least, per, agent, webhook_url, viewer_url) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *
         )
         SELECT ${LISTED} FROM a JOIN projects AS p ON p.id = a.project_id`,
        [projectId, metric, atLeast, per, agent, webhookUrl, viewerUrl],
      );
      return listed(made.rows[0]);
    },

    async delete(user, alertId) {
      const { rows } = await pool.query<{ role: Role }>(
        `SELECT m.role FROM alerts AS a JOIN projects AS p ON p.id = a.project_id JOIN workspace_members AS m ON m.workspace_id = p.workspace_id
         WHERE a.id = $1 AND m.user_id = $2`,
        [alertId, user.id],
      );
      if (rows[0] === undefined) {
        throw new NotFoundError("This alert is deleted already.");
      }
      if (rows[0].role !== "owner") {
        throw onlyOwner();
      }
      await pool.query("DELETE FROM alerts WHERE id = $1", [alertId]);
    },
  };
}
