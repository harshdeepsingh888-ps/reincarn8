-- Alerts on runs that are scored bad (src/modules/alerts/).

ALTER TABLE alerts
  DROP CONSTRAINT alerts_metric_check,
  ADD CONSTRAINT alerts_metric_check CHECK (metric IN ('failed', 'failedShare', 'cost', 'bad'));

-- The runs of a project that were called bad lately.
CREATE INDEX scores_project_bad_idx ON scores (project_id, scored_at) WHERE NOT good;
