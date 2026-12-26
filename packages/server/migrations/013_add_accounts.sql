-- Accounts: the people who sign in to the viewer.
--
-- Agents and the command line keep using API keys, which belong to a project.
-- An account belongs to the server, and sees every project on it. Nothing
-- here changes a table that exists, so a server that never makes an account
-- works as before.

CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CHECK (length(name) > 0),
  -- Lower case, so that one address is one account however it is typed. It
  -- is only what a person signs in with: the server sends no email.
  email TEXT NOT NULL UNIQUE CHECK (email = lower(email)),
  -- scrypt, with its parameters and salt (src/modules/accounts/password.ts).
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- When a request last came with one of the account's sessions, to the minute.
  last_seen_at TIMESTAMPTZ
);

-- One owner: the account made on the first visit. Two first visits at once
-- cannot both make one.
CREATE UNIQUE INDEX users_one_owner_idx ON users (role) WHERE role = 'owner';

CREATE TABLE sessions (
  -- SHA-256 of the cookie's token, hex. The token itself is never stored.
  token_hash TEXT PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX sessions_user_id_idx ON sessions (user_id);
CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);

-- Links that work once: the row goes when the link is used.
--   setup   makes the owner's account. The server prints it in its log.
--   reset   sets a new password for user_id.
CREATE TABLE account_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL CHECK (kind IN ('setup', 'reset')),
  -- SHA-256 of the link's token, hex. The token itself is never stored.
  token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  user_id UUID REFERENCES users (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT account_links_user_chk CHECK ((kind = 'reset') = (user_id IS NOT NULL))
);

CREATE INDEX account_links_user_id_idx ON account_links (user_id);
