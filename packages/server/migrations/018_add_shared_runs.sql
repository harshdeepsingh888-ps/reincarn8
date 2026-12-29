-- The runs that someone in a workspace shares: whoever has the link reads
-- the run, without an account (src/modules/accounts/shared-runs.service.ts).
-- A run has one link at most, and it goes with the run.
--
-- The token is kept as it is, not as a hash, so that the link can be shown
-- again. Whoever reads this table can read the runs themselves next to it.

CREATE TABLE shared_runs (
  project_id UUID NOT NULL,
  trace_id TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE CHECK (token ~ '^[A-Za-z0-9_-]{22}$'),
  -- NULL once that person's account is deleted.
  shared_by UUID REFERENCES users (id) ON DELETE SET NULL,
  shared_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, trace_id),
  FOREIGN KEY (project_id, trace_id) REFERENCES traces (project_id, trace_id) ON DELETE CASCADE
);

-- For deleting an account.
CREATE INDEX shared_runs_shared_by_idx ON shared_runs (shared_by);
