-- "7 days before Renews on, remind the Owner": reminders for a date field of
-- an installed app, and whom each told about which record. Add-only.
-- No IF NOT EXISTS: a same-named leftover fails the upgrade instead of being
-- recorded as applied.
--
-- Collection and field keys are those of the app's file, which can lose them
-- in a later version, so they are plain text: the reader looks them up
-- (apps/api/src/lib/app-date-reminders.ts). recipient_field names a person
-- field of the record; without it recipient_user_id is the person. A person
-- whose account is deleted becomes null and the settings ask for another.
-- starts_at: when it was last saved or switched on. looked_at: its last
-- finished look. No reminder for a 9:00 before either.
CREATE TABLE app_date_reminders (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  installation_id text NOT NULL,
  collection_key text NOT NULL,
  date_field text NOT NULL,
  days_before integer NOT NULL,
  recipient_field text,
  recipient_user_id text REFERENCES users(id) ON DELETE SET NULL,
  stand_in_user_id text REFERENCES users(id) ON DELETE SET NULL,
  skip_field text,
  skip_value text,
  is_on boolean NOT NULL DEFAULT true,
  starts_at timestamp NOT NULL DEFAULT now(),
  looked_at timestamp,
  created_by text REFERENCES users(id) ON DELETE SET NULL,
  updated_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT app_date_reminders_installation_fk FOREIGN KEY (org_id, installation_id)
    REFERENCES module_installations(org_id, id) ON DELETE CASCADE,
  CONSTRAINT app_date_reminders_app_id_key UNIQUE (org_id, installation_id, id),
  CONSTRAINT app_date_reminders_days_check CHECK (days_before BETWEEN 0 AND 30),
  CONSTRAINT app_date_reminders_recipient_check CHECK (recipient_field IS NULL OR recipient_user_id IS NULL),
  CONSTRAINT app_date_reminders_skip_check CHECK ((skip_field IS NULL) = (skip_value IS NULL))
);

CREATE INDEX app_date_reminders_on_idx ON app_date_reminders (installation_id) WHERE is_on;

-- One row per reminder, record, date and person told. told_on is the day it
-- was where that person is: one notice a day.
CREATE TABLE app_date_reminder_marks (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  installation_id text NOT NULL,
  reminder_id text NOT NULL,
  record_id text NOT NULL,
  record_date date NOT NULL,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  told_on date NOT NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT app_date_reminder_marks_pkey PRIMARY KEY (reminder_id, record_id, record_date, user_id),
  CONSTRAINT app_date_reminder_marks_reminder_fk FOREIGN KEY (org_id, installation_id, reminder_id)
    REFERENCES app_date_reminders(org_id, installation_id, id) ON DELETE CASCADE,
  CONSTRAINT app_date_reminder_marks_record_fk FOREIGN KEY (org_id, installation_id, record_id)
    REFERENCES module_records(org_id, installation_id, id) ON DELETE CASCADE
);

CREATE INDEX app_date_reminder_marks_person_idx ON app_date_reminder_marks (reminder_id, user_id, record_date);
CREATE INDEX app_date_reminder_marks_user_idx ON app_date_reminder_marks (user_id);
CREATE INDEX app_date_reminder_marks_record_idx ON app_date_reminder_marks (org_id, installation_id, record_id);
CREATE INDEX app_date_reminder_marks_date_idx ON app_date_reminder_marks (record_date);

-- Everybody a reminder names is of its workspace. It runs only when those change.
CREATE FUNCTION app_date_reminder_org_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM unnest(ARRAY[NEW.recipient_user_id, NEW.stand_in_user_id, NEW.created_by, NEW.updated_by]) AS named(user_id)
    WHERE named.user_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = named.user_id)) THEN
    RAISE EXCEPTION 'app_date_reminders: % names somebody outside workspace %', NEW.id, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER app_date_reminders_org_insert_check
  BEFORE INSERT ON app_date_reminders
  FOR EACH ROW EXECUTE FUNCTION app_date_reminder_org_check();

CREATE TRIGGER app_date_reminders_org_check
  BEFORE UPDATE OF org_id, recipient_user_id, stand_in_user_id, created_by, updated_by ON app_date_reminders
  FOR EACH ROW
  WHEN ((NEW.recipient_user_id IS NOT NULL AND NEW.recipient_user_id IS DISTINCT FROM OLD.recipient_user_id)
    OR (NEW.stand_in_user_id IS NOT NULL AND NEW.stand_in_user_id IS DISTINCT FROM OLD.stand_in_user_id)
    OR NEW.org_id IS DISTINCT FROM OLD.org_id
    OR (NEW.created_by IS NOT NULL AND NEW.created_by IS DISTINCT FROM OLD.created_by)
    OR (NEW.updated_by IS NOT NULL AND NEW.updated_by IS DISTINCT FROM OLD.updated_by))
  EXECUTE FUNCTION app_date_reminder_org_check();

-- The same for whoever a mark names. Once for each statement: a look can
-- write a mark for every record of a list.
CREATE FUNCTION app_date_reminder_mark_org_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM (SELECT DISTINCT org_id, user_id FROM written) named
    WHERE NOT EXISTS (
      SELECT 1 FROM public.org_members m WHERE m.org_id = named.org_id AND m.user_id = named.user_id)) THEN
    RAISE EXCEPTION 'app_date_reminder_marks: a mark names somebody outside its workspace'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER app_date_reminder_marks_org_insert_check
  AFTER INSERT ON app_date_reminder_marks
  REFERENCING NEW TABLE AS written
  FOR EACH STATEMENT EXECUTE FUNCTION app_date_reminder_mark_org_check();

CREATE TRIGGER app_date_reminder_marks_org_check
  AFTER UPDATE ON app_date_reminder_marks
  REFERENCING NEW TABLE AS written
  FOR EACH STATEMENT EXECUTE FUNCTION app_date_reminder_mark_org_check();
