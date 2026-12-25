import { and, eq } from 'drizzle-orm';
import { messages, spaces, users } from '@deft/db/schema';
import { db } from './db.js';
import { plainMentionMarkers } from './message-notice-edit.js';
import { storedMessagePreview } from './preview-cut.js';

export type RoomNoticeText = { title: string; body: string | null; link: string; metadata: Record<string, unknown> };

/** What a room's people are told of one of its plain messages. */
export function roomNoticeText(input: {
  spaceId: string; space: { type: string; name: string | null }; messageId: string; senderName: string; body: string | null;
}): RoomNoticeText {
  const { spaceId, space, messageId } = input;
  const isDm = space.type === 'dm' || space.type === 'group_dm';
  return {
    title: isDm ? `${input.senderName} sent you a message` : `${input.senderName} in #${space.name}`,
    body: input.body,
    link: `/chat?space=${spaceId}&message=${messageId}`,
    metadata: { message_id: messageId, space_id: spaceId, is_direct_message: isDm },
  };
}

/** The same for a stored message, with its words now; null once it is deleted. */
export async function storedRoomNoticeText(
  at: { orgId: string; spaceId: string; messageId: string }, executor: Pick<typeof db, 'select'> = db,
): Promise<(RoomNoticeText & { postedAt: Date }) | null> {
  const [message] = await executor.select({
    content: messages.content, edited_at: messages.edited_at, created_at: messages.created_at,
    sender_name: users.name, type: spaces.type, name: spaces.name,
  }).from(messages)
    .innerJoin(spaces, and(eq(spaces.id, messages.space_id), eq(spaces.org_id, messages.org_id)))
    .leftJoin(users, eq(users.id, messages.user_id))
    .where(and(eq(messages.id, at.messageId), eq(messages.org_id, at.orgId), eq(messages.space_id, at.spaceId), eq(messages.is_deleted, false))).limit(1);
  if (!message) return null;
  const body = storedMessagePreview(message.edited_at ? plainMentionMarkers(message.content) : message.content) || null;
  return {
    ...roomNoticeText({ spaceId: at.spaceId, space: message, messageId: at.messageId, senderName: message.sender_name ?? 'Someone', body }),
    postedAt: message.created_at,
  };
}
