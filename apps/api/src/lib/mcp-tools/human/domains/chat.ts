import { isPrivateDeftySpace } from '../../../app-private-defty-message-guard.js';
import { getActiveOrgMembership } from '../../../org-membership.js';
import { resolveHumanSpace } from './people.js';
import { currentRoomNameSql, liveRoomPersonSql, activeHumanMemberSql, withCheckedReceipt } from './tasks.js';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db, type DbTransaction } from '../../../db.js';
import { messageAuthorForAgentsSql } from '../../../message-author-for-agents.js';
import { isMessageTooLong, MESSAGE_TOO_LONG_ERROR } from '@deft/shared';
import { enqueueNativeMentionPublication } from '../../../native-mentions.js';
import { messages, orgMembers, spaceMembers, spaces, users } from '@deft/db/schema';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { readableSpaceSql } from '../../../space-membership.js';
import { threadRootId } from '../../../thread-root.js';
import { dispatchAgentEmployeeMessage } from '../../../dispatch-agent-message.js';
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
import {
  type HumanToolContext,
  requireScope,
  userCanSeeSpace,
  parseOptionalDate,
  cleanSnippet,
  resolveActiveMember,
  type HumanToolDescriptor,
} from '../shared.js';
import { isAlreadyCompletedReceipt } from '../idempotency.js';

// Wake planning reads the committed DM. Lock both people while finding or
// creating it, then check and lock delivery access again in the message write.
async function findOrCreateHumanDmSpace(ctx: HumanToolContext, otherUserId: string) {
  if (otherUserId === ctx.user_id) return null;
  // Both directions share one lock. The lookup must be a separate statement
  // so READ COMMITTED sees a conversation committed while this call waited.
  const pairKey = JSON.stringify(['human-dm', ctx.org_id, ...[ctx.user_id, otherUserId].sort()]);
  return db.transaction(async tx => {
    const {rows: [pair]} = await tx.execute<{sender_name: string | null; recipient_name: string | null}>(sql`
      SELECT me.name AS sender_name, other_person.name AS recipient_name,
        pg_advisory_xact_lock(hashtextextended(${pairKey}, 0)) AS pair_lock
      FROM org_members sender JOIN org_members recipient ON recipient.org_id = sender.org_id
      JOIN users me ON me.id = sender.user_id JOIN users other_person ON other_person.id = recipient.user_id
      WHERE sender.org_id = ${ctx.org_id} AND sender.user_id = ${ctx.user_id} AND sender.is_active
        AND recipient.user_id = ${otherUserId} AND recipient.is_active
        AND ${liveRoomPersonSql(ctx.org_id, 'other_person', true)}
        AND (sender.role <> 'guest' OR EXISTS (
          SELECT 1 FROM space_members mine JOIN spaces shared ON shared.id = mine.space_id
          JOIN space_members theirs ON theirs.space_id = mine.space_id
          WHERE shared.org_id = sender.org_id AND mine.user_id = sender.user_id AND theirs.user_id = recipient.user_id
          FOR SHARE OF mine, theirs, shared
        ))
      FOR SHARE OF sender, recipient
    `);
    if (!pair) return null;
    const {rows: [existing]} = await tx.execute<{id: string}>(sql`
      SELECT s.id FROM spaces s
      JOIN space_members mine ON mine.space_id = s.id AND mine.user_id = ${ctx.user_id}
      JOIN space_members theirs ON theirs.space_id = s.id AND theirs.user_id = ${otherUserId}
      WHERE s.org_id = ${ctx.org_id} AND s.type = 'dm' AND NOT s.is_archived
        AND (SELECT count(*) FROM space_members WHERE space_id = s.id) = 2
      LIMIT 1 FOR SHARE OF s, mine, theirs
    `);
    if (existing) return existing;
    const [space] = await tx.insert(spaces).values({
      org_id: ctx.org_id, type: 'dm', created_by: ctx.user_id,
      name: [pair.sender_name ?? 'Me', pair.recipient_name ?? 'Member'].sort().join(', '),
    }).returning({id: spaces.id});
    if (!space) throw new Error('Could not create conversation');
    await tx.insert(spaceMembers).values([ctx.user_id, otherUserId].map(user_id => ({space_id: space.id, user_id})));
    return space;
  });
}

