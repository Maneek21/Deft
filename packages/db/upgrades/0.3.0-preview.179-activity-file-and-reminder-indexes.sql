-- Open reminders for a person and those waiting to fire, edit history of a
-- message, legacy message attachments, recent task activity (Home and My
-- insights), and approved agent actions that have not run yet (the upkeep
-- check). Plain CREATE INDEX without IF NOT EXISTS, for the reasons in .172.
-- Each blocks writes to its table until the transaction ends, so the table
-- written to most often (agent_actions) is built last.
CREATE INDEX reminder_open_user_due_idx
  ON public.reminders (user_id, remind_at)
  WHERE is_sent = false;

CREATE INDEX message_version_message_idx
  ON public.message_versions (message_id);

CREATE INDEX file_message_idx
  ON public.files (message_id)
  WHERE message_id IS NOT NULL;

CREATE INDEX task_activity_org_created_idx
  ON public.task_activity (org_id, created_at DESC);

CREATE INDEX agent_action_approved_waiting_idx
  ON public.agent_actions (org_id)
  WHERE approval_status = 'approved' AND executed_at IS NULL;
