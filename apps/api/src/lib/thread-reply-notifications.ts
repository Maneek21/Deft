import { and, desc, eq, notInArray, sql } from 'drizzle-orm';
import { messages, orgMembers, spaceMembers, users } from '@deft/db/schema';
import { db } from './db.js';
import { emitVisibleNotifications } from './notification-delivery.js';
import { createNotificationsIfAllowed } from './notification-policy.js';
import { isNotHiddenMessageSql } from './thread-turns.js';

/** At most this many earlier repliers hear about a new reply. */
export const THREAD_REPLY_NOTICE_LIMIT = 50;

/**
 * A reply in a thread tells the people who replied there before: the 50 who
 * replied most recently, among active human members of the space. Nobody in
 * `excludeUserIds` is told: the sender, the parent's author (who has their own
 * notice) and anyone @mentioned in the reply (who has a mention). A deleted
 * reply makes nobody a participant, nor does a decision on a request. Each person keeps one needs-you entry per
 * thread. `noticeId` names each person's one notice of the reply, so running
 * this again tells nobody twice.
 */
export async function notifyThreadRepliers(input: {
  orgId: string;
  spaceId: string;
  space: { type: string; name: string };
  parentId: string;
  replyId: string;
  senderName: string | null | undefined;
  body: string | null;
  excludeUserIds: Iterable<string>;
  noticeId: (userId: string) => string;
}): Promise<void> {
  const { space, body } = input;
  const excluded = [...new Set(input.excludeUserIds)];
  const repliers = await db.select({ user_id: messages.user_id }).from(messages)
    .innerJoin(users, eq(users.id, messages.user_id))
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, messages.user_id), eq(orgMembers.org_id, input.orgId), eq(orgMembers.is_active, true)))
    .innerJoin(spaceMembers, and(eq(spaceMembers.user_id, messages.user_id), eq(spaceMembers.space_id, input.spaceId)))
    .where(and(
      eq(messages.org_id, input.orgId),
      eq(messages.space_id, input.spaceId),
      eq(messages.parent_id, input.parentId),
      eq(messages.is_deleted, false),
      isNotHiddenMessageSql(messages.metadata),
      sql`EXISTS (SELECT 1 FROM ${messages} target
        WHERE target.id = ${input.replyId}
          AND target.org_id = ${input.orgId}
          AND target.space_id = ${input.spaceId}
          AND target.parent_id = ${input.parentId}
          AND target.is_deleted = false
          AND (${messages.created_at}, ${messages.id}) < (target.created_at, target.id))`,
      eq(users.kind, 'human'),
      eq(users.is_agent, false),
      excluded.length > 0 ? notInArray(messages.user_id, excluded) : undefined,
    ))
    .groupBy(messages.user_id)
    .orderBy(desc(sql`max(${messages.created_at})`), messages.user_id)
    .limit(THREAD_REPLY_NOTICE_LIMIT);
  if (repliers.length === 0) return;

  const isDm = space.type === 'dm' || space.type === 'group_dm';
  const name = input.senderName || 'Someone';
  const title = isDm ? `${name} replied in a thread in your direct message` : `${name} replied in a thread in #${space.name}`;
  const link = `/chat?space=${encodeURIComponent(input.spaceId)}&message=${encodeURIComponent(input.replyId)}&thread=${encodeURIComponent(input.parentId)}`;
  const created = await createNotificationsIfAllowed(repliers.map(({ user_id }) => ({
    id: input.noticeId(user_id),
    org_id: input.orgId,
    user_id,
    type: 'message',
    title,
    body,
    link,
    metadata: {
      message_id: input.replyId,
      space_id: input.spaceId,
      is_direct_message: isDm,
      attention_dedupe_key: `thread:${input.parentId}`,
    },
  })), { channel: 'chat', spaceId: input.spaceId, isMention: false, respectDnd: true, onConflictDoNothing: true });
  await emitVisibleNotifications(created);
}
