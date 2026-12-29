-- What each project has recorded and keeps, month by month: for the Usage
-- page, and for a server that limits what a workspace can take
-- (REINCARN8_WORKSPACE_STEPS_PER_MONTH, REINCARN8_WORKSPACE_STORAGE_MB).
--
-- Counted as spans are stored and deleted, in the same transactions
-- (src/modules/usage/usage.repo.ts), so that a check needs only these few
-- rows, and a run deleted since still counts as recorded.

CREATE TABLE project_usage (
  project_id UUID NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  -- Its first day, in UTC.
  month DATE NOT NULL CHECK (extract(day FROM month) = 1),
  -- Recorded in the month, whatever was deleted since.
  runs BIGINT NOT NULL CHECK (runs >= 0),
  steps BIGINT NOT NULL CHECK (steps >= 0),
  -- What the steps stored in the month take, less what those deleted in it
  -- took: the sum over all months is what the project keeps now.
  bytes BIGINT NOT NULL,
  PRIMARY KEY (project_id, month)
);

-- The runs a server has already, each in the month its first span came.
INSERT INTO project_usage (project_id, month, runs, steps, bytes)
SELECT run.project_id, date_trunc('month', run.received_at AT TIME ZONE 'UTC')::date, count(*), sum(run.steps), sum(run.bytes)
FROM (
  SELECT s.project_id, min(s.received_at) AS received_at, count(*) AS steps,
    sum(s.payload_bytes + COALESCE(octet_length(s.error::text), 0) + 400) AS bytes
  FROM spans AS s
  GROUP BY s.project_id, s.trace_id
) AS run
GROUP BY 1, 2;
