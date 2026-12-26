-- What Settings shows: a name for each API key, who made it and when it was
-- last used; and invites, which let one more person make an account.

ALTER TABLE api_keys
  -- NULL for keys made before this migration, and by npm run keys:create
  -- without --name.
  ADD COLUMN name TEXT CHECK (length(name) > 0),
  -- The account that made the key. NULL when the server or a command did.
  ADD COLUMN created_by UUID REFERENCES users (id) ON DELETE SET NULL,
  -- The maker's name, kept when their account is removed: the key goes on
  -- working, and the owner can still find it to revoke it.
  ADD COLUMN former_maker TEXT,
  -- When a request last came with the key, to the minute.
  ADD COLUMN last_used_at TIMESTAMPTZ;

-- When a request last came with the session, to the minute.
ALTER TABLE sessions ADD COLUMN last_used_at TIMESTAMPTZ NOT NULL DEFAULT now();

--   invite  makes one member's account.
ALTER TABLE account_links
  DROP CONSTRAINT account_links_kind_check,
  ADD CONSTRAINT account_links_kind_check CHECK (kind IN ('setup', 'reset', 'invite'));
