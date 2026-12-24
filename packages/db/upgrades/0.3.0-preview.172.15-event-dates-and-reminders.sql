-- Events that repeat, and each person's own reminder on an event. Add-only.
-- No IF NOT EXISTS: a same-named leftover fails the upgrade instead of being
-- recorded as applied.
--
-- A repeating event is one row in events: how it repeats, and the dates left
-- out, are in metadata.repeat (apps/api/src/lib/event-repeat.ts). This index
-- holds only those events; its condition is the one every reader of them uses
-- (repeatingSql there).
CREATE INDEX event_repeating_org_time_idx ON events (org_id, timestamp) WHERE jsonb_typeof(metadata -> 'repeat') = 'object';

-- Which date of a repeating event a document of meeting notes is for
-- (YYYY-MM-DD). Null for an event that does not repeat.
ALTER TABLE document_event_links ADD COLUMN event_date text;

-- One row per person and event. The event is a row in events, or, for a
-- subscribed calendar, the feed's own id of the event, since each date there
-- is a row that comes and goes. remind_at is the next reminder and event_start
-- the date it is for, as the event has it (an all-day event: midnight UTC);
-- both are null when none is left.
CREATE TABLE event_reminders (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_id text REFERENCES events(id) ON DELETE CASCADE,
  ics_subscription_id text REFERENCES ics_subscriptions(id) ON DELETE CASCADE,
  ics_uid text,
  minutes_before integer NOT NULL,
  remind_at timestamp,
  event_start timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT event_reminders_event_check CHECK (
    (event_id IS NOT NULL AND ics_subscription_id IS NULL AND ics_uid IS NULL)
    OR (event_id IS NULL AND ics_subscription_id IS NOT NULL AND ics_uid IS NOT NULL)),
  CONSTRAINT event_reminders_minutes_check CHECK (minutes_before IN (0, 5, 10, 30, 60, 1440)),
  CONSTRAINT event_reminders_next_check CHECK ((remind_at IS NULL) = (event_start IS NULL))
);

CREATE UNIQUE INDEX event_reminders_user_event_key ON event_reminders (user_id, event_id) WHERE event_id IS NOT NULL;
CREATE UNIQUE INDEX event_reminders_user_feed_event_key ON event_reminders (user_id, ics_subscription_id, ics_uid) WHERE event_id IS NULL;
CREATE INDEX event_reminders_event_idx ON event_reminders (event_id) WHERE event_id IS NOT NULL;
CREATE INDEX event_reminders_feed_idx ON event_reminders (ics_subscription_id) WHERE event_id IS NULL;
CREATE INDEX event_reminders_waiting_idx ON event_reminders (org_id) WHERE remind_at IS NOT NULL;

-- The event or the calendar, and the person, must be in the reminder's
-- workspace. It runs only when those change.
CREATE FUNCTION event_reminder_org_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.user_id)
    OR (NEW.event_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.events e WHERE e.id = NEW.event_id AND e.org_id = NEW.org_id))
    OR (NEW.ics_subscription_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.ics_subscriptions s
        WHERE s.id = NEW.ics_subscription_id AND s.org_id = NEW.org_id AND s.user_id = NEW.user_id)) THEN
    RAISE EXCEPTION 'event_reminders: % names something outside workspace %', NEW.id, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER event_reminders_org_check
  BEFORE INSERT OR UPDATE OF org_id, user_id, event_id, ics_subscription_id ON event_reminders
  FOR EACH ROW EXECUTE FUNCTION event_reminder_org_check();
