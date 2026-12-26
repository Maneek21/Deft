-- Whether a workspace's files were last seen above the point where its owners
-- and admins are told (is_above), so each time use passes it they get one
-- notice, also when the server restarts in between. Hosted installs only:
-- self-hosted installs leave it empty. Add-only.
-- No IF NOT EXISTS: a same-named leftover fails the upgrade instead of being
-- recorded as applied.
CREATE TABLE workspace_storage_warnings (
  org_id text PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  is_above boolean NOT NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);
