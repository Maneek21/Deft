import { and, eq, inArray, sql } from 'drizzle-orm';
import { messages, spaceMembers, spaces, users } from '@deft/db/schema';
import { extractNativeMentions } from '@deft/shared';
import { getIO } from '../socket.js';
import { emitCurrentMessageToSpaceViewers } from './agent-message-run-details.js';
import { isPrivateDeftySpace } from './app-private-defty-message-guard.js';
import { broadcastMentionRecipients } from './chat-broadcast.js';
import { db } from './db.js';
import { INBOX_THROUGH_DO_NOT_DISTURB } from './do-not-disturb.js';
import { notifyKeywordWatchers } from './keyword-alerts.js';
import { extractUrls, fetchLinkPreview, type LinkPreview } from './link-preview.js';
import { logId } from './log-metadata.js';
import { nativeMentionsEnabled } from './native-mentions.js';
import { emitVisibleNotification, emitVisibleNotifications } from './notification-delivery.js';
import { createNotificationIfAllowed, createNotificationsIfAllowed } from './notification-policy.js';
import { storedMessagePreview } from './preview-cut.js';
import { REPLY_NOTIFICATION_TITLE_SUFFIX } from './reply-notification-text.js';
import { notifyThreadRepliers } from './thread-reply-notifications.js';
import { isConversationMessageSql } from './thread-turns.js';

/**
 * Stores fetched link previews on a message and tells the space. The previews
 * are fetched after the response, so the message may have been deleted in the
 * meantime: then nothing is written and nothing is sent. Returns whether the
 * previews were stored.
 */
export async function storeLinkPreviews(
  io: { to(room: string): { emit(event: string, payload: unknown): unknown } },
  spaceId: string,
  messageId: string,
  previews: LinkPreview[],
): Promise<boolean> {
  // Merged into the metadata already there, in this one statement, so what
  // the message carries (its documents, F13) is kept.
  const stored = await db.update(messages)
    .set({ metadata: sql`(CASE WHEN jsonb_typeof(${messages.metadata}) = 'object' THEN ${messages.metadata} ELSE '{}'::jsonb END)
      || jsonb_build_object('link_previews', ${JSON.stringify(previews)}::jsonb)` })
    .where(and(eq(messages.id, messageId), eq(messages.is_deleted, false)))
    .returning({ id: messages.id });
  if (stored.length === 0) return false;
  io.to(`space:${spaceId}`).emit('message:link_previews', { message_id: messageId, previews });
  return true;
}

