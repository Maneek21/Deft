import { and, eq, inArray } from 'drizzle-orm';
import { messages, spaceMembers, spaces } from '@deft/db/schema';
import { db } from './db.js';
import { toPlainText, truncatePlainText } from './plain-text.js';
import { isNotHiddenMessageSql } from './thread-turns.js';

export type VisibleReminderSource = {
  messageId: string;
  spaceId: string;
  /** The message whose thread it is a reply in, if it is one. */
  parentId: string | null;
  preview: string;
};

/**
 * Resolve a message-backed reminder against current visibility. Reminder rows
 * can outlive space membership and soft-deleted messages, so callers must not
 * use a cached reminder.message value for source-backed reminders.
 */
export async function loadVisibleReminderSource(params: {
  sourceMessageId: string;
  orgId: string;
  userId: string;
}): Promise<VisibleReminderSource | null> {
  const sources = await loadVisibleReminderSources({
    sourceMessageIds: [params.sourceMessageId],
    orgId: params.orgId,
    userId: params.userId,
  });
  return sources.get(params.sourceMessageId) ?? null;
}

/**
 * The batch form, one query for a list of reminders: source message id →
 * its visible source. A message the user can no longer read is absent.
 */
export async function loadVisibleReminderSources(params: {
  sourceMessageIds: readonly string[];
  orgId: string;
  userId: string;
}): Promise<Map<string, VisibleReminderSource>> {
  const ids = [...new Set(params.sourceMessageIds)];
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      id: messages.id,
      space_id: messages.space_id,
      parent_id: messages.parent_id,
      content: messages.content,
    })
    .from(messages)
    .innerJoin(spaces, and(
      eq(messages.space_id, spaces.id),
      eq(spaces.org_id, params.orgId),
      eq(spaces.is_archived, false),
    ))
    .innerJoin(spaceMembers, and(
      eq(spaceMembers.space_id, messages.space_id),
      eq(spaceMembers.user_id, params.userId),
    ))
    .where(and(
      inArray(messages.id, ids),
      eq(messages.org_id, params.orgId),
      eq(messages.is_deleted, false),
      isNotHiddenMessageSql(messages.metadata),
    ));

  return new Map(rows.map((source) => [source.id, {
    messageId: source.id,
    spaceId: source.space_id,
    parentId: source.parent_id,
    preview: truncatePlainText(toPlainText(source.content), 4000) || 'Message reminder',
  }]));
}