async function roomWriteRefusal(ctx: HumanToolContext, spaceId: string, missing: string) {
  const [room] = await db.select({archived: spaces.is_archived}).from(spaceMembers)
    .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
    .where(and(eq(spaces.org_id, ctx.org_id), eq(spaces.id, spaceId), eq(spaceMembers.user_id, ctx.user_id), activeHumanMemberSql(ctx)))
    .limit(1);
  if (!room) return errorResult(missing);
  if (room.archived) return errorResult('This space is archived');
  return null;
}

async function lockDelivery(tx: DbTransaction, ctx: HumanToolContext, spaceId: string, parentId: string | null, recipient?: string) {
  const ids = recipient ? [ctx.user_id, recipient] : [ctx.user_id];
  const rows = await tx.select({user: spaceMembers.user_id}).from(spaces)
    .innerJoin(spaceMembers, eq(spaceMembers.space_id, spaces.id))
    .innerJoin(orgMembers, and(eq(orgMembers.org_id, spaces.org_id), eq(orgMembers.user_id, spaceMembers.user_id)))
    .where(and(eq(spaces.org_id, ctx.org_id), eq(spaces.id, spaceId), eq(orgMembers.is_active, true),
      inArray(spaceMembers.user_id, ids),
      eq(spaces.is_archived, false),
      recipient ? and(eq(spaces.type, 'dm'), sql`(${spaceMembers.user_id} <> ${recipient} OR EXISTS (
        SELECT 1 FROM users dm_target WHERE dm_target.id = ${recipient}
          AND ${liveRoomPersonSql(ctx.org_id, 'dm_target', true)} FOR SHARE))`) : undefined,
      parentId ? sql`EXISTS (SELECT 1 FROM messages parent WHERE parent.id = ${parentId}
        AND parent.space_id = ${spaces.id} AND parent.org_id = ${spaces.org_id} AND NOT parent.is_deleted FOR SHARE)` : undefined))
    .for('share');
  return rows.length === ids.length;
}

function messageReference(result: ToolResult, send = false) {
  try {
    const payload = JSON.parse(result.content[0]!.text);
    if (typeof payload?.id !== 'string' || !payload.id) return errorResult('Message not found');
    const ref = {id: payload.id, ...(typeof payload.space_id === 'string' ? {space_id: payload.space_id} : {})};
    // Earlier references only carried an ID. Never infer a person from a room ID.
    if (!send || (payload.target_kind === undefined && payload.target_user_id == null)) return textResult(ref);
    const { target_kind, target_user_id = null } = payload;
    if (target_kind === 'dm' ? typeof target_user_id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(target_user_id)
      : (target_kind === 'thread' || target_kind === 'space') && target_user_id === null) {
      return textResult({...ref, target_kind, target_user_id});
    }
  } catch { /* Unrecognized stored result. */ }
  return errorResult('Message not found');
}

