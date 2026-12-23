-- Hours people write down on tasks: who worked how long on what task, on which
-- day. Add-only. No IF NOT EXISTS: a same-named leftover fails the upgrade
-- instead of being recorded as applied.
--
-- day is a calendar date and minutes a whole number. The project is not kept
-- here: hours belong to the project their task is in now. A deleted entry stays
-- with is_deleted. No cascade from the task or the person: neither can be
-- removed for good while hours name them.
CREATE TABLE task_time_entries (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  task_id text NOT NULL REFERENCES tasks(id),
  user_id text NOT NULL REFERENCES users(id),
  day date NOT NULL,
  minutes integer NOT NULL,
  note text,
  is_deleted boolean NOT NULL DEFAULT false,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT task_time_entries_minutes_check CHECK (minutes BETWEEN 1 AND 1440),
  CONSTRAINT task_time_entries_note_check CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 500)
);

CREATE INDEX task_time_entries_org_day_idx ON task_time_entries (org_id, day DESC, created_at DESC, id DESC) WHERE is_deleted = false;
CREATE INDEX task_time_entries_org_user_day_idx ON task_time_entries (org_id, user_id, day DESC) WHERE is_deleted = false;
CREATE INDEX task_time_entries_task_idx ON task_time_entries (task_id);

-- The task and the person must be in the entry's workspace. It runs only when
-- those change, so somebody who left keeps their hours.
CREATE FUNCTION task_time_entry_org_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.tasks t WHERE t.id = NEW.task_id AND t.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'task_time_entries: task % is not in workspace %', NEW.task_id, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'task_time_entries: person % is not in workspace %', NEW.user_id, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER task_time_entries_org_check
  BEFORE INSERT OR UPDATE OF org_id, task_id, user_id ON task_time_entries
  FOR EACH ROW EXECUTE FUNCTION task_time_entry_org_check();
