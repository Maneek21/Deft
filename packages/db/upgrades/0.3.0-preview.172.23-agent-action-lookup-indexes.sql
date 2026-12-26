-- Finding agent actions by what they belong to: the message or the delivery
-- that asked for them, the agent that took them (newest first), and the capture
-- they came from. Plain CREATE INDEX without IF NOT EXISTS, for the reasons in
-- .172. Each blocks writes to agent_actions until the transaction ends.
CREATE INDEX agent_action_org_message_idx
  ON public.agent_actions (org_id, message_id)
  WHERE message_id IS NOT NULL;

CREATE INDEX agent_action_org_channel_event_idx
  ON public.agent_actions (org_id, channel_event_id)
  WHERE channel_event_id IS NOT NULL;

CREATE INDEX agent_action_org_employee_created_idx
  ON public.agent_actions (org_id, agent_employee_id, created_at DESC)
  WHERE agent_employee_id IS NOT NULL;

-- A capture is found by the work_intent_id in its params, written there by the
-- server (actionNamesWorkIntentSql in apps/api/src/lib/work-intents.ts).
-- jsonb_path_ops stores a hash of each value, so a long value cannot make the
-- upgrade or a write fail. Without fastupdate a lookup never reads a list of
-- rows still waiting to be indexed. Only captures are in it, so it is small.
CREATE INDEX agent_action_capture_params_idx
  ON public.agent_actions USING gin (params jsonb_path_ops)
  WITH (fastupdate = off)
  WHERE source = 'defty_capture';
