import { isAnswer, withForwardedAnswers } from '../lib/forwarded-answer.js';
import { refreshDeliveryLines } from '../lib/agent-delivery-line.js';
import { directReply, isConversationMessageSql } from '../lib/thread-turns.js';
import { emitCurrentMessageToSpaceViewers } from '../lib/agent-message-run-details.js';
import { Hono } from 'hono';
import { threadRootId } from '../lib/thread-root.js';
import { hasReservedPrivateDeftyMetadata, isPrivateDeftySpace, privateDeftySpaceSql } from '../lib/app-private-defty-message-guard.js';
import { deftyConversationAudience, peopleVisibleToAudience, roomReadableByAudience } from '../lib/defty-audience.js';
import { createNativeChatForward, nativeChatForwardBroadcast, NativeChatForwardError } from '../lib/native-chat-forward.js';
import { z } from 'zod';
import { eq, and, or, desc, lt, lte, gt, ne, sql, isNull, isNotNull, inArray } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { againAfterDeadlock } from '../lib/deadlock.js';
import { avatarColumn, avatarFor, avatarInRows, withAvatars } from '../lib/avatar-address.js';
import { nativeCreate, nativeCreateKey, NativeCreateError } from '../lib/native-create.js';
import { messages, users, reactions, spaces, spaceMembers, threadReads, messageVersions, files, messageAttachments as messageAttachmentLinks, pinnedMessages } from '@deft/db/schema';
import { emitToUser, getIO } from '../socket.js';
import { extractNativeMentions, isMessageTooLong, MAX_MESSAGE_CONTENT_LENGTH, MESSAGE_TOO_LONG_RESPONSE, NativeMentionLimitError } from '@deft/shared';
import { isBlankHtml } from '@deft/shared/rich-text';
import { nativeMentionRecipients, nativeMentionsEnabled, enqueueNativeMentionPublication } from '../lib/native-mentions.js';
import { enqueue, QUEUE_NAMES } from '../lib/queues.js';
import { canReadSpace, holdRoomForMember, requireSpaceMembership, unjoinedPublicSpaceReadableSql } from '../lib/space-membership.js';
import { enqueueChatObservation } from '../lib/chat-observation.js';
import { agentsNotInRoom, mentionNotice } from '../lib/agent-access-hint.js';
import { enqueueAgentEmployeeMessageJobs, resolveAgentEmployeeMessageTargets } from '../lib/dispatch-agent-message.js';
import { enqueueDeftyWake, finishDeftyWake, type DeftyWakeOutcome, normalizeChatMentions, planDeftyWake, resolveMentionedUserIds } from '../lib/defty-wake.js';
import { emitMessageToSpaceViewers, projectMessagesForViewer } from '../lib/agent-message-run-details.js';
import { plainMentionMarkers, refreshMessageNoticeText } from '../lib/message-notice-edit.js';
import { mentionsTaskKey } from '../lib/task-key.js';
import { withoutDeletedContent } from '../lib/deleted-message.js';
import { announcingMessage, enqueueMessageAlerts } from '../lib/message-alerts.js';
import { announceChatMessage, getReplyStats } from '../lib/announce-chat-message.js';
import {
  getMessageAttachments,
  type MessageAttachment,
  MAX_MESSAGE_ATTACHMENTS,
  normalizeAttachmentIds,
  toMessageAttachment,
} from '../lib/message-attachments.js';
import { canPostDocuments, MAX_MESSAGE_DOCUMENTS } from '../lib/chat-documents.js';
import { isAgentSilentNotice, MESSAGE_NOTICES } from '../lib/message-notice.js';
import { notADriveFileSql } from '../lib/drive-file-guards.js';
import { DEFTY_EMAIL } from '../lib/defty-identity.js';
import { markChatMentionsSeen } from '../lib/chat-mention-seen.js';
import { roomMessageDeleted, roomMessageEdited } from '../lib/room-notices.js';
import { closeDeletedMessageProposalsInTx } from '../lib/agent-stopped-work.js';
import { finishLostRoomCancellations } from '../lib/lost-room-action-cancellation.js';

export { storeLinkPreviews } from '../lib/announce-chat-message.js';

export const messageRoutes = new Hono();

const sendMessageSchema = z.object({
  content: z.string().min(1),
  parent_id: z.string().optional(),
  file_ids: z.array(z.string().min(1)).max(MAX_MESSAGE_ATTACHMENTS).optional(),
  /** Documents posted with the message (F13): at most five, each one the poster can open. */
  document_ids: z.array(z.string().trim().min(1).max(200)).max(MAX_MESSAGE_DOCUMENTS).optional(),
  /** A notice the post records rather than a request (lib/message-notice.ts): `note_card` is `/note`'s document card
   * (CONN-A4). It is kept as `metadata.notice`, and no agent wakes for the message. */
  notice: z.enum(MESSAGE_NOTICES).optional(),
});

class AttachmentClaimError extends Error {}
class DocumentNotVisibleError extends Error {}

/**
 * History cursor: `<created_at ISO>|<message id>` names the oldest message of
 * the previous page. A plain ISO timestamp is also accepted.
 */
function parseHistoryCursor(cursor: string): { before: Date; id: string | null } | null {
  const separator = cursor.lastIndexOf('|');
  const time = separator >= 0 ? cursor.slice(0, separator) : cursor;
  const tail = separator >= 0 ? cursor.slice(separator + 1) : '';
  // An id the server could not have issued pages by the timestamp alone.
  const id = /^[A-Za-z0-9_-]{1,64}$/.test(tail) ? tail : null;
  const before = new Date(time);
  if (!time || Number.isNaN(before.getTime())) return null;
  return { before, id };
}

function historyCursorFor(message: { id: string; created_at: Date | null } | undefined): string | null {
  if (!message?.created_at) return null;
  return `${message.created_at.toISOString()}|${message.id}`;
}

// Helper: aggregate reactions for a set of message IDs
async function getReactionsForMessages(messageIds: string[]) {
  if (messageIds.length === 0) return new Map();

  const reactionRows = await db.select({
    message_id: reactions.message_id,
    emoji: reactions.emoji,
    user_id: reactions.user_id,
  })
    .from(reactions)
    .where(inArray(reactions.message_id, messageIds));

  // Group by message_id + emoji
  const grouped = new Map<string, Map<string, string[]>>();
  for (const row of reactionRows) {
    if (!grouped.has(row.message_id)) {
      grouped.set(row.message_id, new Map());
    }
    const emojiMap = grouped.get(row.message_id)!;
    if (!emojiMap.has(row.emoji)) {
      emojiMap.set(row.emoji, []);
    }
    emojiMap.get(row.emoji)!.push(row.user_id);
  }

  // Convert to final format
  const result = new Map<string, { emoji: string; count: number; users: string[] }[]>();
  for (const [msgId, emojiMap] of grouped) {
    const arr: { emoji: string; count: number; users: string[] }[] = [];
    for (const [emoji, userIds] of emojiMap) {
      arr.push({ emoji, count: userIds.length, users: userIds });
    }
    result.set(msgId, arr);
  }

  return result;
}