/** A message-write replay proves the write, not permission to read its old body. */
async function currentMessageWriteResult(result: ToolResult, ctx: HumanToolContext, tool: 'message_post' | 'send_message'): Promise<ToolResult> {
  if (result.isError) return result;
  let payload: Record<string, unknown>;
  try { payload = JSON.parse(result.content[0]?.text ?? 'null'); } catch { return errorResult('Message not found'); }
  // A guest's replay receipt names no message (replayForViewer).
  if (isAlreadyCompletedReceipt(payload)) {
    return await getActiveOrgMembership(ctx.org_id, ctx.user_id) ? result : errorResult('Message not found');
  }
  if (!payload || typeof payload.id !== 'string') return errorResult('Message not found');
  const condition = and(
    eq(messages.id, payload.id), eq(messages.org_id, ctx.org_id), eq(messages.is_deleted, false),
    tool === 'send_message' ? eq(messages.user_id, ctx.user_id) : undefined,
    typeof payload.space_id === 'string' ? eq(messages.space_id, payload.space_id) : undefined,
    activeHumanMemberSql(ctx), readableSpaceSql(ctx.user_id, messages.space_id, messages.org_id),
  );
  if (requireScope(ctx, 'read:messages')) {
    const [visible] = await db.select({ id: messages.id }).from(messages).where(condition).limit(1);
    return visible ? textResult({ id: visible.id }) : errorResult('Message not found');
  }
  // Resolve only the original DM recipient, still active and in this room.
  // Use the same statement as the message read, including the viewer's live role.
  const recipient = payload.target_kind === 'dm' && typeof payload.target_user_id === 'string'
    ? sql<{id: string; name: string | null; email: string | null} | null>`(
        SELECT CASE
          WHEN sm.user_id <> ${payload.target_user_id} THEN json_build_object('id', sm.user_id)
          WHEN recipient_member.is_active AND ${liveRoomPersonSql(ctx.org_id, 'u')} THEN json_build_object('id', u.id, 'name', u.name, 'email',
            CASE WHEN viewer.role IN ('member','admin','owner') THEN u.email END)
        END
        FROM space_members sm JOIN users u ON u.id = sm.user_id
        JOIN org_members viewer ON viewer.org_id = ${messages.org_id} AND viewer.user_id = ${ctx.user_id} AND viewer.is_active
        LEFT JOIN org_members recipient_member ON recipient_member.user_id = u.id AND recipient_member.org_id = viewer.org_id
        WHERE sm.space_id = ${messages.space_id} AND sm.user_id <> viewer.user_id AND ${spaces.type} = 'dm'
        ORDER BY (sm.user_id = ${payload.target_user_id}) ASC LIMIT 1
      )` : sql<null>`NULL`;
  const [current] = await db.select({message: messages, name: currentRoomNameSql(ctx, 'spaces'), type: spaces.type, recipient, role: orgMembers.role}).from(messages)
    .innerJoin(orgMembers, and(eq(orgMembers.org_id, messages.org_id), eq(orgMembers.user_id, ctx.user_id), eq(orgMembers.is_active, true)))
    .innerJoin(spaces, and(eq(spaces.id, messages.space_id), eq(spaces.org_id, messages.org_id)))
    .where(condition).limit(1);
  if (!current) return errorResult('Message not found');
  const {message} = current;
  const [projected] = await projectMessagesForViewer({ id: ctx.user_id, org_id: ctx.org_id, role: current.role }, [message]);
  if (tool === 'message_post') return textResult(projected);
  const kind = payload.target_kind ?? (message.parent_id ? 'thread' : 'space');
  const person = kind === 'dm' ? current.recipient : null;
  if ((kind === 'thread') !== !!message.parent_id || (kind === 'dm' &&
      (current.type !== 'dm' || payload.target_user_id === ctx.user_id || (person && person.id !== payload.target_user_id)))) {
    return errorResult('Message not found');
  }
  return textResult({
    ...projected, space_name: current.name, target_kind: kind,
    target_user_id: person?.id ?? null, target_user_name: person?.name ?? null, target_user_email: person?.email ?? null,
    url: `/chat?space=${encodeURIComponent(message.space_id)}&message=${encodeURIComponent(message.id)}`,
  });
}

