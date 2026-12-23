-- Schedules that start an agent: at the chosen time the saved prompt is posted
-- in the chosen room, as the person the schedule belongs to. Add-only.
-- No IF NOT EXISTS: a same-named leftover fails the upgrade instead of being
-- recorded as applied.
--
-- A schedule is deleted by setting deleted_at. A deleted room or webhook
-- leaves its schedule in place without it; the application then stops the
-- schedule, or starts it by time only.
CREATE TABLE agent_schedules (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  agent_employee_id text NOT NULL REFERENCES agent_employees(id) ON DELETE CASCADE,
  owner_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_owner_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  space_id text REFERENCES spaces(id) ON DELETE SET NULL,
  prompt text NOT NULL,
  repeats text NOT NULL,
  weekdays integer[],
  month_day integer,
  time_of_day text NOT NULL,
  timezone text NOT NULL,
  webhook_id text REFERENCES agent_webhooks(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'active',
  stop_reason text,
  next_run_at timestamptz,
  last_run_at timestamptz,
  last_message_id text,
  last_skipped_at timestamptz,
  ends_at timestamptz NOT NULL,
  end_notice_at timestamptz,
  deleted_at timestamptz,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT agent_schedules_prompt_check CHECK (char_length(btrim(prompt)) BETWEEN 1 AND 4000),
  CONSTRAINT agent_schedules_repeats_check CHECK (
    (repeats = 'daily' AND weekdays IS NULL AND month_day IS NULL)
    OR (repeats = 'weekly' AND weekdays IS NOT NULL AND cardinality(weekdays) BETWEEN 1 AND 7 AND weekdays <@ ARRAY[0, 1, 2, 3, 4, 5, 6] AND month_day IS NULL)
    OR (repeats = 'monthly' AND weekdays IS NULL AND month_day BETWEEN 1 AND 31 AND month_day IS NOT NULL)),
  CONSTRAINT agent_schedules_time_check CHECK (time_of_day ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  CONSTRAINT agent_schedules_status_check CHECK (status IN ('active', 'paused', 'stopped', 'ended')),
  CONSTRAINT agent_schedules_next_run_check CHECK ((status = 'active') = (next_run_at IS NOT NULL))
);

CREATE INDEX agent_schedules_org_agent_idx ON agent_schedules (org_id, agent_employee_id);
-- The two reads of the scan that starts and ends schedules.
CREATE INDEX agent_schedules_due_idx ON agent_schedules (next_run_at) WHERE status = 'active' AND deleted_at IS NULL;
CREATE INDEX agent_schedules_ends_idx ON agent_schedules (ends_at) WHERE status IN ('active', 'paused') AND deleted_at IS NULL;
CREATE INDEX agent_schedules_webhook_idx ON agent_schedules (webhook_id) WHERE webhook_id IS NOT NULL AND deleted_at IS NULL;

-- Everything a schedule names must be in its workspace. Each is checked when
-- it is set, so losing a room or a webhook later never fails here.
CREATE FUNCTION agent_schedule_org_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  created boolean := TG_OP = 'INSERT' OR NEW.org_id IS DISTINCT FROM OLD.org_id;
BEGIN
  IF ((created OR NEW.agent_employee_id <> OLD.agent_employee_id)
      AND NOT EXISTS (SELECT 1 FROM public.agent_employees a WHERE a.id = NEW.agent_employee_id AND a.org_id = NEW.org_id))
    OR ((created OR NEW.owner_user_id <> OLD.owner_user_id)
      AND NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.user_id = NEW.owner_user_id AND m.org_id = NEW.org_id))
    OR (NEW.space_id IS NOT NULL AND (created OR NEW.space_id IS DISTINCT FROM OLD.space_id)
      AND NOT EXISTS (SELECT 1 FROM public.spaces s WHERE s.id = NEW.space_id AND s.org_id = NEW.org_id))
    OR (NEW.webhook_id IS NOT NULL AND (created OR NEW.webhook_id IS DISTINCT FROM OLD.webhook_id)
      AND NOT EXISTS (SELECT 1 FROM public.agent_webhooks w
        WHERE w.id = NEW.webhook_id AND w.org_id = NEW.org_id AND w.agent_employee_id = NEW.agent_employee_id)) THEN
    RAISE EXCEPTION 'agent_schedules: % names something outside workspace %', NEW.id, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER agent_schedules_org_check
  BEFORE INSERT OR UPDATE OF org_id, agent_employee_id, owner_user_id, space_id, webhook_id ON agent_schedules
  FOR EACH ROW EXECUTE FUNCTION agent_schedule_org_check();
