-- Migration 011: what the trace outline and the diff read from each span's
-- payloads, worked out once per span instead of on every read.
--
-- The outline (GET_SPAN_OUTLINES_SQL) and the diff (GET_DIFF_SPANS_SQL)
-- read a span's payload size, the MD5 of its input and output as JSONB
-- text, and a few facts about their shape. Worked out per read, those
-- expressions detoast and re-serialize every payload of the trace: about
-- 1 s for a trace of 10,000 spans with 20 KB model payloads.
--
-- Each column below is today's expression, unchanged, as a STORED
-- generated column. PostgreSQL works it out on every INSERT and UPDATE,
-- whoever writes the row (the server, an older replica during an upgrade,
-- a later migration), and for every existing row in this ALTER: the
-- values are what the reads computed before, by construction.
--
-- Cost: the ALTER rewrites the spans table once, holding an ACCESS
-- EXCLUSIVE lock, so ingest waits until it is done. Measured: about a
-- minute per 1.5 GB of spans table. It needs free disk about the size of
-- the spans table.

ALTER TABLE spans
  -- Input, output and attributes as stored text, in bytes.
  ADD COLUMN payload_bytes BIGINT GENERATED ALWAYS AS (
    COALESCE(octet_length(input::text), 0)::bigint
      + COALESCE(octet_length(output::text), 0)::bigint
      + octet_length(attributes::text)::bigint
  ) STORED,
  -- MD5 of the payload's JSONB text: equal values hash alike, whatever
  -- their key order or spacing. NULL when not recorded.
  ADD COLUMN input_md5 TEXT GENERATED ALWAYS AS (md5(input::jsonb::text)) STORED,
  ADD COLUMN output_md5 TEXT GENERATED ALWAYS AS (md5(output::jsonb::text)) STORED,
  -- An input cut to a marker without the whole value's sha256: its MD5
  -- says nothing about the value, so the failure signals do not compare it.
  ADD COLUMN input_truncated_unhashed BOOLEAN GENERATED ALWAYS AS (
    json_typeof(input) = 'object' AND input::jsonb ? 'reincarn8.truncated' AND NOT input::jsonb ? 'sha256'
  ) STORED,
  -- The input is a JSON string (a tool's text input).
  ADD COLUMN input_is_text BOOLEAN GENERATED ALWAYS AS (json_typeof(input) = 'string') STORED,
  -- An LLM span whose output holds a text "arguments" (a tool call's).
  ADD COLUMN llm_output_text_arguments BOOLEAN GENERATED ALWAYS AS (
    kind = 'llm' AND output::jsonb::text LIKE '%"arguments": "%'
  ) STORED;
