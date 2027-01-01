-- The links of a task from both sides, the agent of a person, and the messages
-- of a chat that count as unread or stand as its last one (without delivery
-- lines and work steps, so a count opens no message's metadata). Plain CREATE
-- INDEX without IF NOT EXISTS, for the reasons in .172. Each blocks writes to
-- its table until the transaction ends, so the one on messages is built last.
CREATE INDEX task_relationship_target_type_idx
  ON public.task_relationships (target_task_id, type);

CREATE INDEX task_relationship_source_type_idx
  ON public.task_relationships (source_task_id, type);

CREATE INDEX agent_employee_user_idx
  ON public.agent_employees (user_id);

CREATE INDEX message_counted_org_space_created_idx
  ON public.messages (org_id, space_id, created_at DESC, id DESC)
  WHERE parent_id IS NULL AND is_deleted = false
    AND metadata->>'kind' IS DISTINCT FROM 'system_note'
    AND metadata->'hidden' IS DISTINCT FROM 'true'::jsonb;
