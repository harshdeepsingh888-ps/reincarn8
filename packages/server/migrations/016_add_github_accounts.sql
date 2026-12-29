-- Accounts that sign in with GitHub, for a server that many teams share.
--
-- An account has a password or a GitHub account, never both: whoever knows
-- one address or password must not get into an account made with the other.
-- A server that uses passwords, as every server has until now, is unchanged.

ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;

ALTER TABLE users
  -- GitHub's number for the account, which stays the same when its login changes.
  ADD COLUMN github_id BIGINT,
  -- As of the last sign-in. To show, never to look an account up by.
  ADD COLUMN github_login TEXT,
  ADD CONSTRAINT users_github_id_key UNIQUE (github_id),
  ADD CONSTRAINT users_sign_in_chk CHECK ((password_hash IS NULL) = (github_id IS NOT NULL)),
  ADD CONSTRAINT users_github_login_chk CHECK ((github_id IS NULL) = (github_login IS NULL));

-- An email is what a person signs in with only beside a password. Of two
-- GitHub accounts, one can have an address that the other gave up.
ALTER TABLE users DROP CONSTRAINT users_email_key;
CREATE UNIQUE INDEX users_email_idx ON users (email) WHERE password_hash IS NOT NULL;
