-- Apps that run on a server of their own and that a workspace added: which app
-- and the address it answers at. Add-only. No IF NOT EXISTS: a same-named
-- leftover fails the upgrade instead of being recorded as applied.
--
-- app is an id out of the list in packages/shared/src/address-apps.ts, and
-- origin is an address that file accepted. One row for each app of a workspace.
CREATE TABLE address_apps (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  app text NOT NULL,
  origin text NOT NULL,
  created_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT address_apps_org_app_key UNIQUE (org_id, app)
);
