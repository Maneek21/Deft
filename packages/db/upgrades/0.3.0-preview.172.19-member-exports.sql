-- A person's own download of what they can see: each time they ask, and the
-- workspace's switch for it. Add-only. No IF NOT EXISTS: a same-named leftover
-- fails the upgrade instead of being recorded as applied.
--
-- The zip itself is a file under the uploads folder named after the row, and
-- exists only while the row is ready. waiting -> working -> ready -> deleted,
-- or failed from any of the first two.
CREATE TABLE member_exports (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'waiting',
  failure text,
  deleted_reason text,
  size_bytes bigint,
  started_at timestamptz,
  ready_at timestamptz,
  expires_at timestamptz,
  downloaded_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT member_exports_status_check CHECK (status IN ('waiting', 'working', 'ready', 'failed', 'deleted')),
  CONSTRAINT member_exports_failure_check CHECK ((status = 'failed') = (failure IS NOT NULL)),
  CONSTRAINT member_exports_deleted_check CHECK ((status = 'deleted') = (deleted_reason IS NOT NULL)),
  CONSTRAINT member_exports_ready_check CHECK (status <> 'ready' OR (size_bytes IS NOT NULL AND ready_at IS NOT NULL AND expires_at IS NOT NULL))
);

-- One is made at a time on the whole server, and a person has one under way.
CREATE UNIQUE INDEX member_exports_one_working_idx ON member_exports (status) WHERE status = 'working';
CREATE UNIQUE INDEX member_exports_one_under_way_idx ON member_exports (org_id, user_id) WHERE status IN ('waiting', 'working');
CREATE INDEX member_exports_person_created_idx ON member_exports (org_id, user_id, created_at DESC);
CREATE INDEX member_exports_live_idx ON member_exports (created_at) WHERE status IN ('waiting', 'working', 'ready');

-- The workspace's switch. No row means on.
CREATE TABLE member_export_settings (
  org_id text PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  enabled boolean NOT NULL,
  updated_by text NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION member_export_person_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  person text := CASE TG_TABLE_NAME WHEN 'member_exports' THEN to_jsonb(NEW) ->> 'user_id' ELSE to_jsonb(NEW) ->> 'updated_by' END;
BEGIN
  IF EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = person) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '%: user % is not in workspace %', TG_TABLE_NAME, person, NEW.org_id
    USING ERRCODE = 'foreign_key_violation';
END;
$$;

CREATE TRIGGER member_exports_person_check
  BEFORE INSERT OR UPDATE OF org_id, user_id ON member_exports
  FOR EACH ROW EXECUTE FUNCTION member_export_person_check();

CREATE TRIGGER member_export_settings_person_check
  BEFORE INSERT OR UPDATE OF org_id, updated_by ON member_export_settings
  FOR EACH ROW EXECUTE FUNCTION member_export_person_check();
