-- Whether an app that somebody connected to their own account may ask Defty to
-- write from a text it sends along, and one row for each question it asked.
-- No row in the first table means off. Add-only. No IF NOT EXISTS: a
-- same-named leftover fails the upgrade instead of being recorded as applied.
--
-- A question's id is the one the app gave it, so the same question is never
-- asked twice. ended_at is null while it runs, and run_until ends it when the
-- server stopped in between. outcome is 'written' or the name of the refusal.
-- tokens are null when the provider did not say. Neither table holds any words.
CREATE TABLE workspace_connected_writing (
  org_id text PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE connected_writing_questions (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  id uuid NOT NULL,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id text NOT NULL,
  asked_at timestamptz NOT NULL,
  run_until timestamptz NOT NULL,
  ended_at timestamptz,
  outcome text,
  tokens_in integer,
  tokens_out integer,
  PRIMARY KEY (org_id, id),
  CONSTRAINT connected_writing_questions_ended_check CHECK ((ended_at IS NULL) = (outcome IS NULL)),
  CONSTRAINT connected_writing_questions_tokens_check CHECK (tokens_in >= 0 AND tokens_out >= 0)
);
CREATE INDEX connected_writing_questions_org_asked_idx ON connected_writing_questions (org_id, asked_at);
