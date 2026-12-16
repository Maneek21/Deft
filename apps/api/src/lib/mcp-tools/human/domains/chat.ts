import { McpWriteError } from '../../../mcp-intent.js';
import { runMcpWrite } from '../../../mcp-receipts.js';
import { mcpResourceUrl } from '../../../public-url.js';
import { resolveHumanSpace } from './people.js';
import { currentRoomNameSql, liveRoomPersonSql, activeHumanMemberSql } from './tasks.js';
import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { db, type DbTransaction } from '../../../db.js';
import { messageAuthorForAgentsSql } from '../../../message-author-for-agents.js';
import { extractNativeMentions, isMessageTooLong, MESSAGE_TOO_LONG_ERROR, NativeMentionLimitError } from '@deft/shared';
import { enqueueNativeMentionPublication, nativeMentionsEnabled } from '../../../native-mentions.js';
import { agentEmployees, mcpTokens, oauthAccessTokens, oauthGrants, messages, orgMembers, spaceMembers, spaces, users } from '@deft/db/schema';
import { employeeNotPostingOnlyCondition } from '../../../agent-posting-only.js';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { readableSpaceSql, unjoinedPublicSpaceReadableSql } from '../../../space-membership.js';
import { threadRootId } from '../../../thread-root.js';
import { enqueueAgentEmployeeMessageJobs, resolveAgentEmployeeMessageTargets } from '../../../dispatch-agent-message.js';
import { projectAgentMessageMetadata, projectMessagesForViewer } from '../../../agent-message-run-details.js';
import {
  enqueueDeftyWake,
  finishDeftyWake,
  normalizeChatMentions,
  planDeftyWake,
  resolveMentionedUserIds,
  type DeftyWakeOutcome,
} from '../../../defty-wake.js';
import { emailFor, isGuestRole, peopleViewer } from '../../../people-visibility.js';
import {
  type HumanToolContext,
  requireScope,
  userCanSeeSpace,
  parseOptionalDate,
  cleanSnippet,
  resolveActiveMember,
  type HumanToolDescriptor,
} from '../shared.js';
import { withIdempotency } from '../idempotency.js';

