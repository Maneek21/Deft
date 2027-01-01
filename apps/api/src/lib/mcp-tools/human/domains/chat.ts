import { and, desc, eq, sql } from 'drizzle-orm';
import { announceChatMessage } from '../../../announce-chat-message.js';
import { db } from '../../../db.js';
import { messageAuthorForAgentsSql } from '../../../message-author-for-agents.js';
import { isMessageTooLong, MESSAGE_TOO_LONG_ERROR } from '@deft/shared';
import { announcingMessage, enqueueMessageAlerts } from '../../../message-alerts.js';
import { enqueueNativeMentionPublication, nativeMentionRecipients } from '../../../native-mentions.js';
import { messages, spaceMembers, spaces, users } from '@deft/db/schema';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { holdRoomForMember, readableSpaceSql } from '../../../space-membership.js';
import { directReply, isNotHiddenMessageSql } from '../../../thread-turns.js';
import { threadRootId } from '../../../thread-root.js';
import { dispatchAgentEmployeeMessage, resolveAgentEmployeeMessageTargets } from '../../../dispatch-agent-message.js';
import { projectMessagesForViewer } from '../../../agent-message-run-details.js';
import {
  enqueueDeftyWake,
  finishDeftyWake,
  normalizeChatMentions,
  planDeftyWake,
  resolveMentionedUserIds,
  type DeftyWakeOutcome,
} from '../../../defty-wake.js';
import { emailFor, peopleViewer } from '../../../people-visibility.js';
import { toPlainText } from '../../../plain-text.js';
import {
  type HumanToolContext,
  requireScope,
  userCanSeeSpace,
  userIsSpaceMember,
  parseOptionalDate,
  cleanSnippet,
  resolveActiveMember,
  resolveVisibleSpace,
  type HumanToolDescriptor,
} from '../shared.js';
import { isAlreadyCompletedReceipt, withIdempotency } from '../idempotency.js';

async function findOrCreateHumanDmSpace(ctx: HumanToolContext, otherUserId: string): Promise<string> {
  const existing = await db.execute(sql`
    SELECT s.id
    FROM spaces s
    WHERE s.org_id = ${ctx.org_id}
      AND s.type = 'dm'
      AND s.is_archived = false
      AND EXISTS (SELECT 1 FROM space_members WHERE space_id = s.id AND user_id = ${ctx.user_id})
      AND EXISTS (SELECT 1 FROM space_members WHERE space_id = s.id AND user_id = ${otherUserId})
      AND (SELECT count(*) FROM space_members WHERE space_id = s.id) = ${otherUserId === ctx.user_id ? 1 : 2}
    LIMIT 1
  `);
  const existingId = ((existing as any).rows ?? [])[0]?.id;
  if (existingId) return existingId;

  const [other] = await db.select({ name: users.name }).from(users).where(eq(users.id, otherUserId)).limit(1);
  const [me] = await db.select({ name: users.name }).from(users).where(eq(users.id, ctx.user_id)).limit(1);
  const [space] = await db
    .insert(spaces)
    .values({
      org_id: ctx.org_id,
      name: [me?.name ?? 'Me', other?.name ?? 'Member'].sort().join(', '),
      type: 'dm',
      created_by: ctx.user_id,
    })
    .returning();
  await db
    .insert(spaceMembers)
    .values([
      { space_id: space!.id, user_id: ctx.user_id },
      { space_id: space!.id, user_id: otherUserId },
    ])
    .onConflictDoNothing();
  return space!.id;
}

/**
 * Saves a message this person's app posts, with the notices of it queued in the
 * same transaction (lib/message-alerts.ts), as the web route does for a typed
 * one. `write` inserts it with what goes with it. Without a seat in the room,
 * held until the commit as on the web route, or in an archived room, nothing
 * is saved and the reason comes back.
 */
