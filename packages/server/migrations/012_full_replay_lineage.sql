-- Lineage of full replays.
--
-- A full replay (r8.replay with no replay point) serves every recorded call.
-- Its root span carries reincarn8.replay.source_trace_id and no
-- reincarn8.replay.from_span_id. Migration 005 kept lineage only when both
-- were ids, so a full replay was never linked to the trace it replayed: no
-- banner, no ?replayOf= listing, and /v1/diff called the pair unrelated.
--
-- Now source_trace_id alone is enough, with replayed_from_span_id NULL for
-- a full replay. A from_span_id that is present but not an id still means
-- no lineage, as before.

ALTER TABLE traces DROP CONSTRAINT IF EXISTS traces_lineage_pair_chk;
ALTER TABLE traces DROP CONSTRAINT IF EXISTS traces_lineage_source_chk;
ALTER TABLE traces
  ADD CONSTRAINT traces_lineage_source_chk
    CHECK (replayed_from_span_id IS NULL OR source_trace_id IS NOT NULL);

-- Full replays stored before this migration, from their root span. Only
-- unlinked traces whose root has a valid source and no from_span_id are
-- written, so running this again changes nothing.
UPDATE traces AS t
SET source_trace_id = s.attributes->>'reincarn8.replay.source_trace_id'
FROM spans AS s
WHERE t.source_trace_id IS NULL
  AND s.project_id = t.project_id
  AND s.trace_id = t.trace_id
  AND s.span_id = t.root_span_id
  AND s.attributes->>'reincarn8.replay.source_trace_id' ~ '^[0-9a-f]{32}$'
  AND NOT (s.attributes ? 'reincarn8.replay.from_span_id');
