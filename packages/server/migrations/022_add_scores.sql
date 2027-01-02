-- How good a run was, as a person or a program says it (src/modules/scores/).
-- A run has one score of each name; sending it again replaces it.

CREATE TABLE scores (
  project_id UUID NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  -- Like a span, it goes by DELETE_SPANS_SQL (src/modules/usage/usage.repo.ts)
  -- when the run does, which counts what that frees.
  trace_id TEXT NOT NULL,
  -- "review" is what the viewer's Good and Bad buttons write.
  name TEXT NOT NULL CHECK (length(name) > 0),
  good BOOLEAN NOT NULL,
  value DOUBLE PRECISION,
  note TEXT,
  -- NULL for a program's, and once that person's account is deleted.
  scored_by UUID REFERENCES users (id) ON DELETE SET NULL,
  scored_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, trace_id, name)
);

-- For deleting an account.
CREATE INDEX scores_scored_by_idx ON scores (scored_by);

-- What a run's scores come to, worked out each time one of them changes. NULL without any.
ALTER TABLE traces ADD COLUMN good BOOLEAN;

-- The good or the bad runs of a project, newest first: few among many.
CREATE INDEX traces_project_good_started_idx
  ON traces (project_id, good, started_at DESC, trace_id DESC)
  WHERE good IS NOT NULL;