async function saveMessage<T>(
  ctx: HumanToolContext, spaceId: string, content: string, mentionedUserIds: string[],
  values: Pick<typeof messages.$inferInsert, 'parent_id' | 'metadata'>,
  write: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0], message: typeof messages.$inferSelect) => Promise<T>,
): Promise<{ row: typeof messages.$inferSelect; written: T; announced: () => void } | string> {
  let announced = () => {};
  try {
    const saved = await db.transaction(async (tx) => {
      const room = await holdRoomForMember(tx, spaceId, ctx.user_id);
      if (!room) return 'user is not a member of this space';
      if (room.is_archived) return 'this space is archived';
      const [row] = await tx.insert(messages).values({ org_id: ctx.org_id, space_id: spaceId, user_id: ctx.user_id, content, ...values }).returning();
      if (!row) throw new Error('Message insert returned no row');
      await enqueueNativeMentionPublication(tx, { orgId: ctx.org_id, userId: ctx.user_id }, { kind: 'message', id: row.id }, content);
      await enqueueMessageAlerts(tx, {
        orgId: ctx.org_id, spaceId, messageId: row.id, senderId: ctx.user_id, mentionedUserIds, nativeRecipientIds: nativeMentionRecipients(content), content,
        parentId: row.parent_id,
      });
      announced = announcingMessage(row.id);
      return { row, written: await write(tx, row) };
    });
    return typeof saved === 'string' ? saved : { ...saved, announced };
  } catch (error) {
    announced();
    throw error;
  }
}

/**
 * Shows a message this person's app just saved, as the web route does for a
 * typed one (lib/announce-chat-message.ts). Called after the commit, inside
 * the idempotent request, so a replay announces nothing. The message is saved
 * whatever happens here: a failure is logged, never answered. For a room made
 * just now, the unread signal is also what tells the other person's page of
 * the room (web hooks/use-live-unread.ts).
 */
async function announceSavedMessage(ctx: HumanToolContext, message: typeof messages.$inferSelect, typedContent: string): Promise<void> {
  try {
    const [space] = await db.select({ is_archived: spaces.is_archived }).from(spaces)
      .where(and(eq(spaces.id, message.space_id), eq(spaces.org_id, ctx.org_id))).limit(1);
    // The web route takes no message in an archived room, so nobody hears of one.
    if (!space || space.is_archived) return;
    const [sender] = await db.select({ name: users.name, avatar_url: users.avatar_url, kind: users.kind })
      .from(users).where(eq(users.id, ctx.user_id)).limit(1);
    await announceChatMessage({
      spaceId: message.space_id,
      message: {
        ...message, user_name: sender?.name, user_avatar: sender?.avatar_url, user_kind: sender?.kind,
        reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [], files: [],
      },
      typedContent, parentId: message.parent_id,
    });
  } catch {
    console.error('[mcp] a saved chat message could not be announced');
  }
}

/** A message-write replay proves the write, not permission to read its old body. */
async function currentMessageWriteResult(result: ToolResult, ctx: HumanToolContext): Promise<ToolResult> {
  if (result.isError) return result;
  let payload: Record<string, unknown>;
  try { payload = JSON.parse(result.content[0]?.text ?? 'null'); } catch { return errorResult('Message not found'); }
  // A guest's replay receipt names no message (replayForViewer).
  if (isAlreadyCompletedReceipt(payload)) return result;
  if (!payload || typeof payload.id !== 'string') return errorResult('Message not found');
  const [message] = await db.select().from(messages).where(and(
    eq(messages.id, payload.id), eq(messages.org_id, ctx.org_id), eq(messages.is_deleted, false),
    readableSpaceSql(ctx.user_id, messages.space_id, messages.org_id),
  )).limit(1);
  if (!message) return errorResult('Message not found');
  const [projected] = await projectMessagesForViewer({ id: ctx.user_id, org_id: ctx.org_id, role: ctx.role }, [message]);
  return textResult({ ...payload, ...projected });
}