/**
 * Loads a message for a caller who is a member of its space. With
 * `access: 'read'` the caller may instead be reading a public space before
 * joining it (never a guest); every write keeps the default. `photo` is the
 * sender's photo to select, the stored one unless given.
 */
async function getVisibleMessage(
  messageId: string,
  orgId: string,
  userId: string,
  access: 'member' | 'read' = 'member',
  photo: ReturnType<typeof avatarInRows> = users.avatar_url,
  options?: { allowDeletedThreadRoot?: boolean },
) {
  const [msg] = await db.select({
    id: messages.id,
    org_id: messages.org_id,
    space_id: messages.space_id,
    space_is_archived: spaces.is_archived,
    user_id: messages.user_id,
    parent_id: messages.parent_id,
    content: messages.content,
    is_deleted: messages.is_deleted,
    metadata: messages.metadata,
    created_at: messages.created_at,
    edited_at: messages.edited_at,
    user_name: users.name,
    user_avatar: photo,
    user_timezone: users.timezone,
    user_kind: users.kind,
  })
    .from(messages)
    .leftJoin(spaceMembers, and(
      eq(messages.space_id, spaceMembers.space_id),
      eq(spaceMembers.user_id, userId),
    ))
    .innerJoin(spaces, and(eq(spaces.id, messages.space_id), eq(spaces.org_id, orgId)))
    .innerJoin(users, eq(messages.user_id, users.id))
    .where(and(
      eq(messages.id, messageId),
      eq(messages.org_id, orgId),
      options?.allowDeletedThreadRoot
        ? or(
            eq(messages.is_deleted, false),
            and(
              isNull(messages.parent_id),
              sql`EXISTS (
                SELECT 1 FROM ${messages} AS reply
                WHERE reply.parent_id = ${messages.id}
                  AND reply.org_id = ${orgId}
                  AND reply.space_id = ${messages.space_id}
                  AND reply.is_deleted = false
                  AND ${isConversationMessageSql(sql`reply.metadata`)}
              )`,
            ),
          )
        : eq(messages.is_deleted, false),
      access === 'read'
        ? or(isNotNull(spaceMembers.id), unjoinedPublicSpaceReadableSql(userId))
        : isNotNull(spaceMembers.id),
    ))
    .limit(1);

  // Raw metadata: a caller that returns it must project it with projectMessagesForViewer.
  return msg ?? null;
}

/**
 * The line under a forwarded message. The room it came from is named only
 * when everyone who can read the target can open that room, and its author
 * only when everyone there may see that person (lib/people-visibility.ts).
 */
async function forwardLabel(
  user: { id: string; org_id: string }, original: { space_id: string; user_id: string }, targetSpaceId: string,
): Promise<string> {
  const readers = await deftyConversationAudience(user.org_id, targetSpaceId, user.id);
  const [[author], [source], opensSource, seenPeople] = await Promise.all([
    db.select({ name: users.name }).from(users).where(eq(users.id, original.user_id)).limit(1),
    db.select({ name: spaces.name, type: spaces.type }).from(spaces).where(eq(spaces.id, original.space_id)).limit(1),
    roomReadableByAudience(readers, original.space_id),
    peopleVisibleToAudience(readers, [original.user_id]),
  ]);
  const room = opensSource && source ? `#${source.name}`
    : source && source.type !== 'public' && source.type !== 'private' ? 'a private conversation' : 'a private room';
  const by = author?.name && seenPeople.has(original.user_id) ? ` by ${author.name}` : '';
  return `<p><em>Forwarded from ${room}${by}</em></p>`;
}

/** A forwarded message's text without the lines that say where it came from before: a re-forward says only its own. */
function withoutForwardLabels(original: { content: string; metadata: unknown }): string {
  const metadata = original.metadata as { forwarded?: unknown; forwarded_from?: unknown } | null;
  if (!metadata?.forwarded && !metadata?.forwarded_from) return original.content;
  return original.content.replace(/<p><em>Forwarded from (?:(?!<\/p>).)*<\/em><\/p>/gs, '');
}

// POST /forward — forward a message to another space (must be before /:spaceId)
messageRoutes.post('/forward', async (c) => {
  try {
    const user = c.get('user');
    const { message_id, target_space_id } = await c.req.json();

    if (!message_id || !target_space_id) {
      return c.json({ error: 'message_id and target_space_id required', code: 'VALIDATION_ERROR' }, 400);
    }

    const [found] = await db.select({
      content: messages.content,
      user_id: messages.user_id,
      space_id: messages.space_id,
      metadata: messages.metadata,
      by_defty: eq(users.email, DEFTY_EMAIL),
    }).from(messages)
      .innerJoin(users, eq(users.id, messages.user_id))
      .where(and(eq(messages.id, message_id), eq(messages.org_id, user.org_id), eq(messages.is_deleted, false)))
      .limit(1);

    // A source the caller cannot read answers exactly like a missing one, so
    // the response never confirms that a foreign or private message id exists.
    if (!found || !await requireSpaceMembership(found.space_id, user.id, user.org_id)) {
      return c.json({ error: 'Message not found', code: 'NOT_FOUND' }, 404);
    }

    const isTargetMember = await requireSpaceMembership(target_space_id, user.id, user.org_id);
    if (!isTargetMember) return c.json({ error: 'No access to target space', code: 'FORBIDDEN' }, 403);
    if (await isPrivateDeftySpace(user.org_id, found.space_id) || await isPrivateDeftySpace(user.org_id, target_space_id)) {
      return c.json({ error: 'Private context messages cannot be forwarded', code: 'PRIVATE_CONTEXT_REQUIRED' }, 409);
    }

    const [original] = await withForwardedAnswers(user.org_id, [found]) as [typeof found];
    const forwardedContent = `<blockquote>${withoutForwardLabels(original)}</blockquote>${await forwardLabel(user, original, target_space_id)}`;

    const forwarded = await db.transaction(tx => createNativeChatForward(tx, user, {
      space_id: target_space_id, content: forwardedContent,
      metadata: { forwarded: true, ...(isAnswer(original) ? { forwarded_answer: true } : {}) },
    }));

    const io = getIO();
    if (io && forwarded) {
      const full = await nativeChatForwardBroadcast(db, forwarded.id);

      await emitCurrentMessageToSpaceViewers(io, target_space_id, 'message:new', full);
    }

    return c.json(forwarded, 201);
  } catch (err) {
    if (err instanceof NativeChatForwardError) {
      if (err.code === 'SPACE_ARCHIVED') return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
      return c.json({ error: 'No access to target space', code: err.code },
        err.code === 'PRIVATE_CONTEXT_REQUIRED' ? 409 : 403);
    }
    console.error('Failed to forward message:');
    return c.json({ error: 'Failed to forward', code: 'INTERNAL_ERROR' }, 500);
  }
});

