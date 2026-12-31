-- Wave 2 performance indexes for hot multi-tenant read paths, queue polling
-- and pruning, visibility checks, reminders, workflows, wiki, and drives.
-- Plain CREATE INDEX statements only: the upgrade runner executes each file
-- inside a transaction where CONCURRENTLY is invalid, and omits IF NOT EXISTS
-- so a conflicting index fails loudly. The index on messages is built last so
-- chat writes wait for that one only.

-- wiki_pages: true GIN indexes for text[] columns (replacing B-tree definitions
-- left by drizzle-kit on fresh installs) plus partial live lookup indexes.
CREATE INDEX wiki_pages_tags_arr_gin_idx
  ON public.wiki_pages USING gin (tags);

CREATE INDEX wiki_pages_ref_users_arr_gin_idx
  ON public.wiki_pages USING gin (referenced_user_ids);

CREATE INDEX wiki_pages_org_user_live_idx
  ON public.wiki_pages (org_id, user_id)
  WHERE is_deleted = false;

CREATE INDEX wiki_pages_org_employee_live_idx
  ON public.wiki_pages (org_id, agent_employee_id)
  WHERE is_deleted = false AND agent_employee_id IS NOT NULL;

CREATE INDEX wiki_pages_org_updated_live_idx
  ON public.wiki_pages (org_id, updated_at DESC)
  WHERE is_deleted = false;

-- agent_employees: org + user lookups in visibility and audience SQL.
CREATE INDEX agent_employees_org_user_idx
  ON public.agent_employees (org_id, user_id);

CREATE INDEX agent_employees_org_user_live_idx
  ON public.agent_employees (org_id, user_id)
  WHERE is_active = true AND is_deleted = false;

-- job_queue: pruning finished rows and polling only pending jobs.
CREATE INDEX job_queue_prune_completed_idx
  ON public.job_queue (completed_at)
  WHERE status IN ('completed', 'failed') AND completed_at IS NOT NULL;

CREATE INDEX job_queue_pending_poll_idx
  ON public.job_queue (queue, run_at)
  WHERE status = 'pending';

-- agent_memory: tenant-scoped memory reads.
CREATE INDEX agent_memory_org_scope_user_idx
  ON public.agent_memory (org_id, scope, user_id);

-- audit_log: org timeline and entity history reads.
CREATE INDEX audit_log_org_created_idx
  ON public.audit_log (org_id, created_at DESC);

CREATE INDEX audit_log_org_entity_created_idx
  ON public.audit_log (org_id, entity_type, entity_id, created_at DESC);

-- reminders: pending reminders per user and global fire sweep.
CREATE INDEX reminders_org_user_pending_idx
  ON public.reminders (org_id, user_id, remind_at)
  WHERE is_sent = false;

CREATE INDEX reminders_pending_fire_idx
  ON public.reminders (remind_at)
  WHERE is_sent = false;

-- task_relationships: forward and reverse dependency lookups.
CREATE INDEX task_relationships_source_idx
  ON public.task_relationships (source_task_id, type);

CREATE INDEX task_relationships_target_idx
  ON public.task_relationships (target_task_id);

-- agent_nudges: dedup checks and weekly/manager digests.
CREATE INDEX agent_nudges_org_task_type_created_idx
  ON public.agent_nudges (org_id, task_id, nudge_type, created_at DESC);

CREATE INDEX agent_nudges_org_user_created_idx
  ON public.agent_nudges (org_id, user_id, created_at DESC);

-- workflow_rules and workflow_runs: active rules list and rule execution history.
CREATE INDEX workflow_rules_org_active_idx
  ON public.workflow_rules (org_id, is_active, created_at DESC);

CREATE INDEX workflow_runs_rule_executed_idx
  ON public.workflow_runs (rule_id, executed_at DESC);

-- scheduled_messages: pending messages per user.
CREATE INDEX scheduled_messages_org_user_pending_idx
  ON public.scheduled_messages (org_id, user_id, scheduled_for)
  WHERE status = 'pending';

-- attention_items: ordered open inbox reads (all lanes and single lane).
CREATE INDEX attention_items_open_user_order_idx
  ON public.attention_items (org_id, user_id, last_event_at DESC, id DESC)
  WHERE state IN ('open_unseen', 'open_seen');

CREATE INDEX attention_items_open_user_lane_order_idx
  ON public.attention_items (org_id, user_id, lane, last_event_at DESC, id DESC)
  WHERE state IN ('open_unseen', 'open_seen');

-- wiki_ops_log and wiki_links: tenant-scoped log and graph traversal indexes.
CREATE INDEX wiki_ops_log_org_op_created_idx
  ON public.wiki_ops_log (org_id, operation, created_at DESC);

CREATE INDEX wiki_ops_log_org_created_idx
  ON public.wiki_ops_log (org_id, created_at DESC);

CREATE INDEX wiki_links_org_source_idx
  ON public.wiki_links (org_id, source_page_id);

CREATE INDEX wiki_links_org_target_idx
  ON public.wiki_links (org_id, target_page_id);

-- doc_folders, documents, and drive_files: live folder tree listings.
CREATE INDEX doc_folders_org_drive_parent_live_idx
  ON public.doc_folders (org_id, drive_id, parent_folder_id)
  WHERE is_deleted = false;

CREATE INDEX documents_org_drive_folder_live_idx
  ON public.documents (org_id, drive_id, folder_id)
  WHERE is_deleted = false;

CREATE INDEX drive_files_org_folder_live_idx
  ON public.drive_files (org_id, folder_id)
  WHERE is_deleted = false;

-- Reverse lookup and active-membership indexes for visibility SQL.
CREATE INDEX project_spaces_space_project_idx
  ON public.project_spaces (space_id, project_id);

CREATE INDEX org_members_user_active_idx
  ON public.org_members (user_id, org_id)
  WHERE is_active = true;

CREATE INDEX task_watchers_user_task_idx
  ON public.task_watchers (user_id, task_id);

-- agent_actions: small partial index narrowing note_to_wiki lookups (plain
-- columns only so the add-only upgrade gate passes without expression keys).
CREATE INDEX agent_actions_note_to_wiki_org_idx
  ON public.agent_actions (org_id, executed_at)
  WHERE action = 'note_to_wiki' AND executed_at IS NOT NULL;

-- messages: built last so chat writes wait for this table only.
CREATE INDEX message_org_live_created_id_idx
  ON public.messages (org_id, created_at DESC, id DESC)
  WHERE is_deleted = false;