// Reply counts and latest_reply_at for a set of message IDs
export async function getReplyStats(messageIds: string[]) {
  if (messageIds.length === 0) return new Map();

  const rows = await db.select({
    parent_id: messages.parent_id,
    count: sql<number>`count(*)::int`,
    latest: sql<string>`to_char(max(${messages.created_at}), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
  })
    .from(messages)
    .where(
      and(
        inArray(messages.parent_id, messageIds),
        eq(messages.is_deleted, false),
        isConversationMessageSql(messages.metadata),
      )
    )
    .groupBy(messages.parent_id);

  const result = new Map<string, { reply_count: number; latest_reply_at: string | null }>();
  for (const row of rows) {
    if (row.parent_id) {
      result.set(row.parent_id, {
        reply_count: row.count,
        latest_reply_at: row.latest,
      });
    }
  }

  return result;
}

/**
 * Tells people about a chat message a person just posted, from the web or
 * from their own app: the live message with its unread signal, link previews,
 * mention, keyword, thread and room notices, and the thread's new counts.
 *
 * Call it once, after the message's transaction has committed, and never for
 * a replayed request. Returns 'private_context' when the room was sealed for a
 * private context after the post: nothing further is sent then.
 */
export async function announceChatMessage(input: {
  orgId: string;
  spaceId: string;
  /** The saved message with its sender, as the live event carries it. */
  message: typeof messages.$inferSelect & Record<string, unknown>;
  senderId: string;
  senderName: string | null | undefined;
  /** What the person wrote; link previews are read from it. */
  typedContent: string;
  /** What was stored, with its mentions normalised. */
  content: string;
  /** The thread's root, for a reply. */
  parentId: string | null;
  /** Everyone the content mentions (resolveMentionedUserIds). */
  mentionedUserIds: string[];
}): Promise<'announced' | 'private_context'> {
  const { orgId, spaceId, message, senderId, senderName, typedContent, content, parentId, mentionedUserIds } = input;

  // Broadcast via Socket.io
  const io = getIO();
  if (io) {
    await emitCurrentMessageToSpaceViewers(io, spaceId, 'message:new', message);
  }

  // Async link preview fetch — don't block the response
  const urls = extractUrls(typedContent);
  if (urls.length > 0 && io) {
    // Fire and forget — fetch previews and update message metadata
    (async () => {
      try {
        const previews: LinkPreview[] = [];
        for (const url of urls.slice(0, 3)) { // Max 3 previews per message
          const preview = await fetchLinkPreview(url);
          if (preview) previews.push(preview);
        }
        if (previews.length > 0) await storeLinkPreviews(io, spaceId, message.id, previews);
      } catch (err) {
        console.error('Link preview fetch failed:');
      }
    })();
  }

  // Create mention notifications (mentions were parsed before the insert).
  const nativeRecipients = new Set(nativeMentionsEnabled() ? extractNativeMentions(content)
    .filter(ref => ref.resource_type === 'person').map(ref => ref.resource_id) : []);
  // What every notice about this message shows of it.
  const noticeText = storedMessagePreview(content) || null;
  const mentionNotifications: Parameters<typeof emitVisibleNotifications>[0] = [];
  for (const mentionedUserId of mentionedUserIds) {
    if (nativeRecipients.has(mentionedUserId)) continue; // The durable native publication owns this alert.
    // Don't notify the sender
    if (mentionedUserId === senderId) continue;

    try {
      const [mentionedUser] = await db.select({ id: users.id })
        .from(users)
        .where(eq(users.id, mentionedUserId))
        .limit(1);
      if (!mentionedUser) continue;

      const notification = await createNotificationIfAllowed({
        org_id: orgId,
        user_id: mentionedUserId,
        type: 'mention',
        title: `${senderName ?? 'Someone'} mentioned you`,
        body: noticeText,
        link: `/chat?space=${encodeURIComponent(spaceId)}&message=${encodeURIComponent(message.id)}`,
      }, { channel: 'chat', spaceId, isMention: true });

      if (notification) {
        mentionNotifications.push(notification);
      }
    } catch (err) {
      console.error(`Failed to create mention notification for ${logId(mentionedUserId)}:`);
    }
  }
  await emitVisibleNotifications(mentionNotifications).catch(error => console.error('Failed to deliver mention notifications:'));

  // If it's a thread reply, notify the parent message author and broadcast thread:updated
  if (await isPrivateDeftySpace(orgId, spaceId)) return 'private_context';

  // A top-level @all / @here from a full member reaches its people as a mention
  // (the room notice below). A keyword watcher it matches gets the keyword
  // alert instead, which is also a mention: nobody gets two notices.
  const promoted = parentId
    ? new Set<string>()
    : await broadcastMentionRecipients(orgId, spaceId, senderId, content)
      .catch(() => { console.error('Failed to read broadcast recipients:'); return new Set<string>(); });

  // Keyword alerts, after the mentions: whoever a keyword matched is left out
  // of the thread and room notices below, so each person gets one alert.
  const keywordRecipients = await notifyKeywordWatchers({
    orgId, spaceId, messageId: message.id, parentId,
    senderId, senderName, content,
    excludeUserIds: [...mentionedUserIds, ...nativeRecipients],
  }).catch(() => { console.error('Failed to send keyword alerts:'); return new Set<string>(); });

  if (parentId) {
    try {
      const [parentMessage] = await db.select({
        user_id: messages.user_id,
      })
        .from(messages)
        .where(eq(messages.id, parentId))
        .limit(1);

      if (parentMessage && parentMessage.user_id !== senderId && !mentionedUserIds.includes(parentMessage.user_id)) {
        const notification = await createNotificationIfAllowed({
          org_id: orgId,
          user_id: parentMessage.user_id,
          type: 'mention',
          title: `${senderName ?? 'Someone'}${REPLY_NOTIFICATION_TITLE_SUFFIX}`,
          body: noticeText,
          link: `/chat?space=${encodeURIComponent(spaceId)}&message=${encodeURIComponent(message.id)}&thread=${encodeURIComponent(parentId)}`,
          // The notification is hidden once the reply it names is deleted. The
          // needs-you list keeps one entry per thread.
          metadata: {
            message_id: message.id,
            space_id: spaceId,
            attention_dedupe_key: `mention:${parentId}`,
          },
        }, { channel: 'chat', spaceId, isMention: true });

        if (notification) {
          await emitVisibleNotification(notification);
        }
      }

      // Get updated reply stats for the parent
      const replyStatsMap = await getReplyStats([parentId]);
      const stats = replyStatsMap.get(parentId);

      if (io) {
        io.to(`space:${spaceId}`).emit('thread:updated', {
          parent_id: parentId,
          reply_count: stats?.reply_count ?? 1,
          latest_reply_at: stats?.latest_reply_at ?? message.created_at,
        });
      }
    } catch (err) {
      console.error('Failed to handle thread reply notification:');
    }
    await notifyThreadRepliers({
      orgId, spaceId, parentId, replyId: message.id, senderId,
      senderName, content, excludeUserIds: [...mentionedUserIds, ...nativeRecipients, ...keywordRecipients],
    }).catch(() => console.error('Failed to notify thread repliers:'));
  }

  // Create notifications for message recipients
  try {
    const [space] = await db.select({ type: spaces.type, name: spaces.name })
      .from(spaces)
      .where(eq(spaces.id, spaceId))
      .limit(1);

    if (space && !parentId) {
      // Get all space members except sender (with mute + DND status)
      const members = await db.select({
        user_id: spaceMembers.user_id,
      })
        .from(spaceMembers)
        .where(and(
          eq(spaceMembers.space_id, spaceId),
          sql`${spaceMembers.user_id} != ${senderId}`,
        ));

      const isDm = space.type === 'dm' || space.type === 'group_dm';
      const title = isDm
        ? `${senderName ?? 'Someone'} sent you a message`
        : `${senderName ?? 'Someone'} in #${space.name}`;
      const link = `/chat?space=${spaceId}&message=${message.id}`;
      const values = members
          .filter((member) => !mentionedUserIds.includes(member.user_id) && !keywordRecipients.has(member.user_id))
          .map((member) => ({
          org_id: orgId,
          user_id: member.user_id,
          // A broadcast notice is a mention: it passes "Mentions only" and lands in Needs you.
          type: promoted.has(member.user_id) ? 'mention' as const : 'message' as const,
          title,
          body: noticeText,
          link,
          metadata: {
            message_id: message.id,
            space_id: spaceId,
            is_direct_message: isDm,
          },
        }));
      const recipientNotifications = [
        ...await createNotificationsIfAllowed(values.filter((value) => !promoted.has(value.user_id)),
          { channel: 'chat', spaceId, isMention: false, respectDnd: true }),
        // A broadcast is a tag (do-not-disturb.ts): Do Not Disturb keeps its Inbox item and holds only the
        // browser alert. A muted room, or one set to "nothing", still hears nothing.
        ...await createNotificationsIfAllowed(values.filter((value) => promoted.has(value.user_id)),
          { channel: 'chat', spaceId, isMention: true, ...INBOX_THROUGH_DO_NOT_DISTURB }),
      ];
      await emitVisibleNotifications(recipientNotifications);
    }
  } catch (err) {
    console.error('Message notification error:');
  }

  return 'announced';
}
