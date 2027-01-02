-- Accounts that sign in with Google, and accounts with both.
--
-- Still never one with a password too: see 016. That two accounts elsewhere
-- have the same address does not connect them here: only someone who is
-- signed in with one adds the other.

ALTER TABLE users
  -- Google's `sub`: up to 255 characters, and the same for as long as the account exists.
  ADD COLUMN google_id TEXT,
  -- As of the last sign-in. To show, never to look an account up by.
  ADD COLUMN google_email TEXT,
  ADD CONSTRAINT users_google_id_key UNIQUE (google_id),
  ADD CONSTRAINT users_google_email_chk CHECK ((google_id IS NULL) = (google_email IS NULL)),
  DROP CONSTRAINT users_sign_in_chk,
  ADD CONSTRAINT users_sign_in_chk CHECK ((password_hash IS NULL) = (github_id IS NOT NULL OR google_id IS NOT NULL));
