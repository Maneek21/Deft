-- Task rules: the project a rule is for, who saved it last, and the web
-- address it sends to, with a record of each send. Add-only. No IF NOT
-- EXISTS: a same-named leftover fails the upgrade instead of being recorded
-- as applied.
--
-- A rule without a row here is one from before: it is for every project, was
-- last saved by its maker and sends nowhere. web_secret_encrypted is the
-- signing secret encrypted with the server's ENCRYPTION_KEY. Deleting a rule
-- removes its row and its sends.
CREATE TABLE workflow_rule_settings (
  rule_id text PRIMARY KEY REFERENCES workflow_rules(id) ON DELETE CASCADE,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  project_id text REFERENCES projects(id),
  saved_by text NOT NULL REFERENCES users(id),
  web_url text,
  web_secret_encrypted text,
  web_failures integer NOT NULL DEFAULT 0,
  web_paused_at timestamp,
  web_pause_reason text,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT workflow_rule_settings_web_check CHECK (num_nonnulls(web_url, web_secret_encrypted) IN (0, 2)),
  CONSTRAINT workflow_rule_settings_web_url_check CHECK (web_url LIKE 'https://%'),
  CONSTRAINT workflow_rule_settings_failures_check CHECK (web_failures >= 0),
  CONSTRAINT workflow_rule_settings_paused_check CHECK (num_nonnulls(web_paused_at, web_pause_reason) IN (0, 2) AND (web_paused_at IS NULL OR web_url IS NOT NULL)),
  CONSTRAINT workflow_rule_settings_pause_reason_check CHECK (web_pause_reason IN ('failures', 'saver'))
);

CREATE INDEX workflow_rule_settings_org_idx ON workflow_rule_settings (org_id);

-- One message to a rule's web address. event_id names the change that started
-- the rule and is the same on every try; a test has no task. The answer's
-- status number is kept, never its text.
CREATE TABLE workflow_web_sends (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  rule_id text NOT NULL REFERENCES workflow_rules(id) ON DELETE CASCADE,
  task_id text REFERENCES tasks(id) ON DELETE CASCADE,
  event_id text NOT NULL,
  kind text NOT NULL,
  event_at timestamp NOT NULL,
  task_status text,
  status text NOT NULL DEFAULT 'waiting',
  attempts integer NOT NULL DEFAULT 0,
  response_status integer,
  reason text,
  finished_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT workflow_web_sends_event_key UNIQUE (rule_id, event_id),
  CONSTRAINT workflow_web_sends_kind_check CHECK (kind IN ('task.status_changed', 'task.created', 'task.assigned', 'test')),
  CONSTRAINT workflow_web_sends_task_check CHECK (kind = 'test' OR task_id IS NOT NULL),
  CONSTRAINT workflow_web_sends_status_check CHECK (status IN ('waiting', 'sent', 'failed', 'stopped')),
  CONSTRAINT workflow_web_sends_finished_check CHECK ((status = 'waiting') = (finished_at IS NULL)),
  CONSTRAINT workflow_web_sends_attempts_check CHECK (attempts BETWEEN 0 AND 5)
);

CREATE INDEX workflow_web_sends_rule_idx ON workflow_web_sends (rule_id, created_at DESC, id DESC);
CREATE INDEX workflow_web_sends_task_idx ON workflow_web_sends (task_id);

-- The rule, the project, the task and the person must be in the row's
-- workspace. It runs only when those change.
CREATE FUNCTION workflow_rule_settings_org_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.workflow_rules r WHERE r.id = NEW.rule_id AND r.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'workflow_rule_settings: rule % is not in workspace %', NEW.rule_id, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.project_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.projects p WHERE p.id = NEW.project_id AND p.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'workflow_rule_settings: project % is not in workspace %', NEW.project_id, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.saved_by) THEN
    RAISE EXCEPTION 'workflow_rule_settings: user % is not in workspace %', NEW.saved_by, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER workflow_rule_settings_org_check
  BEFORE INSERT OR UPDATE OF rule_id, org_id, project_id, saved_by ON workflow_rule_settings
  FOR EACH ROW EXECUTE FUNCTION workflow_rule_settings_org_check();

CREATE FUNCTION workflow_web_send_org_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.workflow_rules r WHERE r.id = NEW.rule_id AND r.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'workflow_web_sends: rule % is not in workspace %', NEW.rule_id, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.task_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.tasks t WHERE t.id = NEW.task_id AND t.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'workflow_web_sends: task % is not in workspace %', NEW.task_id, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER workflow_web_sends_org_check
  BEFORE INSERT OR UPDATE OF org_id, rule_id, task_id ON workflow_web_sends
  FOR EACH ROW EXECUTE FUNCTION workflow_web_send_org_check();