export async function humanMessagePost(args: { space_id?: string; content?: string; parent_id?: string; idempotency_key?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:messages');
  if (scopeError) return scopeError;
  if (!args.space_id) return errorResult('message_post requires space_id');
  const spaceId = args.space_id;
  if (isMessageTooLong(args.content)) return errorResult(MESSAGE_TOO_LONG_ERROR);
  const rawContent = typeof args.content === 'string' ? args.content.trim() : '';
  if (!rawContent) return errorResult('message_post requires content');
  const result = await withIdempotency('message_post', args, ctx, async (saveReceipt) => {
    if (!(await userCanSeeSpace(ctx, spaceId))) return errorResult('message_post: space not found or not visible to user');
    if (!(await userIsSpaceMember(ctx, spaceId))) return errorResult('message_post: user is not a member of this space');
    let reply: ReturnType<typeof directReply> = null;
    let parentId: string | null = null;
    if (args.parent_id) {
      const [parent] = await db
        .select({ id: messages.id, space_id: messages.space_id, user_id: messages.user_id, metadata: messages.metadata })
        .from(messages)
        .where(and(eq(messages.id, args.parent_id), eq(messages.org_id, ctx.org_id), eq(messages.is_deleted, false), isNotHiddenMessageSql(messages.metadata)))
        .limit(1);
      if (!parent || parent.space_id !== spaceId) return errorResult('message_post: parent message not found in target space');
      parentId = await threadRootId(parent.id, ctx.org_id);
      reply = directReply(parent, parentId, rawContent, ctx.user_id);
    }
    // Same mention normalisation as the web route, before storage and the wake decision.
    const content = await normalizeChatMentions(ctx.org_id, rawContent, ctx.user_id);
    const mentionedUserIds = await resolveMentionedUserIds(content, ctx.org_id);
    // A08: wake Defty under exactly the web route's conditions (lib/defty-wake.ts).
    const deftyWakeInput = {
      orgId: ctx.org_id, userId: ctx.user_id, spaceId, content, parentId,
      mentionedUserIds: reply ? [reply.userId] : mentionedUserIds,
    };
    const deftyWake = await planDeftyWake(deftyWakeInput);
    const agentTargets = await resolveAgentEmployeeMessageTargets({ ...deftyWakeInput, actorUserId: ctx.user_id });
    let deftyWakeOutcome: DeftyWakeOutcome | null = null;
    const saved = await saveMessage(ctx, spaceId, content, mentionedUserIds, { parent_id: parentId, ...(reply ? { metadata: reply.metadata } : {}) }, async (tx, inserted) => {
      deftyWakeOutcome = await enqueueDeftyWake(tx, deftyWake, { ...deftyWakeInput, messageId: inserted.id, followedByAgent: agentTargets.followed });
      const receipt = textResult({ id: inserted.id });
      await saveReceipt(tx, receipt);
      return receipt;
    });
    if (typeof saved === 'string') return errorResult(`message_post: ${saved}`);
    const { row, written: receipt, announced } = saved;
    try {
      await dispatchAgentEmployeeMessage({
        messageId: row.id,
        spaceId,
        orgId: ctx.org_id,
        actorUserId: ctx.user_id,
        content,
        mentionedUserIds: deftyWakeInput.mentionedUserIds,
        parentId,
        targets: agentTargets,
      });
      await announceSavedMessage(ctx, row, rawContent);
    } finally {
      announced();
    }
    // After the message itself, so Defty's no-provider answer is shown below it.
    await finishDeftyWake(deftyWakeOutcome, { ...deftyWakeInput, messageId: row.id });
    return receipt;
  });
  return currentMessageWriteResult(result, ctx);
}

type HumanSendMessageArgs = {
  target?: Record<string, unknown>;
  space_id?: string;
  space_name?: string;
  thread_id?: string;
  parent_id?: string;
  user_id?: string;
  email?: string;
  person_name?: string;
  content?: string;
  idempotency_key?: string;
};

export async function humanSendMessage(args: HumanSendMessageArgs, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:messages');
  if (scopeError) return scopeError;
  if (isMessageTooLong(args.content)) return errorResult(MESSAGE_TOO_LONG_ERROR);
  const rawContent = typeof args.content === 'string' ? args.content.trim() : '';
  if (!rawContent) return errorResult('send_message requires content');

  const result = await withIdempotency('send_message', args, ctx, async (saveReceipt) => {
    // Same mention normalisation as the web route, before any write (including
    // creating a DM space), storage and the wake decision.
    const content = await normalizeChatMentions(ctx.org_id, rawContent, ctx.user_id);
    const target = args.target && typeof args.target === 'object' && !Array.isArray(args.target)
      ? args.target
      : {};
    const directSpace = {
      space_id: args.space_id ?? (typeof target.space_id === 'string' ? target.space_id : undefined),
      space_name: args.space_name ?? (typeof target.space_name === 'string' ? target.space_name : undefined),
    };
    const threadId = args.thread_id ?? args.parent_id ?? (typeof target.thread_id === 'string' ? target.thread_id : undefined) ?? (typeof target.parent_id === 'string' ? target.parent_id : undefined);

    let spaceId: string | null = null;
    let spaceName: string | null = null;
    let reply: ReturnType<typeof directReply> = null;
    let parentId: string | null = null;
    let targetKind: 'space' | 'thread' | 'dm' = 'space';
    let targetUser: { id: string; name: string | null; email: string | null } | null = null;

    if (threadId) {
      const [parent] = await db
        .select({ id: messages.id, space_id: messages.space_id, user_id: messages.user_id, metadata: messages.metadata })
        .from(messages)
        .where(and(eq(messages.id, threadId), eq(messages.org_id, ctx.org_id), eq(messages.is_deleted, false), isNotHiddenMessageSql(messages.metadata)))
        .limit(1);
      if (!parent || !(await userCanSeeSpace(ctx, parent.space_id))) return errorResult('send_message: thread not found or not visible to user');
      if (!(await userIsSpaceMember(ctx, parent.space_id))) return errorResult('send_message: user is not a member of the thread space');
      const [space] = await db.select({ name: spaces.name }).from(spaces).where(eq(spaces.id, parent.space_id)).limit(1);
      spaceId = parent.space_id;
      spaceName = space?.name ?? null;
      parentId = await threadRootId(parent.id, ctx.org_id);
      reply = directReply(parent, parentId, rawContent, ctx.user_id);
      targetKind = 'thread';
    } else if (directSpace.space_id || directSpace.space_name) {
      const spaceResult = await resolveVisibleSpace(ctx, directSpace);
      if (spaceResult.error) return spaceResult.error;
      if (!spaceResult.space) return errorResult('send_message: space not found');
      if (!(await userIsSpaceMember(ctx, spaceResult.space.id))) return errorResult('send_message: user is not a member of this space');
      spaceId = spaceResult.space.id;
      spaceName = spaceResult.space.name;
      targetKind = 'space';
    } else {
      const memberResult = await resolveActiveMember(ctx, {
        user_id: args.user_id ?? (typeof target.user_id === 'string' ? target.user_id : undefined),
        email: args.email ?? (typeof target.email === 'string' ? target.email : undefined),
        name: args.person_name ?? (typeof target.person_name === 'string' ? target.person_name : undefined) ?? (typeof target.name === 'string' ? target.name : undefined),
        label: 'send_message target',
      });
      if (memberResult.error) return memberResult.error;
      targetUser = memberResult.user;
      if (!targetUser) return errorResult('send_message requires a space, thread, or person target');
      spaceId = await findOrCreateHumanDmSpace(ctx, targetUser.id);
      const [space] = await db.select({ name: spaces.name }).from(spaces).where(eq(spaces.id, spaceId)).limit(1);
      spaceName = space?.name ?? null;
      targetKind = 'dm';
    }

    const mentionedUserIds = await resolveMentionedUserIds(content, ctx.org_id);
    // A08: wake Defty under exactly the web route's conditions (lib/defty-wake.ts).
    const deftyWakeInput = {
      orgId: ctx.org_id, userId: ctx.user_id, spaceId: spaceId!, content, parentId,
      mentionedUserIds: reply ? [reply.userId] : mentionedUserIds,
    };
    const deftyWake = await planDeftyWake(deftyWakeInput);
    const agentTargets = await resolveAgentEmployeeMessageTargets({ ...deftyWakeInput, actorUserId: ctx.user_id });
    let deftyWakeOutcome: DeftyWakeOutcome | null = null;
    const saved = await saveMessage(ctx, spaceId!, content, mentionedUserIds, { parent_id: parentId, ...(reply ? { metadata: reply.metadata } : {}) }, async (tx, inserted) => {
      deftyWakeOutcome = await enqueueDeftyWake(tx, deftyWake, { ...deftyWakeInput, messageId: inserted.id, followedByAgent: agentTargets.followed });
      const receipt = textResult({
        id: inserted.id,
        target_kind: targetKind,
        target_user_id: targetUser?.id ?? null,
        target_user_name: targetUser?.name ?? null,
        target_user_email: targetUser?.email ?? null,
        space_name: spaceName,
        url: `/chat?space=${encodeURIComponent(spaceId!)}&message=${encodeURIComponent(inserted.id)}`,
      });
      await saveReceipt(tx, receipt);
      return receipt;
    });
    if (typeof saved === 'string') return errorResult(`send_message: ${saved}`);
    const { row, written: receipt, announced } = saved;
    try {
      await dispatchAgentEmployeeMessage({
        messageId: row.id,
        spaceId: spaceId!,
        orgId: ctx.org_id,
        actorUserId: ctx.user_id,
        content,
        mentionedUserIds: deftyWakeInput.mentionedUserIds,
        parentId,
        targets: agentTargets,
      });
      await announceSavedMessage(ctx, row, rawContent);
    } finally {
      announced();
    }
    // After the message itself, so Defty's no-provider answer is shown below it.
    await finishDeftyWake(deftyWakeOutcome, { ...deftyWakeInput, messageId: row.id });

    return receipt;
  });
  return currentMessageWriteResult(result, ctx);
}

export async function humanThreadFetch(args: { parent_message_id?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:messages');
  if (scopeError) return scopeError;
  if (!args.parent_message_id) return errorResult('thread_fetch requires parent_message_id');
  const [parent] = await db.select().from(messages).where(and(eq(messages.id, args.parent_message_id), eq(messages.org_id, ctx.org_id), eq(messages.is_deleted, false), isNotHiddenMessageSql(messages.metadata))).limit(1);
  if (!parent || !(await userCanSeeSpace(ctx, parent.space_id))) return errorResult('thread_fetch: thread not visible');
  const replies = await db.select().from(messages).where(and(eq(messages.parent_id, parent.id), eq(messages.org_id, ctx.org_id), eq(messages.is_deleted, false), isNotHiddenMessageSql(messages.metadata))).orderBy(desc(messages.created_at)).limit(Math.min(Math.max(1, args.limit ?? 100), 200));
  const [projectedParent, ...projectedReplies] = await projectMessagesForViewer(
    { id: ctx.user_id, org_id: ctx.org_id, role: ctx.role }, [parent, ...replies.reverse()]);
  return textResult({ parent: projectedParent, replies: projectedReplies });
}

type HumanMessagesRecentArgs = {
  space_id?: string;
  space_name?: string;
  author_user_id?: string;
  author_name?: string;
  mentions_me?: boolean;
  since?: string;
  until?: string;
  limit?: number;
};

/** The start of the text without its markup, when it has any: plain text is sent once, as the content. */
function plainSnippet(content: unknown): { snippet?: string } {
  const text = String(content ?? '');
  return toPlainText(text) === text.replace(/\s+/g, ' ').trim() ? {} : { snippet: cleanSnippet(text) };
}

export async function humanMessagesRecent(args: HumanMessagesRecentArgs, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:messages');
  if (scopeError) return scopeError;

  const spaceResult = await resolveVisibleSpace(ctx, args);
  if (spaceResult.error) return spaceResult.error;

  const authorResult = await resolveActiveMember(ctx, {
    user_id: args.author_user_id,
    name: args.author_name,
    label: 'messages_recent author',
  });
  if (authorResult.error) return authorResult.error;

  const since = parseOptionalDate(args.since, 'since');
  if (since && 'content' in since) return since;
  const until = parseOptionalDate(args.until, 'until');
  if (until && 'content' in until) return until;

  const [me] = await db.select({ name: users.name }).from(users).where(eq(users.id, ctx.user_id)).limit(1);
  const mentionPattern = me?.name ? `%${me.name.toLowerCase()}%` : null;
  const limit = Math.min(Math.max(1, args.limit ?? 50), 100);

  const rows = await db.execute(sql`
    SELECT
      m.id,
      m.space_id,
      s.name AS space_name,
      s.type AS space_type,
      m.user_id,
      ${messageAuthorForAgentsSql('m', 'u')} AS user_name,
      u.email AS user_email,
      m.content,
      m.parent_id,
      m.created_at,
      m.updated_at
    FROM messages m
    JOIN spaces s ON s.id = m.space_id AND s.org_id = ${ctx.org_id}
    JOIN users u ON u.id = m.user_id
    LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ${ctx.user_id}
    WHERE m.org_id = ${ctx.org_id}
      AND m.is_deleted = false
      AND ${isNotHiddenMessageSql(sql`m.metadata`)}
      AND s.is_archived = false
      AND ${readableSpaceSql(ctx.user_id, sql`s.id`, sql`s.org_id`)}
      AND (${spaceResult.space ? sql`m.space_id = ${spaceResult.space.id}` : sql`true`})
      AND (${authorResult.user ? sql`m.user_id = ${authorResult.user.id}` : sql`true`})
      AND (${since instanceof Date ? sql`m.created_at >= ${since}` : sql`true`})
      AND (${until instanceof Date ? sql`m.created_at <= ${until}` : sql`true`})
      AND (${args.mentions_me === true
        ? sql`(m.content ILIKE ${`%${ctx.user_id}%`} OR lower(m.content) LIKE ${mentionPattern ?? `%${ctx.user_id.toLowerCase()}%`})`
        : sql`true`})
    ORDER BY m.created_at DESC
    LIMIT ${limit}
  `);

  const messagesRows = ((rows as any).rows ?? []) as Array<Record<string, unknown>>;
  // A guest sees no email address but their own (lib/people-visibility.ts).
  const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
  return textResult({
    count: messagesRows.length,
    messages: messagesRows.map((row) => ({
      ...row,
      user_email: emailFor(viewer, row.user_id as string | null, (row.user_email as string | null) ?? null),
      ...plainSnippet(row.content),
      url: `/chat?space=${encodeURIComponent(String(row.space_id))}&message=${encodeURIComponent(String(row.id))}`,
    })),
  });
}

export async function humanMessagesSearch(args: { query?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:messages');
  if (scopeError) return scopeError;
  const query = (args.query ?? '').trim().toLowerCase();
  if (!query) return errorResult('messages_search requires query');
  const pattern = `%${query}%`;
  const rows = await db.execute(sql`
    SELECT m.id, m.space_id, s.name AS space_name, m.user_id, ${messageAuthorForAgentsSql('m', 'u')} AS user_name, m.content, m.parent_id, m.created_at
    FROM messages m
    JOIN spaces s ON s.id = m.space_id AND s.org_id = ${ctx.org_id}
    JOIN users u ON u.id = m.user_id
    LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ${ctx.user_id}
    WHERE m.org_id = ${ctx.org_id}
      AND m.is_deleted = false
      AND lower(m.content) LIKE ${pattern}
      AND ${readableSpaceSql(ctx.user_id, sql`s.id`, sql`s.org_id`)}
    ORDER BY m.created_at DESC
    LIMIT ${Math.min(Math.max(1, args.limit ?? 20), 50)}
  `);
  return textResult((rows as any).rows ?? []);
}

export const chatTools: HumanToolDescriptor[] = [
  {
    name: 'message_post', order: 48, mode: 'write', modeOrder: 16,
    scope: 'write:messages', scopeOrder: 40,
    handler: humanMessagePost,
  },
  {
    name: 'thread_fetch', order: 49, mode: 'read', modeOrder: 29,
    scope: 'read:messages', scopeOrder: 25,
    handler: humanThreadFetch,
  },
  {
    name: 'messages_recent', order: 55, mode: 'read', modeOrder: 36,
    scope: 'read:messages', scopeOrder: 26,
    handler: humanMessagesRecent,
    schemaOrder: 38,
    schema: () => ({
      name: 'messages_recent',
      title: 'Get Recent Deft Messages',
      description: 'Fetch recent visible chat messages without requiring a keyword. Use this when search is too narrow or the user asks for recent/unread context. Human personal-MCP read: requires read:messages.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          space_id: { type: 'string' },
          space_name: { type: 'string' },
          author_user_id: { type: 'string' },
          author_name: { type: 'string' },
          mentions_me: { type: 'boolean' },
          since: { type: 'string' },
          until: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
      },
    }),
  },
  {
    name: 'messages_search', order: 56, mode: 'read', modeOrder: 37,
    scope: 'read:messages', scopeOrder: 27,
    handler: humanMessagesSearch,
  },
  {
    name: 'send_message', order: 64, mode: 'write', modeOrder: 17,
    scope: 'write:messages', scopeOrder: 41,
    handler: humanSendMessage,
  },
];
