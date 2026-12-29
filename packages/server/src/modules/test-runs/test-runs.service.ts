import type { Pool } from "pg";

import { NotFoundError, ValidationError } from "../../shared/errors";
import { inTransaction } from "../accounts/accounts.repo";
import type { ProjectId } from "../tracing/types";
import type { NewTestRun, TestResult } from "./test-run-validation";

/** A test run as the list has it. */
export interface TestRunSummary {
  id: string;
  createdAt: Date;
  branch: string | null;
  commit: string | null;
  title: string | null;
  /** Of the CI job. */
  url: string | null;
  passed: number;
  failed: number;
}

export interface TestRun extends TestRunSummary {
  /** Those that failed first. */
  tests: TestResult[];
  /** The run before it on its branch, or else in the project: what is new in this one shows against it. */
  previous: (Pick<TestRunSummary, "id" | "createdAt" | "branch" | "commit"> & { failed: string[] }) | null;
}

export interface TestRunsService {
  add(projectId: ProjectId, run: NewTestRun): Promise<{ id: string }>;
  /** The newest first; with `before`, those older than that one. */
  list(projectId: ProjectId, options: { limit: number; before: string | null }): Promise<{ testRuns: TestRunSummary[]; more: boolean }>;
  get(projectId: ProjectId, id: string): Promise<TestRun>;
}

/** The test runs of a workspace take at most about this much: past it, the oldest go. Of 20 tests that pass, some 1,500 runs. */
const MAX_WORKSPACE_BYTES = 5_000_000;
/** What a row takes beside its texts. */
const ROW_BYTES = 200;

const SUMMARY = `r.id, r.created_at AS "createdAt", r.branch, r.commit, r.title, r.url, r.passed, r.failed`;

const TRIM_SQL = `
  DELETE FROM test_runs WHERE id IN (
    SELECT id FROM (
      SELECT r.id, sum(r.size) OVER (ORDER BY r.created_at DESC, r.id DESC) AS upto
      FROM test_runs AS r JOIN projects AS p ON p.id = r.project_id
      WHERE p.workspace_id = (SELECT workspace_id FROM projects WHERE id = $1)
    ) AS kept
    WHERE upto > $2
  )`;

export function createTestRunsService(pool: Pool, { maxBytes = MAX_WORKSPACE_BYTES }: { maxBytes?: number } = {}): TestRunsService {
  return {
    async add(projectId, { branch, commit, title, url, tests }) {
      const failed = tests.filter(({ status }) => status === "failed").length;
      const json = JSON.stringify(tests);
      return inTransaction(pool, async (client) => {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO test_runs (project_id, branch, commit, title, url, passed, failed, tests, size) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
          [projectId, branch, commit, title, url, tests.length - failed, failed, json, Buffer.byteLength(json) + ROW_BYTES],
        );
        await client.query(TRIM_SQL, [projectId, maxBytes]);
        return rows[0];
      });
    },

    async list(projectId, { limit, before }) {
      const older = before === null ? "" : "AND (r.created_at, r.id) < (SELECT created_at, id FROM test_runs WHERE id = $3 AND project_id = $1)";
      const { rows } = await pool.query<TestRunSummary>(
        `SELECT ${SUMMARY} FROM test_runs AS r WHERE r.project_id = $1 ${older} ORDER BY r.created_at DESC, r.id DESC LIMIT $2`,
        [projectId, limit + 1, ...(before === null ? [] : [before])],
      );
      if (rows.length === 0 && before !== null) {
        const { rowCount } = await pool.query("SELECT 1 FROM test_runs WHERE id = $1 AND project_id = $2", [before, projectId]);
        if (rowCount === 0) {
          throw new ValidationError("before must be the id of a test run of this project");
        }
      }
      return { testRuns: rows.slice(0, limit), more: rows.length > limit };
    },

    async get(projectId, id) {
      const found = await pool.query<TestRunSummary & { tests: TestResult[] }>(`SELECT ${SUMMARY}, r.tests FROM test_runs AS r WHERE r.id = $1 AND r.project_id = $2`, [id, projectId]);
      const run = found.rows[0];
      if (run === undefined) {
        throw new NotFoundError("No test run has this id in this project");
      }
      // A branch's first run is compared with whatever ran last before it, which is mostly the branch it came from.
      const earlier = await pool.query<NonNullable<TestRun["previous"]>>(
        `SELECT r.id, r.created_at AS "createdAt", r.branch, r.commit,
           ARRAY(SELECT test ->> 'name' FROM jsonb_array_elements(r.tests) AS test WHERE test ->> 'status' = 'failed') AS failed
         FROM test_runs AS r
         WHERE r.id = (
           SELECT o.id FROM test_runs AS o
           WHERE o.project_id = $1 AND (o.created_at, o.id) < (SELECT created_at, id FROM test_runs WHERE id = $2)
           ORDER BY o.branch IS NOT DISTINCT FROM $3::text DESC, o.created_at DESC, o.id DESC
           LIMIT 1
         )`,
        [projectId, id, run.branch],
      );
      return { ...run, previous: earlier.rows[0] ?? null };
    },
  };
}
