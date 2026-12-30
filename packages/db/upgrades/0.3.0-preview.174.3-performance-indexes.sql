-- Performance indexes for hot multi-tenant task, dashboard, chat, comment, and
-- agent action read paths. Plain CREATE INDEX statements only: the upgrade
-- runner executes each file inside a transaction where CONCURRENTLY is invalid,
-- and omits IF NOT EXISTS so a conflicting index fails loudly.

CREATE INDEX task_org_project_status_live_idx
  ON public.tasks (org_id, project_id, status)
  WHERE is_deleted = false;

CREATE INDEX task_org_assignee_status_live_idx
  ON public.tasks (org_id, assignee_id, status)
  WHERE is_deleted = false;

CREATE INDEX task_org_due_date_live_idx
  ON public.tasks (org_id, due_date)
  WHERE is_deleted = false;

CREATE INDEX task_assignee_user_task_idx
  ON public.task_assignees (user_id, task_id);

CREATE INDEX project_org_live_idx
  ON public.projects (org_id)
  WHERE is_deleted = false AND is_archived = false;

CREATE INDEX event_org_timestamp_idx
  ON public.events (org_id, "timestamp");

CREATE INDEX notification_org_user_created_idx
  ON public.notifications (org_id, user_id, created_at DESC);

CREATE INDEX message_org_user_created_idx
  ON public.messages (org_id, user_id, created_at DESC)
  WHERE is_deleted = false;

CREATE INDEX space_member_user_space_idx
  ON public.space_members (user_id, space_id);

CREATE INDEX agent_action_org_user_created_idx
  ON public.agent_actions (org_id, user_id, created_at DESC);

CREATE INDEX document_comments_org_doc_resolved_created_idx
  ON public.document_comments (org_id, document_id, resolved_at, created_at)
  WHERE is_deleted = false;

CREATE INDEX document_comment_replies_org_comment_created_idx
  ON public.document_comment_replies (org_id, comment_id, created_at, id)
  WHERE is_deleted = false;

CREATE INDEX task_activity_user_action_created_idx
  ON public.task_activity (user_id, action, created_at DESC);
