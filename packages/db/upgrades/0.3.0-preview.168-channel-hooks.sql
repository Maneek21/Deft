-- Incoming channel webhooks: a URL an owner or admin makes for one public or
-- private channel, which outside tools post Slack-style JSON to. Add-only.
-- No IF NOT EXISTS: a same-named leftover fails the upgrade instead of being
-- recorded as applied.
--
-- The token is never stored: token_hash is the hex sha256 of it, and
-- token_last4 is shown in the list. A hook is revoked, never deleted, so old
-- posts keep their sender. Each hook posts as its own users row (kind system,
-- no email or password), which has no org_members or space_members row.
-- Deleting the channel removes its hooks.
CREATE TABLE channel_hooks (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  space_id text NOT NULL,
  name text NOT NULL,
  sender_user_id text NOT NULL REFERENCES users(id),
  token_hash text NOT NULL,
  token_last4 text NOT NULL,
  created_by text NOT NULL REFERENCES users(id),
  last_used_at timestamp,
  revoked_at timestamp,
  revoked_by text REFERENCES users(id),
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT channel_hooks_space_fk FOREIGN KEY (org_id, space_id) REFERENCES spaces (org_id, id) ON DELETE CASCADE,
  CONSTRAINT channel_hooks_token_hash_key UNIQUE (token_hash),
  CONSTRAINT channel_hooks_sender_key UNIQUE (sender_user_id),
  CONSTRAINT channel_hooks_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  CONSTRAINT channel_hooks_token_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT channel_hooks_token_last4_check CHECK (char_length(token_last4) = 4),
  CONSTRAINT channel_hooks_revoked_check CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);

CREATE INDEX channel_hooks_org_space_idx ON channel_hooks (org_id, space_id);

-- Who made or revoked a hook must be in its workspace, and its sender must be
-- a system user outside every workspace. It runs only when those change.
CREATE FUNCTION channel_hook_people_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.created_by) THEN
    RAISE EXCEPTION 'channel_hooks: creator % is not in workspace %', NEW.created_by, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.revoked_by IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.revoked_by) THEN
    RAISE EXCEPTION 'channel_hooks: revoker % is not in workspace %', NEW.revoked_by, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = NEW.sender_user_id AND u.kind = 'system')
     OR EXISTS (SELECT 1 FROM public.org_members m WHERE m.user_id = NEW.sender_user_id) THEN
    RAISE EXCEPTION 'channel_hooks: sender % must be a system user outside every workspace', NEW.sender_user_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER channel_hooks_people_check
  BEFORE INSERT OR UPDATE OF org_id, created_by, revoked_by, sender_user_id ON channel_hooks
  FOR EACH ROW EXECUTE FUNCTION channel_hook_people_check();