/** The threads among `parentIds` with a reply of somebody else this person has not read. */
async function unreadThreadIds(parentIds: string[], { id: userId, org_id: orgId }: { id: string; org_id: string }): Promise<Set<string>> {
  if (parentIds.length === 0) return new Set();
  // Compared in SQL: a thread marker can be a reply's exact time (microseconds),
  // which a JS Date would cut to the millisecond.
  const unread = await db.select({ parent_id: messages.parent_id })
    .from(messages)
    .where(and(
      eq(messages.org_id, orgId),
      inArray(messages.parent_id, parentIds),
      ne(messages.user_id, userId),
      eq(messages.is_deleted, false),
      isConversationMessageSql(messages.metadata),
      sql`${messages.created_at} > COALESCE((SELECT ${threadReads.last_read_at} FROM ${threadReads}
        WHERE ${threadReads.parent_message_id} = ${messages.parent_id} AND ${threadReads.user_id} = ${userId}), 'epoch'::timestamp)`,
    ))
    .groupBy(messages.parent_id);
  return new Set(unread.flatMap((row) => row.parent_id ?? []));
}

// GET /api/messages/:spaceId — paginated top-level messages
messageRoutes.get('/:spaceId', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('spaceId');

    // Reading: a member of the space, or a member of the workspace (never a
    // guest) reading a public space before joining it.
    const canRead = await canReadSpace(spaceId, user.id, user.org_id);
    if (!canRead) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);

    const cursor = c.req.query('cursor');
    const around = c.req.query('around');
    const limit = Math.min(parseInt(c.req.query('limit') || '50'), 100);

    // "around" mode: fetch messages around a specific message ID
    if (around) {
      const [targetMsg] = await db.select({ created_at: messages.created_at })
        .from(messages).where(and(eq(messages.id, around), eq(messages.space_id, spaceId), eq(messages.org_id, user.org_id))).limit(1);
      if (!targetMsg) {
        return c.json({ messages: [], next_cursor: null });
      }
      const [before, after] = await Promise.all([
        db.select({
          id: messages.id, content: messages.content, space_id: messages.space_id,
          user_id: messages.user_id, parent_id: messages.parent_id, is_pinned: messages.is_pinned,
          is_deleted: messages.is_deleted, edited_at: messages.edited_at, metadata: messages.metadata,
          created_at: messages.created_at, user_name: users.name, user_avatar: avatarInRows(c),
          user_timezone: users.timezone,
          user_kind: users.kind,
        }).from(messages).innerJoin(users, eq(messages.user_id, users.id))
          .where(and(eq(messages.space_id, spaceId), eq(messages.org_id, user.org_id), isNull(messages.parent_id), lte(messages.created_at, targetMsg.created_at)))
          .orderBy(desc(messages.created_at)).limit(25),
        db.select({
          id: messages.id, content: messages.content, space_id: messages.space_id,
          user_id: messages.user_id, parent_id: messages.parent_id, is_pinned: messages.is_pinned,
          is_deleted: messages.is_deleted, edited_at: messages.edited_at, metadata: messages.metadata,
          created_at: messages.created_at, user_name: users.name, user_avatar: avatarInRows(c),
          user_timezone: users.timezone,
          user_kind: users.kind,
        }).from(messages).innerJoin(users, eq(messages.user_id, users.id))
          .where(and(eq(messages.space_id, spaceId), eq(messages.org_id, user.org_id), isNull(messages.parent_id), gt(messages.created_at, targetMsg.created_at)))
          .orderBy(messages.created_at).limit(25),
      ]);
      const combined = [...before.reverse(), ...after];
      // Deduplicate
      const seen = new Set<string>();
      const unique = combined.filter(m => { if (seen.has(m.id)) return false; seen.add(m.id); return true; });
      const messageIds = unique.map(m => m.id);
      const [reactionsMap, replyStatsMap, attachmentsMap] = await Promise.all([
        getReactionsForMessages(messageIds),
        getReplyStats(messageIds),
        getMessageAttachments(messageIds, user.org_id),
      ]);
      const projected = await withAvatars(c, await projectMessagesForViewer(user, unique), 'user_id', 'user_avatar');
      // A deleted message stays in the list as a placeholder, without what it said.
      const result = projected.map(msg => withoutDeletedContent({
        ...msg,
        reactions: reactionsMap.get(msg.id) ?? [],
        reply_count: replyStatsMap.get(msg.id)?.reply_count ?? 0,
        latest_reply_at: replyStatsMap.get(msg.id)?.latest_reply_at ?? null,
        file_ids: (attachmentsMap.get(msg.id) ?? []).map((file) => file.id),
        files: attachmentsMap.get(msg.id) ?? [],
      }));
      return c.json({ messages: result, next_cursor: null });
    }

    const parsedCursor = cursor ? parseHistoryCursor(cursor) : null;
    if (cursor && !parsedCursor) return c.json({ error: 'Invalid cursor', code: 'VALIDATION_ERROR' }, 400);
    const pageScope = and(
      eq(messages.space_id, spaceId),
      eq(messages.org_id, user.org_id),
      isNull(messages.parent_id),
    );
    // A cursor that names a message pages strictly before that row in
    // (created_at, id) order, compared at the row's full stored precision. A
    // plain timestamp cursor (older clients) pages before that instant.
    const cursorRow = parsedCursor?.id
      ? (await db.select({ id: messages.id }).from(messages)
          .where(and(pageScope, eq(messages.id, parsedCursor.id))).limit(1))[0]
      : undefined;
    const whereConditions = cursorRow
      ? and(pageScope, sql`(${messages.created_at}, ${messages.id}) < (
          SELECT cursor_row.created_at, cursor_row.id FROM messages AS cursor_row
          WHERE cursor_row.id = ${cursorRow.id} AND cursor_row.org_id = ${user.org_id})`)
      : parsedCursor
        ? and(pageScope, lt(messages.created_at, parsedCursor.before))
        : pageScope;

    const result = await db.select({
      id: messages.id,
      content: messages.content,
      space_id: messages.space_id,
      user_id: messages.user_id,
      parent_id: messages.parent_id,
      is_pinned: messages.is_pinned,
      is_deleted: messages.is_deleted,
      edited_at: messages.edited_at,
      metadata: messages.metadata,
      created_at: messages.created_at,
      user_name: users.name,
      user_avatar: avatarInRows(c),
      user_timezone: users.timezone,
      user_kind: users.kind,
    })
      .from(messages)
      .innerJoin(users, eq(messages.user_id, users.id))
      .where(whereConditions)
      .orderBy(desc(messages.created_at), desc(messages.id))
      .limit(limit);

    const messageIds = result.map((m) => m.id);

    // Fetch reactions and reply stats in parallel
    const [reactionsMap, replyStatsMap, attachmentsMap] = await Promise.all([
      getReactionsForMessages(messageIds),
      getReplyStats(messageIds),
      getMessageAttachments(messageIds, user.org_id),
    ]);

    // Fetch thread read state for messages with replies
    const msgsWithReplies = messageIds.filter(id => replyStatsMap.has(id) && (replyStatsMap.get(id)?.reply_count ?? 0) > 0);
    const unreadThreads = await unreadThreadIds(msgsWithReplies, user);

    // Merge reactions, reply stats, and thread unread state
    const messagesWithExtras = (await withAvatars(c, await projectMessagesForViewer(user, result), 'user_id', 'user_avatar')).map((msg) => {
      const replyStats = replyStatsMap.get(msg.id);
      const replyCount = replyStats?.reply_count ?? 0;
      const latestReplyAt = replyStats?.latest_reply_at ?? null;
      const hasUnreadThreadReplies = replyCount > 0 && Boolean(latestReplyAt) && unreadThreads.has(msg.id);
      // A deleted message stays in the list as a placeholder, without what it said.
      return withoutDeletedContent({
        ...msg,
        reactions: reactionsMap.get(msg.id) ?? [],
        reply_count: replyCount,
        latest_reply_at: latestReplyAt,
        has_unread_thread_replies: hasUnreadThreadReplies,
        file_ids: (attachmentsMap.get(msg.id) ?? []).map((file) => file.id),
        files: attachmentsMap.get(msg.id) ?? [],
      });
    });

    return c.json({
      messages: messagesWithExtras.reverse(),
      // The oldest returned row (the query is newest-first): following the
      // cursor pages to older messages.
      next_cursor: result.length === limit ? historyCursorFor(result[result.length - 1]) : null,
    });
  } catch (err) {
    console.error('Failed to fetch messages:');
    return c.json({ error: 'Failed to fetch messages', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/messages/:spaceId — send message
messageRoutes.post('/:spaceId', async (c) => {
  let announced: (() => void) | undefined;
  try {
    const user = c.get('user');
    const spaceId = c.req.param('spaceId');
    const body = await c.req.json();
    if (hasReservedPrivateDeftyMetadata(body?.metadata)) return c.json({ error: 'Reserved message metadata', code: 'VALIDATION_ERROR' }, 400);
    if (isMessageTooLong(body?.content)) return c.json(MESSAGE_TOO_LONG_RESPONSE, 400);

    const parsed = sendMessageSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    // Phase 7 invariant — verify membership BEFORE insert. Without this, any
    // authenticated user could POST a message into any space (including
    // cross-org spaces) by passing the foreign space_id in the URL.
    const isMember = await requireSpaceMembership(spaceId, user.id, user.org_id);
    if (!isMember) {
      return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    }
    // An archived space is read-only, as for Defty and MCP posts. A room sealed
    // for private context takes no ordinary message; asked before the insert
    // only: the database seals no room that holds a message, and refuses an
    // ordinary message in a sealed one (app_private_defty_seal_guard).
    const [targetSpace] = await db.select({
      is_archived: spaces.is_archived,
      // Names its columns itself: a select's columns are written without their table.
      is_private_defty: privateDeftySpaceSql(sql.raw('spaces.org_id'), sql.raw('spaces.id')),
    }).from(spaces)
      .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, user.org_id))).limit(1);
    if (!targetSpace || targetSpace.is_archived) return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
    if (targetSpace.is_private_defty) return c.json({ error: 'Use the reviewed private context turn', code: 'PRIVATE_CONTEXT_REQUIRED' }, 409);

    let reply: ReturnType<typeof directReply> = null;
    if (parsed.data.parent_id) {
      const parentMsg = await getVisibleMessage(parsed.data.parent_id, user.org_id, user.id);
      if (!parentMsg || parentMsg.space_id !== spaceId) {
        return c.json({ error: 'Parent message not found', code: 'NOT_FOUND' }, 404);
      }
      const rootId = await threadRootId(parentMsg.id, user.org_id);
      if (rootId !== parentMsg.id) {
        const rootMsg = await getVisibleMessage(rootId, user.org_id, user.id);
        if (!rootMsg || rootMsg.space_id !== spaceId) {
          return c.json({ error: 'Parent message not found', code: 'NOT_FOUND' }, 404);
        }
      }
      parsed.data.parent_id = rootId;
      reply = directReply(parentMsg, parsed.data.parent_id, parsed.data.content, user.id);
    }

    // Normalize plain @defty / @deft / @agent and plain agent-employee aliases
    // into structured mentions (shared with the human MCP tools).
    const normalizedContent = await normalizeChatMentions(user.org_id, parsed.data.content, user.id);

    const attachmentIds = normalizeAttachmentIds(parsed.data.file_ids, normalizedContent);
    if (attachmentIds.length > MAX_MESSAGE_ATTACHMENTS) {
      return c.json({
        error: `A message can include at most ${MAX_MESSAGE_ATTACHMENTS} attachments`,
        code: 'VALIDATION_ERROR',
      }, 400);
    }

    // Documents posted with the message (F13), once each, in the order given.
    const documentIds = [...new Set(parsed.data.document_ids ?? [])];
    // A note card is the card of the document `/note` made: it carries that document.
    const notice = parsed.data.notice ?? null;
    if (notice === 'note_card' && documentIds.length === 0) {
      return c.json({ error: 'A note card carries its document', code: 'VALIDATION_ERROR' }, 400);
    }

    const mentionedUserIds = await resolveMentionedUserIds(normalizedContent, user.org_id);

    // A07: an explicit Defty wake is decided before the insert so the
    // agent-reply job commits in the same transaction as the message. If the
    // job cannot be written, the whole request fails and nothing is committed,
    // so the client can retry (with its Idempotency-Key) instead of being left
    // with a message Defty never sees. Only the job insert joins the
    // transaction; provider/org lookups happen here, broadcasts after commit.
    //
    // Defty dispatch is gated on the org having a usable reasoning provider —
    // not specifically Anthropic. Reasoning is provider-agnostic (anthropic /
    // openai / openrouter / ollama), and the key usually lives in org config,
    // not env. Gating on Anthropic here silently dropped Defty whenever the
    // org ran on OpenAI/etc. with no Anthropic key.
    const deftyWakeInput = {
      orgId: user.org_id, userId: user.id, spaceId, content: normalizedContent,
      mentionedUserIds: reply ? [reply.userId] : mentionedUserIds,
      parentId: parsed.data.parent_id ?? null, notice,
    };
    const deftyWake = await planDeftyWake(deftyWakeInput);

    // A07b: BYOA employee wakes (employee mention, or any post in a dm /
    // agent_conversation an employee belongs to) are resolved before the
    // insert — they depend only on the content, space and membership, not on
    // the uncommitted row — and their agent-employee-message jobs commit in the
    // message transaction. A failed job insert fails the whole request, so the
    // client retries instead of getting 201 for a message no runtime discovers.
    // BYOA delivery must not depend on Deft's own hosted LLM provider: the
    // external runtime already owns its model and pulls work through MCP.
    const employeeWakeTargets = await resolveAgentEmployeeMessageTargets({
      spaceId,
      orgId: user.org_id,
      actorUserId: user.id,
      content: normalizedContent,
      mentionedUserIds: deftyWakeInput.mentionedUserIds,
      notice,
      parentId: parsed.data.parent_id ?? null,
    });

    // Named by a native mention: the durable native publication owns their notice.
    const nativeRecipientIds = nativeMentionRecipients(normalizedContent);

    let messageAttachments: MessageAttachment[] = [];
    let deftyWakeOutcome: DeftyWakeOutcome | null = null;
    // A change of the sender's place in the workspace at the same moment can end the transaction as a deadlock: it runs
    // again, if they may still post here.
    const { value: message, replayed } = await againAfterDeadlock(async (attempt) => {
      if (attempt > 1 && !(await requireSpaceMembership(spaceId, user.id, user.org_id))) {
        throw new NativeCreateError('Not a member of this space', 'FORBIDDEN', 403);
      }
      return nativeCreate({
      orgId: user.org_id, userId: user.id, operation: `message:${spaceId}`,
      key: nativeCreateKey(c.req.header('Idempotency-Key')), payload: parsed.data,
      replay: async (tx, id) => (await tx.select().from(messages).where(and(eq(messages.id, id), eq(messages.org_id, user.org_id), eq(messages.space_id, spaceId), eq(messages.user_id, user.id), eq(messages.is_deleted, false))).limit(1))[0],
      create: async (tx) => {
        // Rule C4: the poster can open every document, checked in this
        // transaction. The message keeps their ids only, never a title, so
        // its answer, its live event and its notifications carry none; each
        // reader's card is read for them (POST /api/documents/cards).
        if (documentIds.length > 0 && !(await canPostDocuments(tx, user.id, user.org_id, documentIds))) {
          throw new DocumentNotVisibleError('You can only post documents you can open');
        }
        const room = await holdRoomForMember(tx, spaceId, user.id);
        if (!room) throw new NativeCreateError('Not a member of this space', 'FORBIDDEN', 403);
        if (room.is_archived) throw new NativeCreateError('This space is archived', 'SPACE_ARCHIVED', 409);
        const [insertedMessage] = await tx.insert(messages).values({
        org_id: user.org_id,
        space_id: spaceId,
        user_id: user.id,
        content: normalizedContent,
        parent_id: parsed.data.parent_id,
        ...(documentIds.length || reply ? { metadata: {
          ...reply?.metadata,
          ...(documentIds.length ? { documents: documentIds.map((id) => ({ id })), ...(notice ? { notice } : {}) } : {}),
        } } : {}),
        }).returning();
        if (!insertedMessage) throw new Error('Message insert returned no row');
        await enqueueNativeMentionPublication(tx, { orgId: user.org_id, userId: user.id },
          { kind: 'message', id: insertedMessage.id }, normalizedContent);
        await enqueueMessageAlerts(tx, {
          orgId: user.org_id, spaceId, messageId: insertedMessage.id, senderId: user.id, mentionedUserIds, nativeRecipientIds, content: normalizedContent,
          parentId: parsed.data.parent_id ?? null,
        });
        announced?.();
        announced = announcingMessage(insertedMessage.id);
        deftyWakeOutcome = await enqueueDeftyWake(tx, deftyWake, { ...deftyWakeInput, messageId: insertedMessage.id, followedByAgent: employeeWakeTargets.followed });
        await enqueueAgentEmployeeMessageJobs(employeeWakeTargets, {
          messageId: insertedMessage.id, spaceId, orgId: user.org_id,
        }, tx);

        if (attachmentIds.length === 0) {
        return insertedMessage;
        }

        const claimedFiles = await tx.update(files)
        .set({ message_id: insertedMessage.id, staged_expires_at: null })
        .where(and(
          inArray(files.id, attachmentIds),
          eq(files.org_id, user.org_id),
          eq(files.uploaded_by, user.id),
          isNull(files.message_id),
          isNull(files.task_id),
          notADriveFileSql(files.id, files.org_id),
        ))
        .returning({
          id: files.id,
          filename: files.filename,
          mime_type: files.mime_type,
          size_bytes: files.size_bytes,
        });

        if (claimedFiles.length !== attachmentIds.length) {
        throw new AttachmentClaimError('One or more attachments are unavailable');
        }

        await tx.insert(messageAttachmentLinks).values(attachmentIds.map((fileId, position) => ({
        org_id: user.org_id,
        message_id: insertedMessage.id,
        file_id: fileId,
        position,
        })));

        const claimedById = new Map(claimedFiles.map((file) => [file.id, file]));
        messageAttachments = attachmentIds.map((id) => toMessageAttachment(claimedById.get(id)!));
        return insertedMessage;
    } }); });
    // Read again with files: their pictures' sizes come with them.
    if (replayed || messageAttachments.length > 0) messageAttachments = (await getMessageAttachments([message.id], user.org_id)).get(message.id) ?? [];

    // Get user info for the broadcast
    const [userData] = await db.select({
      name: users.name,
      avatar_url: users.avatar_url,
      kind: users.kind,
    }).from(users).where(eq(users.id, user.id)).limit(1);

    const messageWithUser = {
      ...message,
      user_name: userData?.name,
      user_avatar: userData?.avatar_url,
      user_kind: userData?.kind,
      reactions: [],
      reply_count: 0,
      latest_reply_at: null,
      file_ids: messageAttachments.map((file) => file.id),
      files: messageAttachments,
    };

    // Only the sender reads this: it is in the answer to them, never in the message or its live event.
    const accessNotice = await mentionNotice(user.org_id, user.id, employeeWakeTargets.refusedUserIds ?? [], normalizedContent);
    const notInRoom = await agentsNotInRoom(user.org_id, user.id, employeeWakeTargets.absent);
    const answer = {
      ...messageWithUser, user_avatar: avatarFor(c, user.id, userData?.avatar_url), ...(accessNotice ? { agent_access_notice: accessNotice } : {}), ...(notInRoom.length > 0 ? { agents_not_in_room: notInRoom } : {}),
    };

    if (replayed) return c.json(answer, 201);

    await announceChatMessage({
      spaceId, message: messageWithUser, typedContent: parsed.data.content, parentId: parsed.data.parent_id ?? null,
    });
    // The people to tell are told by the job queued with the message (message-alerts.ts), from now on.
    announced?.();

    // Defty is the only agent that fires agent-reply. BYOA agent mentions are
    // handled separately (agent-employee-message); we must NOT fire
    // agent-reply for them. Explicit and thread-follow wakes already committed
    // with the message; this only adds the no-provider reply.
    await finishDeftyWake(deftyWakeOutcome, { ...deftyWakeInput, messageId: message!.id });

    // BYOA agent-employee wakes already committed with the message (A07b).

    // Cross-reference detection — check for task keys like PROJ-42 or R9G-1
    if (mentionsTaskKey(normalizedContent)) {
      try {
        await enqueue(QUEUE_NAMES.AGENT_JOBS, 'cross-reference', {
          messageId: message!.id,
          spaceId,
          content: normalizedContent,
          orgId: user.org_id,
          userId: user.id,
        });
      } catch (err) {
        console.error('Failed to enqueue cross-reference job:');
      }
    }

    // A notice (lib/message-notice.ts) records what someone did and asks
    // nothing: it is not observed, so the passive classifier never reads it
    // (CONN-A final review M1; the backfill leaves it out too).
    if (!isAgentSilentNotice(notice)) {
      try {
        await enqueueChatObservation({
          orgId: user.org_id,
          messageId: message!.id,
          spaceId,
          userId: user.id,
        });
      } catch (err) {
        console.error('Failed to enqueue chat observation:');
      }
    }

        // Blocked detection — enqueue alert if someone is blocked
    return c.json(answer, 201);
  } catch (err) {
    if (err instanceof AttachmentClaimError) {
      return c.json({ error: err.message, code: 'ATTACHMENT_NOT_FOUND' }, 404);
    }
    if (err instanceof DocumentNotVisibleError) return c.json({ error: err.message, code: 'DOCUMENT_NOT_VISIBLE' }, 400);
    if (err instanceof NativeCreateError) return c.json({ error: err.message, code: err.code }, err.status);
    if (err instanceof NativeMentionLimitError) return c.json({ error: err.message, code: 'NATIVE_MENTION_LIMIT' }, 400);
    console.error('Failed to send message:');
    return c.json({ error: 'Failed to send message', code: 'INTERNAL_ERROR' }, 500);
  } finally {
    announced?.();
  }
});

