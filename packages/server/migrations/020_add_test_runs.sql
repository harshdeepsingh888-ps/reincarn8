-- What replay tests came to in CI, each time they ran (src/modules/test-runs/).

CREATE TABLE test_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  branch TEXT,
  commit TEXT,
  -- Such as "Fix the refund tool (#12)".
  title TEXT,
  -- Of the CI job.
  url TEXT,
  passed INTEGER NOT NULL,
  failed INTEGER NOT NULL,
  -- [{name, status, durationMs, calls, divergenceCount, failure}], those that failed first.
  tests JSONB NOT NULL,
  -- About what the row takes: old ones go once a workspace has too much.
  size INTEGER NOT NULL
);

CREATE INDEX test_runs_project_id_created_at_idx ON test_runs (project_id, created_at DESC, id DESC);
