-- A person's chosen mode (light, dark, match the device) and highlight colour.
-- Add-only. The row belongs to the account (users row), like two-step
-- verification, and goes with it.
-- No IF NOT EXISTS: a same-named leftover fails the upgrade instead of being
-- recorded as applied.
--
-- A null column means "not chosen". No list of allowed values is kept here:
-- the application checks them when it writes and again when it reads, so a
-- value can be added or withdrawn without another upgrade. Every save adds one
-- to rev.
CREATE TABLE user_appearance (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  mode text,
  accent text,
  rev integer NOT NULL DEFAULT 1,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);
