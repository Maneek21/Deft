import { McpWriteError } from '../../../mcp-intent.js';
import { runMcpWrite } from '../../../mcp-receipts.js';
import { mcpResourceUrl } from '../../../public-url.js';
import { resolveHumanSpace } from './people.js';
import { currentRoomNameSql, liveRoomPersonSql, activeHumanMemberSql, withCheckedReceipt } from './tasks.js';
import { and, desc, eq, inArray, isNull, ne, or, sql, type SQLWrapper } from 'drizzle-orm';
import { db, type DbTransaction } from '../../../db.js';
import { messageAuthorForAgentsSql } from '../../../message-author-for-agents.js';
import { extractNativeMentions, isMessageTooLong, MESSAGE_TOO_LONG_ERROR, NativeMentionLimitError } from '@deft/shared';
import { enqueueNativeMentionPublication, nativeMentionsEnabled } from '../../../native-mentions.js';
import { agentEmployees, mcpTokens, oauthAccessTokens, oauthGrants, messages, orgMembers, spaceMembers, spaces, users } from '@deft/db/schema';
import { employeeNotPostingOnlyCondition } from '../../../agent-posting-only.js';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { readableSpaceSql, unjoinedPublicSpaceReadableSql } from '../../../space-membership.js';
import { DEFTY_EMAIL } from '../../../defty-identity.js';
import { parseMentions } from '../../../mentions.js';
import { enqueueAgentEmployeeMessageJobs, resolveAgentEmployeeMessageTargets } from '../../../dispatch-agent-message.js';
import { projectAgentMessageMetadata, projectMessagesForViewer } from '../../../agent-message-run-details.js';
import {
  deftyIdentity,
  deftyWakeDecision,
  eligibleGroupMembers,
  enqueueDeftyWake,
  finishDeftyWake,
  groupMentionHandles,
  normalizeChatMentions,
  planLockedMcpWake,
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
import { getActiveOrgMembership } from '../../../org-membership.js';

function unexpiredToken(ctx:HumanToolContext) {
  return sql`SELECT 1 FROM oauth_access_tokens
    WHERE org_id = ${ctx.org_id} AND user_id = ${ctx.user_id} AND id = ${ctx.token_id}
      AND expires_at > (clock_timestamp() AT TIME ZONE 'UTC')`;
}

// Both pg_settings values use milliseconds. Zero means unlimited. These
// limits apply to individual waits and statements within this transaction.
async function boundWait(tx:DbTransaction) {
  await tx.execute(sql`SELECT
    set_config('lock_timeout',least(1500,nullif(l.setting::integer,0))::text || 'ms',true),
    set_config('statement_timeout',least(10000,nullif(s.setting::integer,0))::text || 'ms',true)
    FROM pg_settings l CROSS JOIN pg_settings s
    WHERE l.name='lock_timeout' AND s.name='statement_timeout'`);
}

// Lock both people during DM setup. The message transaction separately
// locks delivery access and decides wakes from that current membership.
async function findOrCreateHumanDmSpace(ctx: HumanToolContext, otherUserId: string, create = false) {
  if (otherUserId === ctx.user_id) return null;
  // Both directions share one lock. The lookup must be a separate statement
  // so READ COMMITTED sees a conversation committed while this call waited.
  const pairKey = JSON.stringify(['human-dm', ctx.org_id, ...[ctx.user_id, otherUserId].sort()]);
  let authorized = false;
  return db.transaction(async tx => {
    await authorizeFresh(tx,ctx,otherUserId,pairKey);
    authorized = true;
    const {rows: [pair]} = await tx.execute<{sender_name: string | null; recipient_name: string | null}>(sql`
      SELECT me.name AS sender_name, other_person.name AS recipient_name
      FROM org_members sender JOIN org_members recipient ON recipient.org_id = sender.org_id
      JOIN users me ON me.id = sender.user_id JOIN users other_person ON other_person.id = recipient.user_id
      WHERE sender.org_id = ${ctx.org_id} AND sender.user_id = ${ctx.user_id} AND sender.is_active
        AND recipient.user_id = ${otherUserId} AND recipient.is_active
        AND ${liveRoomPersonSql(ctx.org_id, 'other_person', true)}
        AND (sender.role IN ('owner','admin','member') OR EXISTS (
          SELECT 1 FROM space_members mine JOIN spaces shared ON shared.id = mine.space_id
          JOIN space_members theirs ON theirs.space_id = mine.space_id
          WHERE shared.org_id = sender.org_id AND mine.user_id = sender.user_id AND theirs.user_id = recipient.user_id
          FOR SHARE OF shared FOR KEY SHARE OF mine, theirs NOWAIT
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
      LIMIT 1 FOR SHARE OF s FOR KEY SHARE OF mine, theirs NOWAIT
    `);
    if (existing) return existing;
    if (!create) return {needsCreation:true} as const;
    await checkExpiry(tx,ctx);
    const [space] = await tx.insert(spaces).values({
      org_id: ctx.org_id, type: 'dm', created_by: ctx.user_id,
      name: [pair.sender_name ?? 'Me', pair.recipient_name ?? 'Member'].sort().join(', '),
    }).returning({id: spaces.id});
    if (!space) throw new Error('Could not create conversation');
    await tx.insert(spaceMembers).values([ctx.user_id, otherUserId].map(user_id => ({space_id: space.id, user_id})));
    return space;
  }).catch(error => {
    if (error instanceof McpWriteError) return errorResult(error.code + ': ' + error.message);
    const interrupted = interruptedWrite(error,authorized && ctx.principal_kind === 'human',true);
    if (interrupted) return interrupted;
    throw error;
  });
}

type RoomType = typeof spaces.$inferSelect.type;
const directRoom = (type:RoomType) => type === 'dm' || type === 'agent_conversation';
type CheckedRoom = {type: RoomType; peer: string | null};
const sealedRoom = sql<boolean>`EXISTS (SELECT 1 FROM app_private_defty_seals seal
  WHERE seal.org_id = ${spaces.org_id} AND seal.space_id = ${spaces.id})`;

async function checkRoom(ctx: HumanToolContext, spaceId: string, hidden: string, missing: string) {
  const [room] = await db.select({archived: spaces.is_archived, type: spaces.type, sealed: sealedRoom, member: spaceMembers.user_id,
    peer: sql<string | null>`CASE WHEN ${spaces.type} IN ('dm','agent_conversation') THEN (
      SELECT peer.user_id FROM space_members peer JOIN users u ON u.id = peer.user_id
      JOIN org_members om ON om.user_id = u.id AND om.org_id = ${spaces.org_id} AND om.is_active
      WHERE peer.space_id = ${spaces.id} AND peer.user_id <> ${ctx.user_id} AND ${liveRoomPersonSql(ctx.org_id,'u')}
      LIMIT 1) END`,
    wider:sql<boolean>`${spaces.type} = 'agent_conversation' AND
      (SELECT count(*) FROM space_members WHERE space_id = ${spaces.id}) > 2`})
    .from(spaces).leftJoin(spaceMembers, and(eq(spaces.id, spaceMembers.space_id), eq(spaceMembers.user_id, ctx.user_id)))
    .where(and(eq(spaces.org_id, ctx.org_id), eq(spaces.id, spaceId), activeHumanMemberSql(ctx),
      sql`(${spaces.type} <> 'dm' OR (SELECT count(*) FROM space_members WHERE space_id = ${spaces.id}) = 2)`,
      sql`(${spaceMembers.user_id} IS NOT NULL OR ${unjoinedPublicSpaceReadableSql(ctx.user_id)})`))
    .limit(1);
  if (!room) return errorResult(hidden);
  if (!room.member) return errorResult(missing);
  if (room.archived) return errorResult('This space is archived');
  if (room.sealed) return errorResult('Use the reviewed private context turn');
  if (room.wider) return errorResult('Confirm all participants and send this agent conversation in Web.');
  if (directRoom(room.type) && !room.peer) return errorResult('FORBIDDEN: Recipient unavailable');
  return {type:room.type,peer:room.peer};
}

// Use the same bounded ancestry for preflight, publication and replay. A
// missing, deleted, cross-room or cyclic link never resolves to a live root.
function threadPath(orgId: string, anchor: string) {
  return sql`WITH RECURSIVE path AS (
    SELECT id, parent_id, space_id, 0 AS depth FROM messages
    WHERE org_id = ${orgId} AND id = ${anchor} AND NOT is_deleted
    UNION ALL
    SELECT m.id, m.parent_id, m.space_id, p.depth + 1 FROM path p JOIN messages m ON m.id = p.parent_id
    WHERE m.org_id = ${orgId} AND m.space_id = p.space_id AND NOT m.is_deleted AND p.depth < 50
  )`;
}

async function liveRoot(ctx: HumanToolContext, anchor: string) {
  const result = await db.execute<{id:string;space_id:string}>(sql`${threadPath(ctx.org_id,anchor)}
    SELECT id, space_id FROM path WHERE parent_id IS NULL`);
  return result.rows[0];
}

function lockedThread(ctx: HumanToolContext, anchor: string, root: string | SQLWrapper) {
  return sql`EXISTS (${threadPath(ctx.org_id,anchor)}, locked AS (
    SELECT m.id FROM path p JOIN messages m ON m.id = p.id
    WHERE m.org_id = ${ctx.org_id} AND m.space_id = ${spaces.id} AND NOT m.is_deleted
      AND m.parent_id IS NOT DISTINCT FROM p.parent_id
    ORDER BY m.id FOR SHARE OF m NOWAIT
  ) SELECT 1 FROM path p WHERE p.parent_id IS NULL AND p.id = ${root}
      AND (SELECT count(*) FROM locked) = p.depth + 1)`;
}

// space_member_unique covers both identity columns. KEY SHARE excludes
// deletes and key moves while allowing mute/read updates. All mutable
// authority flags remain protected by SHARE, including employee retirement.
function joined(userId: string) {
  return sql`EXISTS (SELECT 1 FROM space_members sm WHERE sm.space_id = ${spaces.id}
    AND sm.user_id = ${userId} FOR KEY SHARE NOWAIT)`;
}

// Acquire mutable identities before any room lock. Keep the final NOWAIT
// recheck for a membership or employee record created during the wait.
async function lockPeople(tx:DbTransaction, orgId:string, ids:string[]) {
  await tx.select({id:users.id}).from(users).where(and(inArray(users.id,ids),
    inArray(users.id,tx.select({id:orgMembers.user_id}).from(orgMembers).where(eq(orgMembers.org_id,orgId)))))
    .orderBy(users.id).for('share');
  await tx.select({id:orgMembers.user_id}).from(orgMembers)
    .where(and(eq(orgMembers.org_id,orgId),inArray(orgMembers.user_id,ids)))
    .orderBy(orgMembers.user_id).for('share');
  await tx.select({id:agentEmployees.id}).from(agentEmployees)
    .where(and(eq(agentEmployees.org_id,orgId),inArray(agentEmployees.user_id,ids)))
    .orderBy(agentEmployees.id).for('share');
}

function lockedPeer(ctx: HumanToolContext, peer: string) {
  return sql`${spaces.type} IN ('dm','agent_conversation') AND (SELECT count(*) FROM space_members WHERE space_id = ${spaces.id}) = 2
    AND ${joined(peer)}
    AND EXISTS (SELECT 1 FROM users u JOIN org_members om ON om.user_id = u.id AND om.org_id = ${ctx.org_id}
      WHERE u.id = ${peer} AND om.is_active
        AND (u.kind <> 'agent' OR u.email = ${DEFTY_EMAIL} OR EXISTS (
          SELECT 1 FROM agent_employees e WHERE e.org_id = om.org_id AND e.user_id = u.id
            AND e.is_active AND NOT e.is_deleted FOR SHARE NOWAIT))
      FOR SHARE OF u, om NOWAIT)`;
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
  roomType: RoomType, explicit:string[], handles:string[], tool:ChatOperation, recipient?: string, threadId?: string) {
  const room = await lockRoom(tx, ctx, {spaceId});
  if (!room || room.type !== roomType || directRoom(room.type) !== !!recipient) return undefined;
  // A direct wake belongs to the locked peer. Preparation may have seen a
  // transient absence or posting-only setting, so derive eligibility here.
  const wakes = recipient ? sql<string[]>`ARRAY(
    SELECT id FROM agent_employees WHERE org_id = ${ctx.org_id} AND user_id = ${recipient}
      AND is_active AND NOT is_deleted AND runtime_kind <> 'defty_system'
      AND ${employeeNotPostingOnlyCondition()} ORDER BY id FOR SHARE NOWAIT
  )` : sql<string[]>`ARRAY[]::text[]`;
  // The room lock may have waited past group changes. Lock each live
  // expansion once for both Defty and BYOA, including thread-follow inputs.
  const groupIds = handles.length ? sql<string[]>`ARRAY(
    ${eligibleGroupMembers(tx,ctx.org_id,handles).getSQL()}
    ORDER BY user_groups.id,user_group_members.user_id
    FOR SHARE OF user_groups, user_group_members FOR SHARE OF org_members NOWAIT
  )` : sql<string[]>`ARRAY[]::text[]`;
  const addressed = recipient ? [...explicit,recipient] : explicit;
  const systemId = handles.length || addressed.length ? sql<string | null>`(
    SELECT id FROM users WHERE ${deftyIdentity(handles.length ? undefined : addressed)}
    FOR SHARE NOWAIT)` : sql<null>`NULL`;
  // Only a row passing every other delivery predicate can prove sender loss.
  const post = tool === 'message_post';
  // Nest the expression so Drizzle keeps the outer spaces.id qualifier in
  // this single-table projection instead of resolving id on space_members.
  const [visible] = await tx.select({id:spaces.id,wakes,groupIds,systemId,
    ...(post ? {senderJoined:sql<boolean>`(${joined(ctx.user_id)})`} : {})}).from(spaces)
    .where(and(eq(spaces.org_id,ctx.org_id),eq(spaces.id,spaceId),eq(spaces.is_archived,false),
      sql`NOT ${sealedRoom}`, post ? undefined : joined(ctx.user_id),
      recipient ? lockedPeer(ctx,recipient) : sql`${spaces.type} NOT IN ('dm','agent_conversation')`,
      threadId && parentId ? lockedThread(ctx,threadId,parentId) : undefined))
    .for('share', {of:spaces});
  return visible;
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
  const query = executor.select({scopes: oauthAccessTokens.scopes, grant: oauthGrants.scopes})
    .from(orgMembers)
    .innerJoin(oauthGrants, and(eq(oauthGrants.org_id, orgMembers.org_id), eq(oauthGrants.user_id, orgMembers.user_id),
      eq(oauthGrants.id, ctx.grant_id), eq(oauthGrants.client_id, ctx.client_id), isNull(oauthGrants.revoked_at)))
    .innerJoin(oauthAccessTokens, and(eq(oauthAccessTokens.grant_id, oauthGrants.id),
      eq(oauthAccessTokens.org_id, orgMembers.org_id), eq(oauthAccessTokens.user_id, orgMembers.user_id),
      eq(oauthAccessTokens.client_id, oauthGrants.client_id)))
    .where(and(member, eq(oauthAccessTokens.id, ctx.token_id), eq(oauthAccessTokens.resource, mcpResourceUrl()),
      isNull(oauthAccessTokens.revoked_at),sql`${oauthAccessTokens.expires_at} > (clock_timestamp() AT TIME ZONE 'UTC')`));
  const [row] = await (tx ? query.for('share') : query);
  return !!row
    && ctx.scopes.every(scope => row.scopes.includes(scope) && row.grant.includes(scope));
}

// Keep the pair and sorted account locks ahead of membership locks. A wait
// that fails before live authorization must reveal nothing about the target.
async function authorizeFresh(tx:DbTransaction,ctx:HumanToolContext,peer?:string,pairKey?:string) {
  if (pairKey) {
    await boundWait(tx);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${pairKey}, 0))`);
  }
  if (peer) await lockPeople(tx,ctx.org_id,[ctx.user_id,peer]);
  if (!await currentConnection(ctx,tx)) throw new McpWriteError('FORBIDDEN');
}

async function checkExpiry(tx:DbTransaction,ctx:HumanToolContext) {
  if (ctx.principal_kind !== 'oauth') return;
  // Role, scopes and revocation are locked by currentConnection or liveCredential.
  // Only expiry advances while those locks are held.
  const result = await tx.execute(unexpiredToken(ctx));
  if (!result.rows.length) throw new McpWriteError('FORBIDDEN');
}

async function projectDelivery(tx: DbTransaction, ctx: HumanToolContext, tool: ChatOperation, target: Destination, id: string, replay: boolean) {
  const {kind, recipient, spaceId, threadId} = target;
  // An old person name or email cannot establish the original recipient.
  if (kind === 'dm' && recipient === ctx.user_id) return undefined;
  if (replay && recipient) await lockPeople(tx,ctx.org_id,[recipient]);
  const locked = replay ? await lockRoom(tx,ctx,{messageId:id}) : undefined;
  const lockedId = replay ? locked?.id : spaceId;
  if (!lockedId || (spaceId && lockedId !== spaceId)) return undefined;
  // The original peer cannot be inferred from today's two-person roster.
  // Only a person-target receipt binds that identity in the original request.
  if (locked && kind === 'dm' && locked.type !== 'dm') return undefined;
  const missingPeer = locked && directRoom(locked.type) && !recipient;
  const condition = and(
    eq(messages.id,id), eq(messages.org_id,ctx.org_id), eq(messages.user_id,ctx.user_id),
    eq(messages.is_deleted,false), eq(spaces.is_archived,false), eq(messages.space_id,lockedId),
    sql`NOT ${sealedRoom}`, joined(ctx.user_id),
    threadId ? lockedThread(ctx,threadId,messages.parent_id) : isNull(messages.parent_id),
    recipient ? lockedPeer(ctx,recipient) : undefined,
  );
  const room = and(eq(spaces.id,messages.space_id),eq(spaces.org_id,messages.org_id));
  const guestReplay = replay && isGuestRole(ctx.role);
  if (missingPeer || guestReplay || requireScope(ctx, 'read:messages')) {
    const [visible] = await tx.select({id: messages.id}).from(messages)
      .innerJoin(spaces, room).where(condition).for('share', {of:messages,noWait:true});
    if (!visible) return undefined;
    if (missingPeer) {
      await checkExpiry(tx,ctx);
      throw new McpWriteError('UNKNOWN_COMPLETION');
    }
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
    .from(messages).innerJoin(spaces, room).where(condition).for('share', {of:messages,noWait:true});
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

async function prepareDelivery(ctx: HumanToolContext, spaceId: string, parentId: string | null, content: string, room: CheckedRoom) {
  const direct = directRoom(room.type);
  const explicit = parseMentions(content).userIds;
  const input = {orgId: ctx.org_id, userId: ctx.user_id, spaceId, content, parentId,
    mentionedUserIds: direct ? explicit : await resolveMentionedUserIds(content, ctx.org_id)};
  const addressed = new Set(explicit);
  // Only incidental recipients need a preparation snapshot. Explicit IDs
  // are already bound by the message and require live checks under lock.
  const employees = !direct && input.mentionedUserIds.some(id => !addressed.has(id)) ? await resolveAgentEmployeeMessageTargets({
    orgId: ctx.org_id, actorUserId: ctx.user_id, spaceId, content, mentionedUserIds: input.mentionedUserIds,
  }) : {employeeIds: [], isDirect: direct};
  const handles = groupMentionHandles(content);
  return {input, employees, room, direct, explicit, handles};
}

type PreparedDelivery = Awaited<ReturnType<typeof prepareDelivery>>;

// Wait for account/employee changes before taking the room. In particular
// an ordinary last-use update must not cause us to silently lose a wake.
async function lockEmployees(tx: DbTransaction, {input,employees,direct,explicit}: PreparedDelivery) {
  if (employees.isDirect !== direct) throw new McpWriteError('FORBIDDEN');
  if (direct) return [];
  // Explicit IDs survive a transient absence. A group-only recipient must
  // have been selected during preparation and still match the group now.
  if (!employees.employeeIds.length && !explicit.length) return [];
  const candidates = and(eq(agentEmployees.org_id,input.orgId),ne(agentEmployees.runtime_kind,'defty_system'),
    or(inArray(agentEmployees.user_id,explicit),and(inArray(agentEmployees.id,employees.employeeIds),
      inArray(agentEmployees.user_id,input.mentionedUserIds))));
  // Serialize with authorizeAgentManagement and lockMembership, which
  // change eligibility under account locks before touching memberships.
  const people = (await tx.select({id:users.id}).from(users)
    .where(inArray(users.id,tx.select({user:agentEmployees.user_id}).from(agentEmployees).where(candidates)))
    .orderBy(users.id).for('share')).map(row => row.id);
  if (!people.length) return [];
  const active = await tx.select({user:orgMembers.user_id}).from(orgMembers)
    .where(and(eq(orgMembers.org_id,input.orgId),eq(orgMembers.is_active,true),
      inArray(orgMembers.user_id,people)))
    .orderBy(orgMembers.user_id).for('share');
  if (!active.length) return [];
  return tx.select({id:agentEmployees.id,user:agentEmployees.user_id}).from(agentEmployees)
    .where(and(candidates,inArray(agentEmployees.user_id,active.map(row => row.user)),
      eq(agentEmployees.is_active,true),eq(agentEmployees.is_deleted,false),
      employeeNotPostingOnlyCondition()))
    .orderBy(agentEmployees.id).for('share', {of:agentEmployees});
}

// Refuse unresolved deletes. A rollback would otherwise lose a valid wake.
async function employeeAudience(tx: DbTransaction, prepared: PreparedDelivery,
  candidates: Awaited<ReturnType<typeof lockEmployees>>) {
  let eligible = candidates;
  if (candidates.length && prepared.room.type !== 'public') {
    const members = await tx.select({user:spaceMembers.user_id}).from(spaceMembers)
      .innerJoin(spaces,eq(spaces.id,spaceMembers.space_id))
      .where(and(eq(spaces.org_id,prepared.input.orgId),eq(spaces.id,prepared.input.spaceId),
        inArray(spaceMembers.user_id,candidates.map(row => row.user))))
      .for('key share',{of:spaceMembers,noWait:true});
    const joinedUsers = new Set(members.map(row => row.user));
    eligible = candidates.filter(row => joinedUsers.has(row.user));
  }
  return {employeeIds:eligible.map(row => row.id),isDirect:prepared.direct};
}

function deliveryAdapter(ctx: HumanToolContext, tool: ChatOperation, target: Destination, prepared?: PreparedDelivery,
  roomAccessLost?: Error) {
  let completed: {outcome: DeftyWakeOutcome; messageId: string} | undefined;
  return {
    // Legacy results were written separately and did not bind the complete
    // payload. Neither a missing result nor matching text proves this intent.
    compatibility: async () => ({status: 'unknown' as const}),
    async authorize(tx:DbTransaction) {
      if (!prepared) {
        await checkExpiry(tx,ctx);
        return !requireScope(ctx,'write:messages');
      }
      await authorizeFresh(tx,ctx,prepared.room.peer ?? undefined);
      return true;
    },
    async effect(tx: DbTransaction) {
      if (!prepared) throw new McpWriteError('UNKNOWN_COMPLETION');
      const {room,explicit,handles} = prepared;
      const {spaceId, content, parentId} = prepared.input;
      const candidates = await lockEmployees(tx,prepared);
      const visible = await lockDelivery(tx,ctx,spaceId,parentId,room.type,explicit,handles,tool,room.peer ?? undefined,target.threadId);
      if (!visible) throw new McpWriteError('FORBIDDEN');
      if (tool === 'message_post' && visible.senderJoined !== true) {
        if (visible.senderJoined === false && roomAccessLost) {
          await checkExpiry(tx,ctx);
          throw roomAccessLost;
        }
        throw new McpWriteError('FORBIDDEN');
      }
      const mentioned = new Set([...explicit,...visible.groupIds]);
      const input = {...prepared.input,mentionedUserIds:[...mentioned]};
      const decision = deftyWakeDecision(input,{roomType:room.type,peer:room.peer,systemId:visible.systemId});
      const wake = await planLockedMcpWake(tx,input,decision);
      const employees = prepared.direct ? {employeeIds:visible.wakes,isDirect:true}
        : await employeeAudience(tx,prepared,candidates.filter(row => row.user && mentioned.has(row.user)));
      await checkExpiry(tx,ctx);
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
      // Failed replay statements propagate to withIdempotency. Never query
      // an aborted transaction or infer current visibility from a lock miss.
      const result = await projectDelivery(tx, ctx, tool, target, id, !prepared);
      await checkExpiry(tx,ctx);
      if (!result && prepared) throw new McpWriteError('FORBIDDEN');
      return result;
    },
    async finish() {
      if (completed && prepared) await finishDeftyWake(completed.outcome, {...prepared.input, messageId: completed.messageId});
    },
  };
}

function interruptedWrite(error: unknown, authorized:boolean, setup = false) {
  if (!(error instanceof Error) || error instanceof McpWriteError) return;
  const detail = setup ? 'Conversation setup stopped before posting.' : 'The message transaction rolled back.';
  for (const cause of [error,error.cause]) {
    if (!(cause instanceof Error) || !('code' in cause)) continue;
    // Before credential proof (or after a possible OAuth expiry), neither
    // disclose the contended target nor misreport a revocation. Never issue
    // a second query on the failed transaction.
    if (!authorized && ['57014','55P03','40P01','40001'].includes(String(cause.code))) {
      return errorResult('CANCELLED: The request was interrupted. No message was posted.');
    }
    if (cause.code === '57014') return errorResult('CANCELLED: The database operation was cancelled. ' + detail);
    if (cause.code === '55P03' || cause.code === '40P01' || cause.code === '40001') {
      return errorResult('CONFLICT: Database contention interrupted the request. ' + detail);
    }
  }
}

async function deliver(ctx: HumanToolContext, tool: ChatOperation, target: Destination & {spaceId: string},
  parentId: string | null, content: string, room: CheckedRoom) {
  const prepared = await prepareDelivery(ctx, target.spaceId, parentId, content, room);
  const roomAccessLost = tool === 'message_post' ? new Error() : undefined;
  const adapter = deliveryAdapter(ctx, tool, target, prepared, roomAccessLost);
  let result, authorized = false;
  try {
    result = await runMcpWrite<ToolResult>({
      unkeyed: true, chatOperation:tool,
      authorize:async tx => {
        authorized = await adapter.authorize(tx);
        return authorized;
      },
      effect: adapter.effect, project: adapter.project});
  } catch (error) {
    // Drizzle rethrows the callback error only after rollback succeeds.
    if (roomAccessLost && error === roomAccessLost) return errorResult('Message destination unavailable');
    if (error instanceof NativeMentionLimitError) return errorResult('VALIDATION_ERROR: ' + error.message);
    const interrupted = interruptedWrite(error,authorized && ctx.principal_kind === 'human');
    if (interrupted) return interrupted;
    if (!(error instanceof McpWriteError)) throw error;
    // The call recorder recognizes UNKNOWN_COMPLETION. Keep the stronger
    // unkeyed guidance because repeating this call is a new send.
    if (error.code === 'UNKEYED_COMPLETION_UNKNOWN') return errorResult('UNKNOWN_COMPLETION: Verify the message in chat before taking further action. Do not retry automatically.');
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

async function connectionRefusal(ctx: HumanToolContext) {
  // The credential join already checks membership. Preserve the workspace
  // refusal when there is no credential to join against.
  if (!ctx.token_id && !await getActiveOrgMembership(ctx.org_id, ctx.user_id)) return errorResult('Workspace membership required');
  if (!await currentConnection(ctx)) return errorResult('FORBIDDEN: Invalid connection');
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
  return withCheckedReceipt('message_post', args, ctx, async () => {
    const refusal = await connectionRefusal(ctx);
    if (refusal) return refusal;
    const limit = checkMentionLimit(rawContent);
    if (limit) return limit;
    const room = await checkRoom(ctx, spaceId, 'message_post: space not found or not visible to user',
      'message_post: user is not a member of this space');
    if ('content' in room) return room;
    let parentId: string | null = null;
    if (threadId) {
      const parent = await liveRoot(ctx,threadId);
      if (!parent || parent.space_id !== spaceId) return errorResult('message_post: parent message not found in target space');
      parentId = parent.id;
    }
    // Same mention normalisation as the web route, before storage and the wake decision.
    const normalized = await normalizeChatMentions(ctx.org_id, rawContent);
    if (!normalized.ok) return errorResult(`message_post: ${normalized.error}`);
    const content = normalized.content;
    return deliver(ctx, 'message_post', target, parentId, content, room);
  }, {transaction: deliveryAdapter(ctx, 'message_post', target)});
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

  const invalid = () => errorResult('VALIDATION_ERROR: Provide one consistent message destination.');
  if (args.target != null && (typeof args.target !== 'object' || Array.isArray(args.target))) return invalid();
  const target = args.target ?? {};
  const forms = [[args.space_id,target.space_id],[args.thread_id,args.parent_id,target.thread_id,target.parent_id],
    [args.user_id,target.user_id],[args.space_name,target.space_name],[args.email,target.email],
    [args.person_name,target.person_name,target.name]];
  for (const form of forms) {
    if (form.some(v => v != null && typeof v !== 'string')) return invalid();
    if (new Set(form.map(v => typeof v === 'string' ? v.trim() : '').filter(Boolean)).size > 1) return invalid();
  }
  const first = (...values: unknown[]) => values.map(value => typeof value === 'string' ? value.trim() : '').find(Boolean);
  const directSpace = {
    space_id: first(args.space_id, target.space_id),
    space_name: first(args.space_name, target.space_name),
  };
  const threadId = first(args.thread_id, args.parent_id, target.thread_id, target.parent_id);

  const hasSpace = !!(directSpace.space_id || directSpace.space_name);
  const userId = first(args.user_id, target.user_id);
  const email = first(args.email,target.email);
  const name = first(args.person_name,target.person_name,target.name);
  if ((directSpace.space_id && directSpace.space_name) || [userId,email,name].filter(Boolean).length > 1) return invalid();
  if ((hasSpace || threadId) && (userId || email || name)) return invalid();
  if (threadId && directSpace.space_name) return invalid();
  const explicitPeer = () => errorResult('Confirm the recipient and use user_id for a direct message, or open the conversation in Web.');
  const explicitGroup = () => errorResult('Confirm the current participants in Web and use the group conversation space_id.');
  const destination: Destination = threadId ? {kind: 'thread', threadId,spaceId:directSpace.space_id}
    : hasSpace ? {kind: 'space', spaceId: directSpace.space_id}
    : {kind: 'dm', recipient: userId};
  return withCheckedReceipt('send_message', args, ctx, async () => {
    const refusal = await connectionRefusal(ctx);
    if (refusal) return refusal;
    const limit = checkMentionLimit(rawContent);
    if (limit) return limit;
    let spaceId: string | null = null;
    let parentId: string | null = null;
    let targetKind: 'space' | 'thread' | 'dm' = 'space';
    let targetUser: { id: string; name: string | null; email: string | null } | null = null;
    let normalized: Awaited<ReturnType<typeof normalizeChatMentions>> | undefined;

    if (threadId) {
      const parent = await liveRoot(ctx,threadId);
      if (!parent || (directSpace.space_id && directSpace.space_id !== parent.space_id)) {
        return errorResult('send_message: thread not found or not visible to user');
      }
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
        if (spaceResult.space.type === 'group_dm') return explicitGroup();
        if (spaceResult.space.type === 'dm' || spaceResult.space.type === 'agent_conversation') return explicitPeer();
        spaceId = spaceResult.space.id;
      }
      targetKind = 'space';
    } else {
      const memberResult = await resolveActiveMember(ctx, {
        user_id: userId,
        email, name,
        label: 'send_message target',
      });
      if (memberResult.error) return memberResult.error;
      targetUser = memberResult.user;
      if (!targetUser) return errorResult('send_message requires a space, thread, or person target');
      const peer = targetUser.id;
      const lookup = (create:boolean) => findOrCreateHumanDmSpace(ctx,peer,create);
      let dm = await lookup(false);
      if (dm && 'needsCreation' in dm) {
        normalized = await normalizeChatMentions(ctx.org_id,rawContent);
        if (!normalized.ok) return errorResult(`send_message: ${normalized.error}`);
        dm = await lookup(true);
      }
      if (!dm || 'needsCreation' in dm) return errorResult('send_message: recipient unavailable');
      if ('content' in dm) return dm;
      spaceId = dm.id;
      targetKind = 'dm';
    }

    const room = await checkRoom(ctx, spaceId,
      threadId ? 'send_message: thread not found or not visible to user' : 'space not found or not visible to user',
      threadId ? 'send_message: user is not a member of the thread space' : 'send_message: user is not a member of this space');
    if ('content' in room) return room;
    if (targetUser && (room.type !== 'dm' || room.peer !== targetUser.id)) return errorResult('FORBIDDEN: Recipient unavailable');
    if (directSpace.space_name && room.type === 'group_dm') return explicitGroup();
    if (directSpace.space_name && directRoom(room.type)) return explicitPeer();
    normalized ??= await normalizeChatMentions(ctx.org_id, rawContent);
    if (!normalized.ok) return errorResult(`send_message: ${normalized.error}`);
    return deliver(ctx, 'send_message', {kind: targetKind, spaceId, recipient: targetUser?.id, threadId},
      parentId, normalized.content, room);
  }, {transaction: deliveryAdapter(ctx, 'send_message', destination)});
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