// PATCH /api/messages/:id — edit message
messageRoutes.patch('/:id', async (c) => {
  const user = c.get('user');
  const messageId = c.req.param('id');
  const body = await c.req.json();
  if (isMessageTooLong(body?.content)) return c.json(MESSAGE_TOO_LONG_RESPONSE, 400);
  const edit = z.object({ content: z.string().min(1).max(MAX_MESSAGE_CONTENT_LENGTH) }).safeParse(body);
  if (!edit.success) return c.json({ error: 'Valid message content required', code: 'VALIDATION_ERROR' }, 400);
  const { content } = edit.data;
  if (nativeMentionsEnabled()) {
    try { extractNativeMentions(content); }
    catch (error) {
      if (error instanceof NativeMentionLimitError) return c.json({ error: error.message, code: 'NATIVE_MENTION_LIMIT' }, 400);
      throw error;
    }
  }

  const existing = await getVisibleMessage(messageId, user.org_id, user.id);
  if (!existing) {
    return c.json({ error: 'Message not found', code: 'NOT_FOUND' }, 404);
  }
  if (existing.user_id !== user.id) {
    return c.json({ error: 'Forbidden', code: 'FORBIDDEN' }, 403);
  }
  if (existing.space_is_archived) {
    return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
  }
  // With nothing left to show it would be an empty line. Its words may go from a message that has files.
  if (isBlankHtml(content) && !(await getMessageAttachments([messageId], user.org_id)).get(messageId)?.length) {
    return c.json({ error: 'A message can’t be empty. Delete it instead.', code: 'EMPTY_MESSAGE' }, 400);
  }

  const mentionedUserIds = await resolveMentionedUserIds(plainMentionMarkers(content), user.org_id);
  const updated = await againAfterDeadlock(() => db.transaction(async tx => {
    const room = await holdRoomForMember(tx, existing.space_id, user.id);
    if (!room) return undefined;
    if (room.is_archived) return 'archived' as const;
    // The text it replaces is kept with the edit, or neither is: read here, as another edit may have come in between.
    const [before] = await tx.select({ content: messages.content, edited_at: messages.edited_at, created_at: messages.created_at }).from(messages)
      .where(and(eq(messages.id, messageId), eq(messages.org_id, user.org_id), eq(messages.is_deleted, false))).for('no key update');
    if (!before) return undefined;
    await tx.insert(messageVersions).values({ message_id: messageId, content: before.content, edited_at: before.edited_at || before.created_at });
    const [row] = await tx.update(messages).set({ content, edited_at: new Date() })
      .where(and(eq(messages.id, messageId), eq(messages.org_id, user.org_id))).returning();
    await enqueueNativeMentionPublication(tx, { orgId: user.org_id, userId: user.id },
      { kind: 'message', id: messageId }, content);
    await refreshMessageNoticeText(tx, {
      id: messageId, orgId: user.org_id, spaceId: existing.space_id, parentId: existing.parent_id, content, mentionedUserIds,
    });
    return row;
  }));
  if (updated === 'archived') return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
  if (!updated) return c.json({ error: 'Message not found', code: 'NOT_FOUND' }, 404);
  if (!existing.parent_id) await roomMessageEdited({ orgId: user.org_id, spaceId: existing.space_id, messageId });

  const io = getIO();
  if (io) {
    await emitMessageToSpaceViewers(io, { orgId: user.org_id, spaceId: existing.space_id, event: 'message:edited', message: updated });
  }

  const [projected] = await projectMessagesForViewer(user, [updated]);
  return c.json(projected);
});

