-- Messages to Slack or Discord when a project's runs fail or cost too much
-- (src/modules/alerts/).

CREATE TABLE alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  metric TEXT NOT NULL CHECK (metric IN ('failed', 'failedShare', 'cost')),
  -- Runs, percent of the runs, or dollars.
  at_least DOUBLE PRECISION NOT NULL CHECK (at_least > 0),
  per TEXT NOT NULL CHECK (per IN ('hour', 'day')),
  -- Only runs with this name; NULL for every run.
  agent TEXT,
  -- Whoever has it can write there, so no API answers it.
  webhook_url TEXT NOT NULL,
  -- Where its maker opened the web UI, for links to runs; NULL when unknown.
  viewer_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- No message before this: one an hour, or a day.
  next_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_sent_at TIMESTAMPTZ,
  -- Why the last message did not get there; NULL when it did.
  problem TEXT
);

CREATE INDEX alerts_project_id_idx ON alerts (project_id);
