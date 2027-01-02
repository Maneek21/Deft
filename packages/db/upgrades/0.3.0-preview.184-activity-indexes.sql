-- The tasks shared with one person, in addition to primary assignments.
CREATE INDEX task_assignee_user_task_idx
  ON public.task_assignees (user_id, task_id);

-- Count activity without opening the metadata of every message. Only work
-- steps belong here. Build this last to keep the write lock on chat short.
CREATE INDEX message_hidden_org_created_id_idx
  ON public.messages (org_id, created_at, id)
  WHERE metadata->'hidden' = 'true'::jsonb;