// DELETE /api/messages/:id — soft delete
messageRoutes.delete('/:id', async (c) => {
  const user = c.get('user');
  const messageId = c.req.param('id');

  const existing = await getVisibleMessage(messageId, user.org_id, user.id);
  if (!existing) {
    return c.json({ error: 'Message not found', code: 'NOT_FOUND' }, 404);
  }
  if (existing.user_id !== user.id) {
    return c.json({ error: 'Forbidden', code: 'FORBIDDEN' }, 403);
  }
  if (existing.space_is_archived) {
    return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
  }

  // An agent's proposal that hangs on this message closes with it: nobody could see it any more.
  const outcome = await againAfterDeadlock(() => db.transaction(async (tx) => {
    const room = await holdRoomForMember(tx, existing.space_id, user.id);
    if (!room) return { status: 'not_found' as const };
    if (room.is_archived) return { status: 'archived' as const };
    const [deleted] = await tx.update(messages)
      .set({ is_deleted: true, is_pinned: false })
      // Of two deletes at once, only one takes the message from the Inbox entries that count it.
      .where(and(eq(messages.id, messageId), eq(messages.org_id, user.org_id), eq(messages.is_deleted, false)))
      .returning({
        parent_id: messages.parent_id,
        // Match getReplyStats exactly, without parsing a zone-less date in the server's local time.
        removed_reply_at: sql<string>`to_char(${messages.created_at}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
      });
    const unpinned = await tx.delete(pinnedMessages)
      .where(and(eq(pinnedMessages.message_id, messageId), eq(pinnedMessages.space_id, existing.space_id)))
      .returning({ id: pinnedMessages.id });
    return {
      status: 'ok' as const,
      deleted,
      unpinned: unpinned.length > 0,
      closedProposals: await closeDeletedMessageProposalsInTx(tx, user.org_id, messageId),
    };
  }));
  if (outcome.status === 'not_found') return c.json({ error: 'Message not found', code: 'NOT_FOUND' }, 404);
  if (outcome.status === 'archived') return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
  const { deleted, unpinned, closedProposals } = outcome;
  await finishLostRoomCancellations(user.org_id, closedProposals);
  await refreshDeliveryLines(user.org_id, { questionId: messageId });
  if (deleted && !deleted.parent_id) await roomMessageDeleted({ orgId: user.org_id, spaceId: existing.space_id, messageId });

  const io = getIO();
  if (io) {
    io.to(`space:${existing.space_id}`).emit('message:deleted', { id: messageId, space_id: existing.space_id });
    if (unpinned) {
      io.to(`space:${existing.space_id}`).emit('pins:updated', { space_id: existing.space_id });
    }
    if (deleted?.parent_id) {
      const stats = (await getReplyStats([deleted.parent_id])).get(deleted.parent_id);
      io.to(`space:${existing.space_id}`).emit('thread:updated', {
        parent_id: deleted.parent_id, removed_reply_at: deleted.removed_reply_at,
        reply_count: stats?.reply_count ?? 0, latest_reply_at: stats?.latest_reply_at ?? null,
      });
    }
  }

  return c.json({ success: true });
});

// POST /api/messages/:id/reactions — add reaction
messageRoutes.post('/:id/reactions', async (c) => {
  try {
    const user = c.get('user');
    const messageId = c.req.param('id');
    const body = await c.req.json();
    const { emoji } = body;

    if (!emoji || typeof emoji !== 'string') {
      return c.json({ error: 'Emoji required', code: 'VALIDATION_ERROR' }, 400);
    }

    const msg = await getVisibleMessage(messageId, user.org_id, user.id);
    if (!msg) {
      return c.json({ error: 'Message not found', code: 'NOT_FOUND' }, 404);
    }
    if (msg.space_is_archived) {
      return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
    }

    const outcome = await againAfterDeadlock(() => db.transaction(async (tx) => {
      const room = await holdRoomForMember(tx, msg.space_id, user.id);
      if (!room) return { status: 'not_found' as const };
      if (room.is_archived) return { status: 'archived' as const };

      // Check if reaction already exists (unique constraint)
      const [existing] = await tx.select()
        .from(reactions)
        .where(
          and(
            eq(reactions.message_id, messageId),
            eq(reactions.user_id, user.id),
            eq(reactions.emoji, emoji),
          )
        )
        .limit(1);

      if (existing) return { status: 'conflict' as const };

      const [reaction] = await tx.insert(reactions).values({
        message_id: messageId,
        user_id: user.id,
        emoji,
      }).returning();
      return { status: 'ok' as const, reaction };
    }));

    if (outcome.status === 'not_found') return c.json({ error: 'Message not found', code: 'NOT_FOUND' }, 404);
    if (outcome.status === 'archived') return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
    if (outcome.status === 'conflict') return c.json({ error: 'Reaction already exists', code: 'CONFLICT' }, 409);

    const io = getIO();
    if (io) {
      io.to(`space:${msg.space_id}`).emit('reaction:added', {
        message_id: messageId,
        emoji,
        user_id: user.id,
      });
    }

    return c.json(outcome.reaction, 201);
  } catch (err) {
    console.error('Failed to add reaction:');
    return c.json({ error: 'Failed to add reaction', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/messages/:id/reactions/:emoji — remove reaction
messageRoutes.delete('/:id/reactions/:emoji', async (c) => {
  try {
    const user = c.get('user');
    const messageId = c.req.param('id');
    let emoji: string;
    try {
      emoji = decodeURIComponent(c.req.param('emoji'));
    } catch {
      return c.json({ error: 'Invalid emoji parameter', code: 'VALIDATION_ERROR' }, 400);
    }

    const msg = await getVisibleMessage(messageId, user.org_id, user.id);
    if (!msg) {
      return c.json({ error: 'Message not found', code: 'NOT_FOUND' }, 404);
    }
    if (msg.space_is_archived) {
      return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
    }

    const outcome = await againAfterDeadlock(() => db.transaction(async (tx) => {
      const room = await holdRoomForMember(tx, msg.space_id, user.id);
      if (!room) return 'not_found' as const;
      if (room.is_archived) return 'archived' as const;

      const deleted = await tx.delete(reactions)
        .where(
          and(
            eq(reactions.message_id, messageId),
            eq(reactions.user_id, user.id),
            eq(reactions.emoji, emoji),
          )
        )
        .returning();
      return deleted.length === 0 ? 'reaction_not_found' as const : 'ok' as const;
    }));

    if (outcome === 'not_found') return c.json({ error: 'Message not found', code: 'NOT_FOUND' }, 404);
    if (outcome === 'archived') return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
    if (outcome === 'reaction_not_found') return c.json({ error: 'Reaction not found', code: 'NOT_FOUND' }, 404);

    const io = getIO();
    if (io) {
      io.to(`space:${msg.space_id}`).emit('reaction:removed', {
        message_id: messageId,
        emoji,
        user_id: user.id,
      });
    }

    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to remove reaction:');
    return c.json({ error: 'Failed to remove reaction', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/messages/:id/thread — get thread replies
messageRoutes.get('/:id/thread', async (c) => {
  try {
    const user = c.get('user');
    const messageId = c.req.param('id');

    const parentMsg = await getVisibleMessage(messageId, user.org_id, user.id, 'read', avatarInRows(c), { allowDeletedThreadRoot: true });
    if (!parentMsg) {
      return c.json({ error: 'Message not found', code: 'NOT_FOUND' }, 404);
    }

    const replies = await db.select({
      id: messages.id,
      content: messages.content,
      space_id: messages.space_id,
      user_id: messages.user_id,
      parent_id: messages.parent_id,
      is_pinned: messages.is_pinned,
      is_deleted: messages.is_deleted,
      edited_at: messages.edited_at,
      metadata: messages.metadata,
      created_at: messages.created_at,
      user_name: users.name,
      user_avatar: avatarInRows(c),
      user_timezone: users.timezone,
      user_kind: users.kind,
    })
      .from(messages)
      .innerJoin(users, eq(messages.user_id, users.id))
      .where(
        and(
          eq(messages.parent_id, messageId),
          eq(messages.org_id, user.org_id),
          eq(messages.space_id, parentMsg.space_id),
        )
      )
      .orderBy(messages.created_at, messages.id);

    // Fetch reactions for parent + replies so deep-linked thread drawers can
    // hydrate from this endpoint without needing the parent message list first.
    const replyIds = replies.map((r) => r.id);
    const attachmentMessageIds = [parentMsg.id, ...replyIds];
    const [reactionsMap, attachmentsMap] = await Promise.all([
      getReactionsForMessages(attachmentMessageIds),
      getMessageAttachments(attachmentMessageIds, user.org_id),
    ]);
    const [projectedParent, ...projectedReplies] = await withAvatars(
      c, await projectMessagesForViewer(user, [parentMsg, ...replies]), 'user_id', 'user_avatar',
    );
    const parentWithReactions = withoutDeletedContent({
      ...projectedParent!,
      reactions: reactionsMap.get(parentMsg.id) ?? [],
      file_ids: (attachmentsMap.get(parentMsg.id) ?? []).map((file) => file.id),
      files: attachmentsMap.get(parentMsg.id) ?? [],
    });

    // A deleted reply stays in the thread as a placeholder, without what it said.
    const repliesWithReactions = projectedReplies.map((reply) => withoutDeletedContent({
      ...reply,
      reactions: reactionsMap.get(reply.id) ?? [],
      file_ids: (attachmentsMap.get(reply.id) ?? []).map((file) => file.id),
      files: attachmentsMap.get(reply.id) ?? [],
    }));

    return c.json({ parent: parentWithReactions, replies: repliesWithReactions });
  } catch (err) {
    console.error('Failed to fetch thread:');
    return c.json({ error: 'Failed to fetch thread', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/messages/:parentId/thread-read — mark thread as read
messageRoutes.post('/:parentId/thread-read', async (c) => {
  try {
    const user = c.get('user');
    const parentId = c.req.param('parentId');

    const parentMsg = await getVisibleMessage(parentId, user.org_id, user.id, 'member', undefined, { allowDeletedThreadRoot: true });
    if (!parentMsg) {
      return c.json({ error: 'Message not found', code: 'NOT_FOUND' }, 404);
    }

    // The dot at the thread follows in each window of this person; never fails the read.
    const tellThreadRead = () => unreadThreadIds([parentId], user).then((unread) => emitToUser(user.org_id, user.id, 'thread:read', {
      parent_id: parentId, space_id: parentMsg.space_id, unread: unread.has(parentId),
    }), () => {});

    // A thread read as replies arrive says how far: the newest reply its screen
    // showed. Read up to that reply, never past it and never back.
    const body = await c.req.json().catch(() => ({})) as { through?: unknown };
    if (body && body.through !== undefined) {
      if (typeof body.through !== 'string') return c.json({ error: 'through must be a reply id', code: 'VALIDATION_ERROR' }, 400);
      const [shown] = await db.select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.id, body.through), eq(messages.parent_id, parentId), eq(messages.org_id, user.org_id)))
        .limit(1);
      if (!shown) return c.json({ error: 'Message not found', code: 'NOT_FOUND' }, 404);
      // The reply's exact time, in SQL (thread unread state is compared in SQL
      // too, so a reply in the same millisecond stays unread).
      const shownAt = sql`(SELECT ${messages.created_at} FROM ${messages} WHERE ${messages.id} = ${shown.id})`;
      await db.insert(threadReads).values({
        user_id: user.id,
        parent_message_id: parentId,
        last_read_at: shownAt,
      }).onConflictDoUpdate({
        target: [threadReads.user_id, threadReads.parent_message_id],
        set: { last_read_at: sql`GREATEST(${threadReads.last_read_at}, ${shownAt})` },
      });
      // A mention read in the thread is seen in the Inbox too (168 M1); never fails the read.
      await markChatMentionsSeen({ orgId: user.org_id, userId: user.id, parentId });
      await tellThreadRead();
      return c.json({ success: true });
    }

    // The whole thread: never before its newest reply, whose time is the database's, and never back.
    const newestAt = sql`(SELECT max(${messages.created_at}) FROM ${messages} WHERE ${messages.parent_id} = ${parentId} AND ${messages.org_id} = ${user.org_id})`;
    const readAt = sql`GREATEST(${sql.param(new Date(), threadReads.last_read_at)}::timestamp, ${newestAt})`;
    await db.insert(threadReads).values({
      user_id: user.id,
      parent_message_id: parentId,
      last_read_at: readAt,
    }).onConflictDoUpdate({
      target: [threadReads.user_id, threadReads.parent_message_id],
      set: { last_read_at: sql`GREATEST(${threadReads.last_read_at}, ${readAt})` },
    });
    await markChatMentionsSeen({ orgId: user.org_id, userId: user.id, parentId });
    await tellThreadRead();

    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to mark thread read:');
    return c.json({ error: 'Failed to mark thread read', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/messages/:id/history — get edit history
messageRoutes.get('/:id/history', async (c) => {
  try {
    const user = c.get('user');
    const messageId = c.req.param('id');

    const msg = await getVisibleMessage(messageId, user.org_id, user.id, 'read');
    if (!msg) {
      return c.json({ error: 'Message not found', code: 'NOT_FOUND' }, 404);
    }

    const versions = await db.select({
      id: messageVersions.id,
      content: messageVersions.content,
      edited_at: messageVersions.edited_at,
    }).from(messageVersions)
      .where(eq(messageVersions.message_id, messageId))
      .orderBy(desc(messageVersions.edited_at));

    return c.json({ versions });
  } catch (err) {
    console.error('Failed to fetch message history:');
    return c.json({ error: 'Failed to fetch history', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /:spaceId/read-receipts — get read positions for all members
messageRoutes.get('/:spaceId/read-receipts', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('spaceId');

    // Reading: a member of the space, or a member of the workspace (never a
    // guest) reading a public space before joining it.
    const canRead = await canReadSpace(spaceId, user.id, user.org_id);
    if (!canRead) {
      return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    }

    const receipts = await db.select({
      user_id: spaceMembers.user_id,
      user_name: users.name,
      user_avatar: avatarColumn(c),
      last_read_at: spaceMembers.last_read_at,
      last_read_message_id: spaceMembers.last_read_message_id,
      show_read_receipts: users.show_read_receipts,
    })
      .from(spaceMembers)
      .innerJoin(users, eq(spaceMembers.user_id, users.id))
      .where(eq(spaceMembers.space_id, spaceId));

    // Filter out users who have disabled read receipts
    const visible = receipts.filter(r => r.show_read_receipts);

    return c.json({ receipts: visible });
  } catch (err) {
    console.error('Failed to fetch read receipts:');
    return c.json({ error: 'Failed to fetch read receipts', code: 'INTERNAL_ERROR' }, 500);
  }
});
