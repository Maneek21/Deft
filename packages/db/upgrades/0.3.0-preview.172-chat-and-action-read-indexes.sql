-- Unread chats (Home and the sidebar), each chat's last message, Home's recent
-- agent activity, a person's unread notifications and a person's chats.
-- Plain CREATE INDEX, as in .136: the upgrade runner applies each file inside
-- one transaction with its ledger row, where CONCURRENTLY is not allowed. No
-- IF NOT EXISTS: a same-named index left over from elsewhere fails the upgrade
-- instead of being recorded. Each index blocks writes to its table until the
-- transaction ends, so the one on messages is built last.
CREATE INDEX agent_action_org_created_idx
  ON public.agent_actions (org_id, created_at DESC, id DESC);

CREATE INDEX notification_unread_org_user_created_idx
  ON public.notifications (org_id, user_id, created_at DESC)
  WHERE is_read = false;

CREATE INDEX space_member_user_idx
  ON public.space_members (user_id);

CREATE INDEX message_top_level_org_space_created_idx
  ON public.messages (org_id, space_id, created_at DESC, id DESC)
  WHERE parent_id IS NULL;