export async function humanMessagePost(args: { space_id?: string; content?: string; parent_id?: string; idempotency_key?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:messages');
  if (scopeError) return scopeError;
  if (!args.space_id) return errorResult('message_post requires space_id');
  const spaceId = args.space_id;
  if (isMessageTooLong(args.content)) return errorResult(MESSAGE_TOO_LONG_ERROR);
  const rawContent = typeof args.content === 'string' ? args.content.trim() : '';
  if (!rawContent) return errorResult('message_post requires content');
  const result = await withCheckedReceipt('message_post', args, ctx, async () => {
    if (!await getActiveOrgMembership(ctx.org_id, ctx.user_id)) return errorResult('Workspace membership required');
    if (!(await userCanSeeSpace(ctx, spaceId))) return errorResult('message_post: space not found or not visible to user');
    const refusal = await roomWriteRefusal(ctx, spaceId, 'message_post: user is not a member of this space');
    if (refusal) return refusal;
    if (await isPrivateDeftySpace(ctx.org_id, spaceId)) return errorResult('Use the reviewed private context turn');
    let parentId: string | null = null;
    if (args.parent_id) {
      const [parent] = await db
        .select({ id: messages.id, space_id: messages.space_id })
        .from(messages)
        .where(and(eq(messages.id, args.parent_id), eq(messages.org_id, ctx.org_id), eq(messages.is_deleted, false)))
        .limit(1);
      if (!parent || parent.space_id !== spaceId) return errorResult('message_post: parent message not found in target space');
      parentId = await threadRootId(parent.id, ctx.org_id);
    }
    // Same mention normalisation as the web route, before storage and the wake decision.
    const normalized = await normalizeChatMentions(ctx.org_id, rawContent);
    if (!normalized.ok) return errorResult(`message_post: ${normalized.error}`);
    const content = normalized.content;
    // A08: wake Defty under exactly the web route's conditions (lib/defty-wake.ts).
    const deftyWakeInput = {
      orgId: ctx.org_id, userId: ctx.user_id, spaceId, content, parentId,
      mentionedUserIds: await resolveMentionedUserIds(content, ctx.org_id),
    };
    const deftyWake = await planDeftyWake(deftyWakeInput);
    let deftyWakeOutcome: DeftyWakeOutcome | null = null;
    const row = await db.transaction(async tx => {
      if (!await lockDelivery(tx, ctx, spaceId, parentId)) return null;
      const [inserted] = await tx.insert(messages).values({
        org_id: ctx.org_id, space_id: spaceId, user_id: ctx.user_id, content, parent_id: parentId,
      }).returning();
      await enqueueNativeMentionPublication(tx, { orgId: ctx.org_id, userId: ctx.user_id },
        { kind: 'message', id: inserted!.id }, content);
      deftyWakeOutcome = await enqueueDeftyWake(tx, deftyWake, { ...deftyWakeInput, messageId: inserted!.id });
      return inserted;
    });
    if (!row) return errorResult('Message destination unavailable');
    await finishDeftyWake(deftyWakeOutcome, { ...deftyWakeInput, messageId: row.id });
    await dispatchAgentEmployeeMessage({
      messageId: row.id,
      spaceId,
      orgId: ctx.org_id,
      actorUserId: ctx.user_id,
      content,
    });
    return textResult({ id: row.id, space_id: row.space_id });
  }, { storedAs: messageReference, replay: async stored => messageReference(stored) });
  return currentMessageWriteResult(result, ctx, 'message_post');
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

  const result = await withCheckedReceipt('send_message', args, ctx, async () => {
    if (!await getActiveOrgMembership(ctx.org_id, ctx.user_id)) return errorResult('Workspace membership required');
    // Same mention normalisation as the web route, before any write (including
    // creating a DM space), storage and the wake decision.
    const normalized = await normalizeChatMentions(ctx.org_id, rawContent);
    if (!normalized.ok) return errorResult(`send_message: ${normalized.error}`);
    const content = normalized.content;
    const target = args.target && typeof args.target === 'object' && !Array.isArray(args.target)
      ? args.target
      : {};
    const blankId = args.space_id == null || (typeof args.space_id === 'string' && !args.space_id.trim());
    const directSpace = {
      space_id: blankId ? target.space_id ?? args.space_id : args.space_id,
      space_name: args.space_name ?? (typeof target.space_name === 'string' ? target.space_name : undefined),
    };
    const threadId = args.thread_id ?? args.parent_id ?? (typeof target.thread_id === 'string' ? target.thread_id : undefined) ?? (typeof target.parent_id === 'string' ? target.parent_id : undefined);

    let spaceId: string | null = null;
    let parentId: string | null = null;
    let targetKind: 'space' | 'thread' | 'dm' = 'space';
    let targetUser: { id: string; name: string | null; email: string | null } | null = null;

    if (threadId) {
      const [parent] = await db
        .select({ id: messages.id, space_id: messages.space_id })
        .from(messages)
        .where(and(eq(messages.id, threadId), eq(messages.org_id, ctx.org_id), eq(messages.is_deleted, false)))
        .limit(1);
      if (!parent || !(await userCanSeeSpace(ctx, parent.space_id))) return errorResult('send_message: thread not found or not visible to user');
      const refusal = await roomWriteRefusal(ctx, parent.space_id, 'send_message: user is not a member of the thread space');
      if (refusal) return refusal;
      spaceId = parent.space_id;
      parentId = parent.id;
      targetKind = 'thread';
    } else if ((directSpace.space_id != null && directSpace.space_id !== '') || directSpace.space_name) {
      const explicitId = typeof directSpace.space_id === 'string' ? directSpace.space_id.trim() : '';
      if (explicitId) {
        // Read resolution drops archived rooms. Check visibility first, then
        // let the membership query distinguish an archived destination.
        if (!await userCanSeeSpace(ctx, explicitId)) return errorResult('space not found or not visible to user');
        spaceId = explicitId;
      } else {
        const spaceResult = await resolveHumanSpace(ctx, directSpace);
        if (spaceResult.error) return spaceResult.error;
        if (!spaceResult.space) return errorResult('send_message: space not found');
        spaceId = spaceResult.space.id;
      }
      const refusal = await roomWriteRefusal(ctx, spaceId, 'send_message: user is not a member of this space');
      if (refusal) return refusal;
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
      const dm = await findOrCreateHumanDmSpace(ctx, targetUser.id);
      if (!dm) return errorResult('send_message: recipient unavailable');
      spaceId = dm.id;
      targetKind = 'dm';
    }

    if (await isPrivateDeftySpace(ctx.org_id, spaceId)) return errorResult('Use the reviewed private context turn');
    if (parentId) parentId = await threadRootId(parentId, ctx.org_id);
    // A08: wake Defty under exactly the web route's conditions (lib/defty-wake.ts).
    const deftyWakeInput = {
      orgId: ctx.org_id, userId: ctx.user_id, spaceId: spaceId!, content, parentId,
      mentionedUserIds: await resolveMentionedUserIds(content, ctx.org_id),
    };
    const deftyWake = await planDeftyWake(deftyWakeInput);
    let deftyWakeOutcome: DeftyWakeOutcome | null = null;
    const row = await db.transaction(async tx => {
      if (!await lockDelivery(tx, ctx, spaceId!, parentId, targetUser?.id)) return null;
      const [inserted] = await tx.insert(messages).values({
        org_id: ctx.org_id, space_id: spaceId!, user_id: ctx.user_id, content, parent_id: parentId,
      }).returning();
      await enqueueNativeMentionPublication(tx, { orgId: ctx.org_id, userId: ctx.user_id },
        { kind: 'message', id: inserted!.id }, content);
      deftyWakeOutcome = await enqueueDeftyWake(tx, deftyWake, { ...deftyWakeInput, messageId: inserted!.id });
      return inserted;
    });
    if (!row) return errorResult('Message destination unavailable');
    await finishDeftyWake(deftyWakeOutcome, { ...deftyWakeInput, messageId: row.id });

    await dispatchAgentEmployeeMessage({
      messageId: row.id,
      spaceId: spaceId!,
      orgId: ctx.org_id,
      actorUserId: ctx.user_id,
      content,
    });

    return textResult({
      id: row.id,
      space_id: row.space_id,
      target_kind: targetKind,
      target_user_id: targetUser?.id ?? null,
      target_user_name: targetUser?.name ?? null,
      target_user_email: targetUser?.email ?? null,
      url: `/chat?space=${encodeURIComponent(spaceId!)}&message=${encodeURIComponent(row.id)}`,
    });
  }, { storedAs: answer => messageReference(answer, true), replay: async stored => messageReference(stored, true) });
  return currentMessageWriteResult(result, ctx, 'send_message');
}

export async function humanThreadFetch(args: { parent_message_id?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:messages');
  if (scopeError) return scopeError;
  if (!args.parent_message_id) return errorResult('thread_fetch requires parent_message_id');
  const [parent] = await db.select().from(messages).where(and(eq(messages.id, args.parent_message_id), eq(messages.org_id, ctx.org_id), activeHumanMemberSql(ctx), eq(messages.is_deleted, false))).limit(1);
  if (!parent || !(await userCanSeeSpace(ctx, parent.space_id))) return errorResult('thread_fetch: thread not visible');
  const replies = await db.select().from(messages).where(and(eq(messages.parent_id, parent.id), eq(messages.org_id, ctx.org_id),
    eq(messages.space_id, parent.space_id), activeHumanMemberSql(ctx), readableSpaceSql(ctx.user_id, messages.space_id, messages.org_id), eq(messages.is_deleted, false))).orderBy(desc(messages.created_at)).limit(Math.min(Math.max(1, args.limit ?? 100), 200));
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

export async function humanMessagesRecent(args: HumanMessagesRecentArgs, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:messages');
  if (scopeError) return scopeError;

  const [me] = await db.select({ name: users.name }).from(users)
    .where(and(eq(users.id, ctx.user_id), activeHumanMemberSql(ctx))).limit(1);
  if (!me) return errorResult('Workspace membership required');
  const spaceResult = await resolveHumanSpace(ctx, args);
  if (spaceResult.error) return spaceResult.error;

  if (args.author_user_id != null && typeof args.author_user_id !== 'string') {
    return errorResult('messages_recent author: member not found');
  }
  const authorResult = await resolveActiveMember(ctx, {
    user_id: args.author_user_id,
    name: args.author_name,
    label: 'messages_recent author',
  });
  if (authorResult.error) return authorResult.error;
  if (!authorResult.user && (args.author_user_id !== undefined || args.author_name !== undefined)) {
    return errorResult('messages_recent author: member not found');
  }

  const since = parseOptionalDate(args.since, 'since');
  if (since && 'content' in since) return since;
  const until = parseOptionalDate(args.until, 'until');
  if (until && 'content' in until) return until;

  const mentionPattern = me?.name ? `%${me.name.toLowerCase()}%` : null;
  const limit = Math.min(Math.max(1, args.limit ?? 50), 100);

  const rows = await db.execute(sql`
    SELECT
      m.id,
      m.space_id,
      ${currentRoomNameSql(ctx)} AS space_name,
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
      AND s.is_archived = false
      AND ${activeHumanMemberSql(ctx)} AND ${readableSpaceSql(ctx.user_id, sql`s.id`, sql`s.org_id`)}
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
      snippet: cleanSnippet(row.content),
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
    SELECT m.id, m.space_id, ${currentRoomNameSql(ctx)} AS space_name, m.user_id, ${messageAuthorForAgentsSql('m', 'u')} AS user_name, m.content, m.parent_id, m.created_at
    FROM messages m
    JOIN spaces s ON s.id = m.space_id AND s.org_id = ${ctx.org_id}
    JOIN users u ON u.id = m.user_id
    LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ${ctx.user_id}
    WHERE m.org_id = ${ctx.org_id}
      AND m.is_deleted = false
      AND lower(m.content) LIKE ${pattern}
      AND ${activeHumanMemberSql(ctx)} AND ${readableSpaceSql(ctx.user_id, sql`s.id`, sql`s.org_id`)}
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
