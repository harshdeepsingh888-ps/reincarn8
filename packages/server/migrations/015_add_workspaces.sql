-- Workspaces: what keeps one team's runs, API keys and people apart from
-- another's on the same server. A project is in one workspace, and a person
-- sees the projects of the workspaces they are a member of.
--
-- A server that one team runs for itself has only the workspace made here,
-- and everyone on it goes on seeing every project.

CREATE TABLE workspaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CHECK (length(name) > 0),
  -- The server's own: the setup link makes its owner, and npm run keys:create
  -- makes projects in it.
  is_default BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX workspaces_one_default_idx ON workspaces (is_default) WHERE is_default;

INSERT INTO workspaces (name, is_default) VALUES ('Main', true);

CREATE TABLE workspace_members (
  workspace_id UUID NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, workspace_id)
);

CREATE INDEX workspace_members_workspace_id_idx ON workspace_members (workspace_id);
-- One owner each. Of two first visits to a server at once, one makes the owner.
CREATE UNIQUE INDEX workspace_members_one_owner_idx ON workspace_members (workspace_id) WHERE role = 'owner';

INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
  SELECT w.id, u.id, u.role, u.created_at FROM users AS u CROSS JOIN workspaces AS w;

-- A role is in a workspace now. This drops users_one_owner_idx, too.
ALTER TABLE users DROP COLUMN role;

-- No default: an INSERT that forgets whose project it is must fail.
ALTER TABLE projects ADD COLUMN workspace_id UUID REFERENCES workspaces (id) ON DELETE CASCADE;
UPDATE projects SET workspace_id = (SELECT id FROM workspaces);
ALTER TABLE projects ALTER COLUMN workspace_id SET NOT NULL;
-- Two teams may each have a project called "default".
ALTER TABLE projects DROP CONSTRAINT projects_name_key;
ALTER TABLE projects ADD CONSTRAINT projects_workspace_id_name_key UNIQUE (workspace_id, name);

-- What an invite is to.
ALTER TABLE account_links ADD COLUMN workspace_id UUID REFERENCES workspaces (id) ON DELETE CASCADE;
UPDATE account_links SET workspace_id = (SELECT id FROM workspaces) WHERE kind = 'invite';
ALTER TABLE account_links ADD CONSTRAINT account_links_workspace_chk CHECK ((kind = 'invite') = (workspace_id IS NOT NULL));
