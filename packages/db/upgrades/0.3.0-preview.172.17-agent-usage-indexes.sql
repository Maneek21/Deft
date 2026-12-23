-- Counting what each agent did in the last 30 days (Settings, Usage) from the
-- index alone: the rows of agent_actions are wide, so counting from the table
-- reads all of it. An error can be long, so failed actions have an index of
-- their own instead of the text. The conditions are those of the query in
-- apps/api/src/lib/agent-usage.ts; Postgres uses an index only when they match.
-- Plain CREATE INDEX without IF NOT EXISTS, for the reasons in .172.
CREATE INDEX agent_action_usage_idx
  ON public.agent_actions (org_id, created_at, agent_employee_id, approval_status, approved_by_user_id)
  WHERE agent_employee_id IS NOT NULL AND (source IS NULL OR source <> 'user')
    AND action NOT IN ('chat_mention', 'heartbeat_tick', 'trigger_dispatch', 'task_assigned', 'delegation_self_report');

CREATE INDEX agent_action_failed_usage_idx
  ON public.agent_actions (org_id, created_at, agent_employee_id)
  WHERE agent_employee_id IS NOT NULL AND (source IS NULL OR source <> 'user')
    AND action NOT IN ('chat_mention', 'heartbeat_tick', 'trigger_dispatch', 'task_assigned', 'delegation_self_report')
    AND approval_status = 'approved' AND error IS NOT NULL;
