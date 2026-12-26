-- Whether Defty may search the web in a workspace, with the workspace's own
-- Tavily key and how many searches it made on the last day it searched. No row
-- means off. Add-only. No IF NOT EXISTS: a same-named leftover fails the
-- upgrade instead of being recorded as applied.
--
-- api_key_encrypted is the key encrypted with the server's ENCRYPTION_KEY.
-- used_on is a day in the workspace's time zone.
CREATE TABLE workspace_web_search (
  org_id text PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  api_key_encrypted text,
  used_on date,
  used_count integer NOT NULL DEFAULT 0,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT workspace_web_search_key_check CHECK (NOT enabled OR api_key_encrypted IS NOT NULL),
  CONSTRAINT workspace_web_search_used_count_check CHECK (used_count >= 0)
);
