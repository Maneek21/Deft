-- The calendar asks which of the events on screen an app made: those take no
-- answer. Plain CREATE INDEX, and no IF NOT EXISTS, as in .172: the upgrade
-- runner applies each file inside one transaction with its ledger row, and a
-- same-named index left over from elsewhere fails the upgrade. It blocks writes
-- to this table until the transaction ends.
CREATE INDEX native_create_request_app_event_idx
  ON public.native_create_requests (org_id, resource_id)
  WHERE operation = 'app-native:calendar.events.create.v1';