// Wake planning reads the committed DM. Lock both people while finding or
// creating it, then check and lock delivery access again in the message write.
async function findOrCreateHumanDmSpace(ctx: HumanToolContext, otherUserId: string) {
  if (otherUserId === ctx.user_id) return null;
  // Both directions share one lock. The lookup must be a separate statement
  // so READ COMMITTED sees a conversation committed while this call waited.
  const pairKey = JSON.stringify(['human-dm', ctx.org_id, ...[ctx.user_id, otherUserId].sort()]);
  return db.transaction(async tx => {
    if (!await currentConnection(ctx, tx)) return errorResult('FORBIDDEN: Invalid connection');
    const {rows: [pair]} = await tx.execute<{sender_name: string | null; recipient_name: string | null}>(sql`
      SELECT me.name AS sender_name, other_person.name AS recipient_name,
        pg_advisory_xact_lock(hashtextextended(${pairKey}, 0)) AS pair_lock
      FROM org_members sender JOIN org_members recipient ON recipient.org_id = sender.org_id
      JOIN users me ON me.id = sender.user_id JOIN users other_person ON other_person.id = recipient.user_id
      WHERE sender.org_id = ${ctx.org_id} AND sender.user_id = ${ctx.user_id} AND sender.is_active
        AND recipient.user_id = ${otherUserId} AND recipient.is_active
        AND ${liveRoomPersonSql(ctx.org_id, 'other_person', true)}
        AND (sender.role IN ('owner','admin','member') OR EXISTS (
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

type RoomType = typeof spaces.$inferSelect.type;
const sealedRoom = sql<boolean>`EXISTS (SELECT 1 FROM app_private_defty_seals seal
  WHERE seal.org_id = ${spaces.org_id} AND seal.space_id = ${spaces.id})`;

async function checkRoom(ctx: HumanToolContext, spaceId: string, hidden: string, missing: string) {
  const [room] = await db.select({archived: spaces.is_archived, type: spaces.type, sealed: sealedRoom, member: spaceMembers.user_id})
    .from(spaces).leftJoin(spaceMembers, and(eq(spaces.id, spaceMembers.space_id), eq(spaceMembers.user_id, ctx.user_id)))
    .where(and(eq(spaces.org_id, ctx.org_id), eq(spaces.id, spaceId), activeHumanMemberSql(ctx),
      sql`(${spaces.type} <> 'dm' OR (SELECT count(*) FROM space_members WHERE space_id = ${spaces.id}) = 2)`,
      sql`(${spaceMembers.user_id} IS NOT NULL OR ${unjoinedPublicSpaceReadableSql(ctx.user_id)})`))
    .limit(1);
  if (!room) return errorResult(hidden);
  if (!room.member) return errorResult(missing);
  if (room.archived) return errorResult('This space is archived');
  if (room.sealed) return errorResult('Use the reviewed private context turn');
  return room.type;
}

// Message and participant triggers take this same lock. A distinct following
// statement gets a fresh READ COMMITTED snapshot after a competing writer.
async function lockRoom(tx: DbTransaction, ctx: HumanToolContext, target: {spaceId: string} | {messageId: string}) {
  const [room] = await tx.select({id: spaces.id, type: spaces.type}).from(spaces)
    .where(and(eq(spaces.org_id, ctx.org_id), eq(spaces.is_archived, false),
      'spaceId' in target ? eq(spaces.id, target.spaceId) : sql`${spaces.id} = (
        SELECT space_id FROM messages WHERE org_id = ${ctx.org_id} AND id = ${target.messageId}
          AND user_id = ${ctx.user_id} AND NOT is_deleted)`))
    .for('update', {of: spaces});
  return room;
}

async function lockDelivery(tx: DbTransaction, ctx: HumanToolContext, spaceId: string, parentId: string | null,
  roomType: RoomType, recipient?: string, threadId?: string) {
  const room = await lockRoom(tx, ctx, {spaceId});
  if (!room || room.type !== roomType) return false;
  const ids = recipient ? [ctx.user_id, recipient] : [ctx.user_id];
  const rows = await tx.select({user: spaceMembers.user_id}).from(spaces)
    .innerJoin(spaceMembers, eq(spaceMembers.space_id, spaces.id))
    .innerJoin(orgMembers, and(eq(orgMembers.org_id, spaces.org_id), eq(orgMembers.user_id, spaceMembers.user_id)))
    .where(and(eq(spaces.org_id, ctx.org_id), eq(spaces.id, spaceId), eq(orgMembers.is_active, true),
      inArray(spaceMembers.user_id, ids),
      eq(spaces.is_archived, false), sql`NOT ${sealedRoom}`,
      roomType === 'dm' ? sql`(SELECT count(*) FROM space_members WHERE space_id = ${spaces.id}) = 2` : undefined,
      recipient ? and(eq(spaces.type, 'dm'), sql`(${spaceMembers.user_id} <> ${recipient} OR EXISTS (
        SELECT 1 FROM users dm_target WHERE dm_target.id = ${recipient}
          AND ${liveRoomPersonSql(ctx.org_id, 'dm_target', true)} FOR SHARE))`) : undefined,
      threadId ? sql`EXISTS (SELECT 1 FROM messages anchor WHERE anchor.id = ${threadId}
        AND anchor.space_id = ${spaces.id} AND anchor.org_id = ${spaces.org_id} AND NOT anchor.is_deleted FOR SHARE NOWAIT)` : undefined,
      parentId ? sql`EXISTS (SELECT 1 FROM messages parent WHERE parent.id = ${parentId}
        AND parent.space_id = ${spaces.id} AND parent.org_id = ${spaces.org_id} AND NOT parent.is_deleted FOR SHARE NOWAIT)` : undefined))
    .for('share', {of: [spaceMembers, orgMembers], noWait: true});
  return rows.length === ids.length;
}

type ChatOperation = 'message_post' | 'send_message';
type Destination = {
  kind: 'space' | 'thread' | 'dm';
  spaceId?: string;
  recipient?: string;
  threadId?: string;
};

// Unkeyed calls go straight to execute() in withIdempotency. Check the same
// live principal before preparation and again under locks at each commit.
async function currentConnection(ctx: HumanToolContext, tx?: DbTransaction) {
  if (!ctx.token_id || !ctx.scopes.includes('write:messages') || (ctx.role !== 'guest' && isGuestRole(ctx.role))) return false;
  const executor = tx ?? db;
  const member = and(eq(orgMembers.org_id, ctx.org_id), eq(orgMembers.user_id, ctx.user_id),
    eq(orgMembers.role, ctx.role), eq(orgMembers.is_active, true));
  if (ctx.principal_kind === 'human') {
    const query = executor.select({scopes: mcpTokens.scopes}).from(orgMembers)
      .innerJoin(mcpTokens, and(eq(mcpTokens.org_id, orgMembers.org_id), eq(mcpTokens.user_id, orgMembers.user_id)))
      .where(and(member, eq(mcpTokens.id, ctx.token_id), eq(mcpTokens.principal_kind, 'human'),
        isNull(mcpTokens.agent_employee_id), isNull(mcpTokens.revoked_at)));
    const [row] = await (tx ? query.for('share') : query);
    return !!row && ctx.scopes.every(scope => row.scopes.includes(scope));
  }
  if (ctx.principal_kind !== 'oauth' || !ctx.client_id || !ctx.grant_id) return false;
  const query = executor.select({scopes: oauthAccessTokens.scopes, grant: oauthGrants.scopes, expires: oauthAccessTokens.expires_at})
    .from(orgMembers)
    .innerJoin(oauthGrants, and(eq(oauthGrants.org_id, orgMembers.org_id), eq(oauthGrants.user_id, orgMembers.user_id),
      eq(oauthGrants.id, ctx.grant_id), eq(oauthGrants.client_id, ctx.client_id), isNull(oauthGrants.revoked_at)))
    .innerJoin(oauthAccessTokens, and(eq(oauthAccessTokens.grant_id, oauthGrants.id),
      eq(oauthAccessTokens.org_id, orgMembers.org_id), eq(oauthAccessTokens.user_id, orgMembers.user_id),
      eq(oauthAccessTokens.client_id, oauthGrants.client_id)))
    .where(and(member, eq(oauthAccessTokens.id, ctx.token_id), eq(oauthAccessTokens.resource, mcpResourceUrl()),
      isNull(oauthAccessTokens.revoked_at)));
  const [row] = await (tx ? query.for('share') : query);
  return !!row && row.expires.getTime() > Date.now()
    && ctx.scopes.every(scope => row.scopes.includes(scope) && row.grant.includes(scope));
}

async function projectDelivery(tx: DbTransaction, ctx: HumanToolContext, tool: ChatOperation, target: Destination, id: string, replay: boolean) {
  const {kind, recipient, spaceId, threadId} = target;
  // An old person name or email cannot establish the original recipient.
  if (kind === 'dm' && (!recipient || recipient === ctx.user_id)) return undefined;
  const lockedId = replay ? (await lockRoom(tx, ctx, {messageId: id}))?.id : spaceId;
  if (!lockedId || (spaceId && lockedId !== spaceId)) return undefined;
  const condition = and(
    eq(messages.id, id), eq(messages.org_id, ctx.org_id), eq(messages.user_id, ctx.user_id),
    eq(messages.is_deleted, false), eq(spaces.is_archived, false),
    eq(messages.space_id, lockedId),
    sql`NOT ${sealedRoom}`,
    sql`(${spaces.type} <> 'dm' OR (SELECT count(*) FROM space_members WHERE space_id = ${spaces.id}) = 2)`,
    threadId ? sql`EXISTS (SELECT 1 FROM messages anchor JOIN messages root ON root.id = ${messages.parent_id}
      WHERE anchor.id = ${threadId} AND anchor.org_id = ${messages.org_id} AND anchor.space_id = ${messages.space_id}
        AND root.org_id = anchor.org_id AND root.space_id = anchor.space_id AND NOT root.is_deleted AND NOT anchor.is_deleted
      FOR SHARE OF anchor, root NOWAIT)` : isNull(messages.parent_id),
    recipient ? and(eq(spaces.type, 'dm'), sql`EXISTS (SELECT 1 FROM space_members peer JOIN users u ON u.id = peer.user_id
        JOIN org_members om ON om.user_id = peer.user_id AND om.org_id = ${spaces.org_id}
        WHERE peer.space_id = ${spaces.id} AND peer.user_id = ${recipient} AND om.is_active
          AND ${liveRoomPersonSql(ctx.org_id, 'u', true)} FOR SHARE NOWAIT)`) : undefined,
  );
  const room = and(eq(spaces.id, messages.space_id), eq(spaces.org_id, messages.org_id));
  const membership = and(eq(spaceMembers.space_id, spaces.id), eq(spaceMembers.user_id, ctx.user_id));
  const guestReplay = replay && isGuestRole(ctx.role);
  if (guestReplay || requireScope(ctx, 'read:messages')) {
    const [visible] = await tx.select({id: messages.id}).from(messages)
      .innerJoin(spaces, room).innerJoin(spaceMembers, membership).where(condition).for('share', {noWait: true});
    if (!visible) return undefined;
    return guestReplay ? textResult({
      status: 'already_completed', replayed: true,
      message: 'This request was already completed. Read the current state with the matching read tool.',
    }) : textResult({id: visible.id});
  }
  const person = recipient ? sql<{id: string; name: string | null; email: string | null} | null>`(
    SELECT json_build_object('id', u.id, 'name', u.name, 'email', CASE WHEN ${ctx.role} IN ('member','admin','owner') THEN u.email END)
    FROM users u WHERE u.id = ${recipient}
  )` : sql<null>`NULL`;
  const [current] = await tx.select({message: messages, name: currentRoomNameSql(ctx, 'spaces'), person})
    .from(messages).innerJoin(spaces, room).innerJoin(spaceMembers, membership).where(condition).for('share', {noWait: true});
  if (!current) return undefined;
  // These are the caller's own human posts. Never fetch agent details via a
  // second connection while holding the message transaction.
  const message = {...current.message, metadata: projectAgentMessageMetadata(current.message.metadata, false)};
  if (tool === 'message_post') return textResult(message);
  return textResult({
    ...message, space_name: current.name, target_kind: kind,
    target_user_id: current.person?.id ?? null, target_user_name: current.person?.name ?? null,
    target_user_email: current.person?.email ?? null,
    url: `/chat?space=${encodeURIComponent(message.space_id)}&message=${encodeURIComponent(message.id)}`,
  });
}

async function prepareDelivery(ctx: HumanToolContext, spaceId: string, parentId: string | null, content: string, roomType: RoomType) {
  const input = {orgId: ctx.org_id, userId: ctx.user_id, spaceId, content, parentId,
    mentionedUserIds: await resolveMentionedUserIds(content, ctx.org_id)};
  const wake = await planDeftyWake(input);
  const direct = roomType === 'dm' || roomType === 'agent_conversation';
  const employees = direct || input.mentionedUserIds.length ? await resolveAgentEmployeeMessageTargets({
    orgId: ctx.org_id, actorUserId: ctx.user_id, spaceId, content, mentionedUserIds: input.mentionedUserIds,
  }) : {employeeIds: [], isDirect: false};
  return {input, wake, employees, roomType, direct};
}

type PreparedDelivery = Awaited<ReturnType<typeof prepareDelivery>>;

// Target discovery happens before the transaction. Lock the current recipients
// in one query so a stale private membership cannot authorize a queued wake.
async function lockEmployees(tx: DbTransaction, {input, employees, direct}: PreparedDelivery) {
  if (employees.isDirect !== direct) throw new McpWriteError('FORBIDDEN');
  if (!employees.employeeIds.length) return employees;
  const eligible = await tx.select({id: agentEmployees.id}).from(agentEmployees)
    .innerJoin(spaces, and(eq(spaces.id, input.spaceId), eq(spaces.org_id, agentEmployees.org_id)))
    .where(and(eq(agentEmployees.org_id, input.orgId), inArray(agentEmployees.id, employees.employeeIds),
      direct ? undefined : inArray(agentEmployees.user_id, input.mentionedUserIds),
      eq(agentEmployees.is_active, true), eq(agentEmployees.is_deleted, false),
      ne(agentEmployees.runtime_kind, 'defty_system'), employeeNotPostingOnlyCondition(),
      sql`(${spaces.type} IN ('dm','agent_conversation')) = ${employees.isDirect}`,
      sql`(${spaces.type} = 'public' OR EXISTS (SELECT 1 FROM space_members employee_member
        WHERE employee_member.space_id = ${spaces.id} AND employee_member.user_id = ${agentEmployees.user_id} FOR SHARE NOWAIT))`))
    .for('share', {of: agentEmployees});
  return {employeeIds: eligible.map(row => row.id), isDirect: direct};
}

function deliveryAdapter(ctx: HumanToolContext, tool: ChatOperation, target: Destination, prepared?: PreparedDelivery) {
  let completed: {outcome: DeftyWakeOutcome; messageId: string} | undefined;
  return {
    // Legacy results were written separately and did not bind the complete
    // payload. Neither a missing result nor matching text proves this intent.
    compatibility: async () => ({status: 'unknown' as const}),
    authorize: async (tx: DbTransaction) => prepared ? currentConnection(ctx, tx) : !requireScope(ctx, 'write:messages'),
    async effect(tx: DbTransaction) {
      if (!prepared) throw new McpWriteError('UNKNOWN_COMPLETION');
      const {input, wake, roomType} = prepared;
      const {spaceId, content, parentId} = input;
      if (!await lockDelivery(tx, ctx, spaceId, parentId, roomType, target.recipient, target.threadId)) {
        throw new McpWriteError('FORBIDDEN');
      }
      const employees = await lockEmployees(tx, prepared);
      const [row] = await tx.insert(messages).values({
        org_id: ctx.org_id, space_id: spaceId, user_id: ctx.user_id, content, parent_id: parentId,
      }).returning({id: messages.id});
      if (!row) throw new McpWriteError('INVALID_EFFECT_RESULT');
      await enqueueNativeMentionPublication(tx, {orgId: ctx.org_id, userId: ctx.user_id}, {kind: 'message', id: row.id}, content);
      const outcome = await enqueueDeftyWake(tx, wake, {...input, messageId: row.id});
      await enqueueAgentEmployeeMessageJobs(employees, {messageId: row.id, spaceId, orgId: ctx.org_id}, tx);
      completed = {outcome, messageId: row.id};
      return row.id;
    },
    async project(tx: DbTransaction, id: string) {
      const result = await projectDelivery(tx, ctx, tool, target, id, !prepared);
      if (!result && prepared) throw new McpWriteError('FORBIDDEN');
      return result;
    },
    async finish() {
      if (completed && prepared) await finishDeftyWake(completed.outcome, {...prepared.input, messageId: completed.messageId});
    },
  };
}

async function deliver(ctx: HumanToolContext, tool: ChatOperation, target: Destination & {spaceId: string},
  parentId: string | null, content: string, roomType: RoomType) {
  const prepared = await prepareDelivery(ctx, target.spaceId, parentId, content, roomType);
  const adapter = deliveryAdapter(ctx, tool, target, prepared);
  let result;
  try {
    result = await runMcpWrite<ToolResult>({unkeyed: true, authorize: adapter.authorize,
      effect: adapter.effect, project: adapter.project});
  } catch (error) {
    if (error instanceof NativeMentionLimitError) return errorResult('VALIDATION_ERROR: ' + error.message);
    if (error instanceof Error) {
      const cause = error.cause instanceof Error ? error.cause : error;
      if ('code' in cause && (cause.code === '55P03' || cause.code === '40P01' || cause.code === '40001')) {
        return errorResult('CONFLICT: The destination changed. No message was sent.');
      }
    }
    if (!(error instanceof McpWriteError)) throw error;
    // The call recorder recognizes UNKNOWN_COMPLETION. Keep the stronger
    // unkeyed guidance because repeating this call is a new send.
    if (error.code === 'UNKEYED_COMPLETION_UNKNOWN') return errorResult('UNKNOWN_COMPLETION: ' + error.message);
    return errorResult(error.code + ': ' + error.message);
  }
  // Nothing after commit can be classified as a transaction rollback.
  await adapter.finish();
  return result.value ?? errorResult('Message not found');
}

function checkMentionLimit(content: string) {
  if (!nativeMentionsEnabled()) return;
  try { extractNativeMentions(content); }
  catch (error) {
    if (error instanceof NativeMentionLimitError) return errorResult('VALIDATION_ERROR: ' + error.message);
    throw error;
  }
}

function retryGuidance(result: ToolResult) {
  if (result.isError && result.content[0]?.text.startsWith('UNKNOWN_COMPLETION:')) {
    return errorResult('UNKNOWN_COMPLETION: Verify the message in chat before taking further action. Do not retry automatically.');
  }
  return result;
}

export async function humanMessagePost(args: { space_id?: string; content?: string; parent_id?: string; idempotency_key?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:messages');
  if (scopeError) return scopeError;
  if (typeof args.space_id !== 'string' || !args.space_id.trim()) return errorResult('message_post requires space_id');
  if (args.parent_id != null && typeof args.parent_id !== 'string') return errorResult('Invalid parent ID');
  const spaceId = args.space_id.trim();
  const threadId = args.parent_id?.trim();
  if (isMessageTooLong(args.content)) return errorResult(MESSAGE_TOO_LONG_ERROR);
  const rawContent = typeof args.content === 'string' ? args.content.trim() : '';
  if (!rawContent) return errorResult('message_post requires content');
  const target: Destination & {spaceId: string} = {kind: threadId ? 'thread' : 'space', spaceId, threadId};
  return withIdempotency('message_post', args, ctx, async () => {
    if (!await currentConnection(ctx)) return errorResult('FORBIDDEN: Invalid connection');
    const limit = checkMentionLimit(rawContent);
    if (limit) return limit;
    const roomType = await checkRoom(ctx, spaceId, 'message_post: space not found or not visible to user',
      'message_post: user is not a member of this space');
    if (typeof roomType !== 'string') return roomType;
    let parentId: string | null = null;
    if (threadId) {
      const [parent] = await db
        .select({ id: messages.id, space_id: messages.space_id })
        .from(messages)
        .where(and(eq(messages.id, threadId), eq(messages.org_id, ctx.org_id), eq(messages.is_deleted, false)))
        .limit(1);
      if (!parent || parent.space_id !== spaceId) return errorResult('message_post: parent message not found in target space');
      parentId = await threadRootId(parent.id, ctx.org_id);
    }
    // Same mention normalisation as the web route, before storage and the wake decision.
    const normalized = await normalizeChatMentions(ctx.org_id, rawContent);
    if (!normalized.ok) return errorResult(`message_post: ${normalized.error}`);
    const content = normalized.content;
    return deliver(ctx, 'message_post', target, parentId, content, roomType);
  }, {transaction: deliveryAdapter(ctx, 'message_post', target)}).then(retryGuidance);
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

  const target = args.target && typeof args.target === 'object' && !Array.isArray(args.target)
    ? args.target
    : {};
  const ids = [args.space_id, args.thread_id, args.parent_id, args.user_id,
    target.space_id, target.thread_id, target.parent_id, target.user_id];
  if (ids.some(id => id != null && typeof id !== 'string')) return errorResult('VALIDATION_ERROR: Invalid destination ID');
  const first = (...values: unknown[]) => values.map(value => typeof value === 'string' ? value.trim() : '').find(Boolean);
  const directSpace = {
    space_id: first(args.space_id, target.space_id),
    space_name: first(args.space_name, target.space_name),
  };
  const threadId = first(args.thread_id, args.parent_id, target.thread_id, target.parent_id);

  const hasSpace = !!(directSpace.space_id || directSpace.space_name);
  const userId = first(args.user_id, target.user_id);
  const destination: Destination = threadId ? {kind: 'thread', threadId}
    : hasSpace ? {kind: 'space', spaceId: directSpace.space_id}
    : {kind: 'dm', recipient: userId};
  return withIdempotency('send_message', args, ctx, async () => {
    if (!await currentConnection(ctx)) return errorResult('FORBIDDEN: Invalid connection');
    const limit = checkMentionLimit(rawContent);
    if (limit) return limit;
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
      if (!parent) return errorResult('send_message: thread not found or not visible to user');
      spaceId = parent.space_id;
      parentId = parent.id;
      targetKind = 'thread';
    } else if (hasSpace) {
      if (directSpace.space_id) {
        spaceId = directSpace.space_id;
      } else {
        const spaceResult = await resolveHumanSpace(ctx, directSpace);
        if (spaceResult.error) return spaceResult.error;
        if (!spaceResult.space) return errorResult('send_message: space not found');
        spaceId = spaceResult.space.id;
      }
      targetKind = 'space';
    } else {
      const memberResult = await resolveActiveMember(ctx, {
        user_id: userId,
        email: args.email ?? (typeof target.email === 'string' ? target.email : undefined),
        name: args.person_name ?? (typeof target.person_name === 'string' ? target.person_name : undefined) ?? (typeof target.name === 'string' ? target.name : undefined),
        label: 'send_message target',
      });
      if (memberResult.error) return memberResult.error;
      targetUser = memberResult.user;
      if (!targetUser) return errorResult('send_message requires a space, thread, or person target');
      const dm = await findOrCreateHumanDmSpace(ctx, targetUser.id);
      if (!dm) return errorResult('send_message: recipient unavailable');
      if ('content' in dm) return dm;
      spaceId = dm.id;
      targetKind = 'dm';
    }

    const roomType = await checkRoom(ctx, spaceId,
      threadId ? 'send_message: thread not found or not visible to user' : 'space not found or not visible to user',
      threadId ? 'send_message: user is not a member of the thread space' : 'send_message: user is not a member of this space');
    if (typeof roomType !== 'string') return roomType;
    if (parentId) parentId = await threadRootId(parentId, ctx.org_id);
    const normalized = await normalizeChatMentions(ctx.org_id, rawContent);
    if (!normalized.ok) return errorResult(`send_message: ${normalized.error}`);
    return deliver(ctx, 'send_message', {kind: targetKind, spaceId, recipient: targetUser?.id, threadId},
      parentId, normalized.content, roomType);
  }, {transaction: deliveryAdapter(ctx, 'send_message', destination)}).then(retryGuidance);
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
