-- Updates on how a project is doing: On track, At risk or Off track, and a
-- note. Add-only. No IF NOT EXISTS: a same-named leftover fails the upgrade
-- instead of being recorded as applied.
--
-- The newest update that is not deleted is the project's mark. edited_at is
-- set when the writer corrects one; created_at stays, so its age does too.
CREATE TABLE project_updates (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  author_id text NOT NULL REFERENCES users(id),
  health text NOT NULL,
  note text NOT NULL DEFAULT '',
  edited_at timestamp,
  deleted_at timestamp,
  deleted_by text REFERENCES users(id),
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT project_updates_health_check CHECK (health IN ('on_track', 'at_risk', 'off_track')),
  CONSTRAINT project_updates_deleted_check CHECK (num_nonnulls(deleted_at, deleted_by) IN (0, 2))
);

CREATE INDEX project_updates_project_idx ON project_updates (org_id, project_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;

-- The project must be in the update's workspace, and so must whoever wrote or
-- deleted it. It runs only when those change; the writer is checked as the
-- update is written, so one whose writer has left can still be deleted.
CREATE FUNCTION project_update_org_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.projects p WHERE p.id = NEW.project_id AND p.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'project_updates: project % is not in workspace %', NEW.project_id, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF (TG_OP = 'INSERT' OR NEW.author_id <> OLD.author_id OR NEW.org_id <> OLD.org_id)
     AND NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.author_id) THEN
    RAISE EXCEPTION 'project_updates: writer % is not in workspace %', NEW.author_id, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.deleted_by IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.deleted_by) THEN
    RAISE EXCEPTION 'project_updates: % is not in workspace %', NEW.deleted_by, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER project_updates_org_check
  BEFORE INSERT OR UPDATE OF org_id, project_id, author_id, deleted_by ON project_updates
  FOR EACH ROW EXECUTE FUNCTION project_update_org_check();
