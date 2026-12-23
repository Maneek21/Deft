-- Sign-offs of tasks: one person is asked to sign off a task, or one version of
-- a file on it, and answers. Add-only. No IF NOT EXISTS: a same-named leftover
-- fails the upgrade instead of being recorded as applied.
--
-- version names exactly what was asked about: the id of the file, or else a
-- hash of the title and description as they were. Every request stays; at most
-- one per task is waiting. file_id has no foreign key: the request is kept
-- when the file is removed from the task.
CREATE TABLE task_sign_offs (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  task_id text NOT NULL,
  asked_by text NOT NULL REFERENCES users(id),
  person_id text NOT NULL REFERENCES users(id),
  file_id text,
  file_name text,
  version text NOT NULL,
  note text,
  status text NOT NULL DEFAULT 'waiting',
  comment text,
  closed_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT task_sign_offs_task_fk FOREIGN KEY (org_id, task_id) REFERENCES tasks (org_id, id) ON DELETE CASCADE,
  CONSTRAINT task_sign_offs_status_check CHECK (status IN ('waiting', 'signed_off', 'changes_wanted', 'taken_back', 'replaced')),
  CONSTRAINT task_sign_offs_closed_check CHECK ((status = 'waiting') = (closed_at IS NULL)),
  CONSTRAINT task_sign_offs_comment_check CHECK ((status = 'changes_wanted') = (comment IS NOT NULL)),
  CONSTRAINT task_sign_offs_file_check CHECK (num_nonnulls(file_id, file_name) IN (0, 2) AND (file_id IS NULL OR version = file_id))
);

CREATE UNIQUE INDEX task_sign_offs_one_waiting_idx ON task_sign_offs (task_id) WHERE status = 'waiting';
CREATE INDEX task_sign_offs_task_idx ON task_sign_offs (org_id, task_id, created_at DESC);
-- A file can belong to a task by files.task_id alone. The newer versions of a
-- file are looked up by it for every task of a list that has a sign-off.
CREATE INDEX files_task_idx ON files (task_id) WHERE task_id IS NOT NULL;

-- Both people and the file must be in the task's workspace. It runs only when
-- those change.
CREATE FUNCTION task_sign_off_org_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.asked_by) THEN
    RAISE EXCEPTION 'task_sign_offs: % is not in workspace %', NEW.asked_by, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.person_id) THEN
    RAISE EXCEPTION 'task_sign_offs: % is not in workspace %', NEW.person_id, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.file_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.files f WHERE f.org_id = NEW.org_id AND f.id = NEW.file_id) THEN
    RAISE EXCEPTION 'task_sign_offs: file % is not in workspace %', NEW.file_id, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER task_sign_offs_org_check
  BEFORE INSERT OR UPDATE OF org_id, task_id, asked_by, person_id, file_id ON task_sign_offs
  FOR EACH ROW EXECUTE FUNCTION task_sign_off_org_check();
