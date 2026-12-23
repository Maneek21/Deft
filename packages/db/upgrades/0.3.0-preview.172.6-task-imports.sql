-- Imports of tasks from a file: who imported what into which project, and what
-- each task looked like then, so an import can be undone for a day. Add-only.
-- No IF NOT EXISTS: a same-named leftover fails the upgrade instead of being
-- recorded as applied.
--
-- made is a list with one entry per task: its id, its labels and the people
-- added beside its assignee. imported_at is also the updated_at every one of
-- those tasks was written with, so a task that changed since can be told apart.
-- The content of the file is not kept.
CREATE TABLE task_imports (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  created_by text NOT NULL REFERENCES users(id),
  file_name text NOT NULL,
  task_count integer NOT NULL,
  made jsonb NOT NULL,
  imported_at timestamp NOT NULL,
  undone_at timestamp,
  undone_by text REFERENCES users(id),
  removed_count integer,
  kept_count integer,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT task_imports_made_check CHECK (jsonb_typeof(made) = 'array'),
  CONSTRAINT task_imports_undone_check CHECK (num_nonnulls(undone_at, undone_by, removed_count, kept_count) IN (0, 4))
);

CREATE INDEX task_imports_org_imported_idx ON task_imports (org_id, imported_at DESC);

-- The project must be in the import's workspace, and so must whoever made or
-- undid it. It runs only when those change.
CREATE FUNCTION task_import_org_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.projects p WHERE p.id = NEW.project_id AND p.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'task_imports: project % is not in workspace %', NEW.project_id, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.created_by) THEN
    RAISE EXCEPTION 'task_imports: importer % is not in workspace %', NEW.created_by, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.undone_by IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.undone_by) THEN
    RAISE EXCEPTION 'task_imports: % is not in workspace %', NEW.undone_by, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER task_imports_org_check
  BEFORE INSERT OR UPDATE OF org_id, project_id, created_by, undone_by ON task_imports
  FOR EACH ROW EXECUTE FUNCTION task_import_org_check();
