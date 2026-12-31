import { personalWorkAllowedSql } from '../lib/agent-personal-work.js';
import { isConversationMessageSql } from '../lib/thread-turns.js';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { postgresTextSchema } from '../lib/input-text.js';
import { nameOrderSql } from '../lib/name-order.js';
import { eq, and, asc, desc, sql, inArray, isNull } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { directChatPersonToldSql, namedOthersSql } from '../lib/direct-chat-people.js';
import { withoutEndedStatus } from '../lib/do-not-disturb.js';
import { avatarColumn } from '../lib/avatar-address.js';
import { spaces, spaceMembers, users, messages, agentEmployees, orgMembers } from '@deft/db/schema';
import { emitSpaceMemberAdded, emitToRoomReaders, emitToUser, evictActiveHuddleParticipants, getIO } from '../socket.js';
import { canReadSpace, canSelfJoinPublicSpaces, requireSpaceMembership } from '../lib/space-membership.js';
import { DEFTY_EMAIL } from '../lib/ensure-defty-membership.js';
import { keepAddedGuest, ownerMayRemoveGuest } from '../lib/general-guests.js';
import { NOTHING_NAMED, stillNamedFor } from '../lib/guest-still-named.js';
import { fullWorkspaceViewSql } from '../lib/people-visibility-sql.js';
import { peopleViewer, personVisibleSql, withoutHiddenEmails } from '../lib/people-visibility.js';
import { takeSeatInTx } from '../lib/space-seats.js';
import { closeLostRoomActionsInTx, finishLostRoomCancellations } from '../lib/lost-room-action-cancellation.js';
import { closeStoppedAgentWorkInTx, finishStoppedAgentWork, lockAffectedAgentsInTx } from '../lib/agent-stopped-work.js';
import { lockRoomAccessChange } from '../lib/room-access-lock.js';
import { applyAccessLossInTx, finishAccessLoss } from '../lib/document-access-change.js';
import { parseSharedCursor, spaceDocuments } from '../lib/chat-documents.js';
import { chatFolderTree, linkChatFolder, unlinkChatFolder } from '../lib/chat-folder-links.js';
import { ensureWorkspaceDriveOnRead, hasWorkspaceDrive } from '../lib/drives.js';
import { isPausedStart } from '../lib/paused-start.js';
import { DocumentRefusal } from '../lib/documents.js';
import { jsonBody } from '../lib/request-body.js';
import { getActiveOrgMembership } from '../lib/org-membership.js';
import { roomRead } from '../lib/room-notices.js';
import { refreshDeliveryLines } from '../lib/agent-delivery-line.js';

export const spaceRoutes = new Hono();

const NOT_A_MEMBER = { error: 'Not a member of this space', code: 'FORBIDDEN' } as const;

/**
 * Whether this person manages the space as its creator: renames it, takes
 * people out, closes it. A guest only while they are in it; anyone else also
 * after leaving it, as before.
 */
async function managesAsCreator(space: { id: string; created_by: string | null }, user: { id: string; org_id: string }) {
  return space.created_by === user.id
    && (!(await peopleViewer(user.org_id, user.id)).guest || requireSpaceMembership(space.id, user.id, user.org_id));
}

/**
 * Creator-only routes: a missing space, a space in another org and a same-org
 * space the caller is neither in nor manages all get the one denial the
 * membership-guarded routes use (W1-g), so the creator check cannot be used to
 * probe for a private space's existence (S4-f).
 */
async function canSeeSpaceForCreatorRoute(space: { id: string; created_by: string | null }, user: { id: string; org_id: string }) {
  return (await managesAsCreator(space, user)) || requireSpaceMembership(space.id, user.id, user.org_id);
}

/**
 * Removes one person from a space and, in the same transaction, cancels the
 * messages they had scheduled for it: posting needs membership, so those
 * messages could never be sent and must not stay listed as pending.
 *
 * The membership row goes first. Scheduling a message holds a share lock on
 * that row until its own transaction commits (routes/scheduled.ts), so the
 * delete waits for any scheduling in flight and the cancel that follows sees
 * the message it wrote; a scheduling that starts later finds no membership.
 * The cancel skips rows the send worker holds, so it never waits on the
 * worker while the worker waits on the membership row.
 *
 * With `allowed`, it is asked under the person's lock, which a change of their
 * role takes too; when it says no, nothing is removed and the answer is null.
 */
async function removeSpaceMember(orgId: string, spaceId: string, userId: string, allowed?: (tx: Pick<typeof db, 'select'>) => Promise<boolean>) {
  const done = await db.transaction(async (tx) => {
    // DFX2: the person's room-access lock first (lib/room-access-lock.ts).
    await lockRoomAccessChange(tx, orgId, userId);
    if (allowed && !(await allowed(tx))) return null;
    // The agents before the room, which the delete locks: a schedule's work takes them in this order (lib/agent-schedules.ts).
    await lockAffectedAgentsInTx(tx, { orgId, askerId: userId, removedFromSpaceId: spaceId });
    const [room] = await tx.select({ type: spaces.type, is_archived: spaces.is_archived })
      .from(spaces)
      .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, orgId)))
      .limit(1)
      .for('update');
    if (!room) return null;
    if (room.type === 'dm' || room.type === 'agent_conversation') return 'fixed_members' as const;
    if (room.is_archived) return 'archived' as const;
    const { removed, ownAgents } = await takeSeatInTx(tx, { orgId, spaceId, userId });
    // Removing the seat changes visibility immediately. Lock agents and their
    // requests before the room and document hooks take proposal locks.
    const stoppedWork = removed.length ? await closeStoppedAgentWorkInTx(tx, { orgId, askerId: userId, removedFromSpaceId: spaceId }) : null;
    // DFX2: their pending assistant actions from this room close with a
    // reason, committed with the removal.
    const closedActions = removed.length ? await closeLostRoomActionsInTx(tx, { orgId, requesterId: userId }) : [];
    // Drives and documents (rule C3): what the chat was given (drive
    // memberships, links, shares) leaves with the person, in this transaction.
    const change = { orgId, spaceId, userIds: [userId, ...ownAgents] };
    const documentLoss = removed.length ? { change, result: await applyAccessLossInTx(tx, change) } : null;
    return { removed, closedActions, documentLoss, stoppedWork };
  });
  if (!done || done === 'fixed_members' || done === 'archived') return done;
  const { removed, closedActions, documentLoss, stoppedWork } = done;
  // Receipts and attention items (never throws; the sweep repairs a failure).
  if (removed.length) await refreshDeliveryLines(orgId, { spaceId, userId });
  await finishLostRoomCancellations(orgId, closedActions);
  if (stoppedWork) await finishStoppedAgentWork(stoppedWork);
  if (documentLoss) await finishAccessLoss(documentLoss.change, documentLoss.result);
  return removed;
}

const VALID_SPACE_TYPES = ['public', 'private', 'dm', 'group_dm'] as const;

function visibleLiveSpaceMemberForOrg(orgId: string) {
  return sql`
    (
      ${users.kind} <> 'agent'
      OR ${users.email} = ${DEFTY_EMAIL}
      OR EXISTS (
        SELECT 1
        FROM ${agentEmployees}
        WHERE ${agentEmployees.user_id} = ${users.id}
          AND ${agentEmployees.org_id} = ${orgId}
          AND ${agentEmployees.is_active} = true
          AND ${agentEmployees.is_deleted} = false
      )
    )
  `;
}

const createSpaceSchema = z.object({
  name: postgresTextSchema.min(1),
  type: z.string().optional().default('public'),
  description: postgresTextSchema.nullable().optional(),
  user_ids: z.array(z.string()).optional(), // For DMs: array of user IDs to include
});

const updateSpaceSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  topic: z.string().optional(),
});

/** A room is in the lists of the people in it only, so only they are told that it is there: its id, nothing else. */
function tellRoomIsThere(orgId: string, userIds: Iterable<string>, spaceId: string): void {
  for (const id of new Set(userIds)) emitToUser(orgId, id, 'space:created', { id: spaceId });
}

// POST /api/spaces — create space
spaceRoutes.post('/', async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json();
    const parsed = createSpaceSchema.safeParse(body);
    if (!parsed.success) {
      console.error('Create space validation error:');
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    const { name, description } = parsed.data;
    const user_ids = parsed.data.user_ids ? [...new Set(parsed.data.user_ids)] : undefined;
    const type = (VALID_SPACE_TYPES as readonly string[]).includes(parsed.data.type)
      ? (parsed.data.type as typeof VALID_SPACE_TYPES[number])
      : 'public';

    if (type === 'public') {
      const membership = await getActiveOrgMembership(user.org_id, user.id);
      if (!membership || membership.role === 'guest') {
        return c.json({ error: 'Guests cannot create public spaces', code: 'FORBIDDEN' }, 403);
      }
    }

    // Dedup DMs and group_dms by exact member set (caller + user_ids).
    // Group DM semantics: same set of people = same conversation.
    if (type === 'dm' || type === 'group_dm') {
      const targetSet = new Set<string>([user.id, ...(user_ids ?? []).filter((id) => id !== user.id)]);
      // 1:1 dm requires exactly the caller + one other; group_dm requires >= 3 members.
      if (type === 'dm' && targetSet.size !== 2) {
        return c.json({ error: 'A direct message requires exactly one other member', code: 'VALIDATION_ERROR' }, 400);
      }
      if (type === 'group_dm' && targetSet.size < 3) {
        return c.json({ error: 'A group direct message requires at least two other members', code: 'VALIDATION_ERROR' }, 400);
      }
      // A guest may start a conversation only with people they can already
      // see; anyone else is answered like an unknown id (lib/people-visibility.ts).
      const viewer = await peopleViewer(user.org_id, user.id);
      const visibleTargets = await db.select({ id: users.id,
        mayInvite: personalWorkAllowedSql({ kind: 'seat', orgId: user.org_id, actor: user.id, userId: users.id }),
      })
        .from(orgMembers)
        .innerJoin(users, eq(orgMembers.user_id, users.id))
        .where(and(
          eq(orgMembers.org_id, user.org_id),
          eq(orgMembers.is_active, true),
          inArray(users.id, [...targetSet]),
          visibleLiveSpaceMemberForOrg(user.org_id),
          personVisibleSql(viewer, users.id),
        ));
      if (visibleTargets.length !== targetSet.size) {
        return c.json({ error: 'All DM members must be active members of this org', code: 'INVALID_MEMBER' }, 400);
      }

      if (visibleTargets.some(row => !row.mayInvite)) {
        return c.json({ error: 'Only the owner of this personal agent can send it work.', code: 'FORBIDDEN' }, 403);
      }
      const expectedSize = targetSet.size;
      const candidateSpaces = await db.select({ space_id: spaceMembers.space_id })
        .from(spaceMembers)
        .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
        .where(and(
          eq(spaces.type, type),
          eq(spaces.org_id, user.org_id),
          eq(spaceMembers.user_id, user.id),
        ))
        .orderBy(asc(spaces.is_archived), asc(spaces.created_at), asc(spaces.id));
      for (const cand of candidateSpaces) {
        const memberRows = await db.select({ user_id: spaceMembers.user_id })
          .from(spaceMembers)
          .where(eq(spaceMembers.space_id, cand.space_id));
        if (memberRows.length !== expectedSize) continue;
        const memberSet = new Set(memberRows.map((m) => m.user_id));
        let allMatch = true;
        for (const id of targetSet) if (!memberSet.has(id)) { allMatch = false; break; }
        if (allMatch) {
          const [existingSpace] = await db.select().from(spaces).where(eq(spaces.id, cand.space_id)).limit(1);
          if (!existingSpace) continue;
          if (!existingSpace.is_archived) return c.json(existingSpace, 200);

          const [restoredSpace] = await db.update(spaces)
            .set({ is_archived: false })
            .where(and(
              eq(spaces.id, existingSpace.id),
              eq(spaces.org_id, user.org_id),
            ))
            .returning();
          if (!restoredSpace) {
            return c.json({ error: 'Space not found', code: 'NOT_FOUND' }, 404);
          }
          tellRoomIsThere(user.org_id, targetSet, restoredSpace.id);
          return c.json(restoredSpace, 200);
        }
      }
    }

    const space = await db.transaction(async (tx) => {
      const [space] = await tx.insert(spaces).values({
        org_id: user.org_id,
        name,
        type,
        description,
        created_by: user.id,
      }).returning();

      // Add creator as member
      await tx.insert(spaceMembers).values({
        space_id: space!.id,
        user_id: user.id,
      });

      // For DMs: add all specified users as members
      if ((type === 'dm' || type === 'group_dm') && user_ids && user_ids.length > 0) {
        const memberValues = user_ids
          .filter((uid) => uid !== user.id) // Don't duplicate creator
          .map((uid) => ({
            space_id: space!.id,
            user_id: uid,
          }));

        if (memberValues.length > 0) {
          await tx.insert(spaceMembers).values(memberValues);
        }
      }

      return space;
    });

    // Clients read names, types and members through the membership-checked GET /api/spaces.
    tellRoomIsThere(user.org_id, [user.id, ...((type === 'dm' || type === 'group_dm') && user_ids ? user_ids : [])], space!.id);

    return c.json(space, 201);
  } catch (err) {
    console.error('Failed to create space:');
    return c.json({ error: 'Failed to create space', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/spaces — list spaces for current org (with last_read_message_id)
spaceRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');

    const orgSpaces = await db.select({
      id: spaces.id,
      name: spaces.name,
      type: spaces.type,
      created_by: spaces.created_by,
      description: spaces.description,
      topic: spaces.topic,
      is_default: spaces.is_default,
      is_archived: spaces.is_archived,
      is_muted: spaceMembers.is_muted,
      notification_level: spaceMembers.notification_level,
      created_at: spaces.created_at,
      last_read_message_id: spaceMembers.last_read_message_id,
      last_read_at: spaceMembers.last_read_at,
    })
      .from(spaces)
      .innerJoin(spaceMembers, and(
        eq(spaces.id, spaceMembers.space_id),
        eq(spaceMembers.user_id, user.id),
      ))
      .where(
        and(
          eq(spaces.org_id, user.org_id),
          eq(spaces.is_archived, false),
        )
      );

    // Attach member_ids to DM and group_dm rows so the sidebar can render
    // them without name string-matching. Single bulk query.
    const dmSpaceIds = orgSpaces.filter((s) => s.type === 'dm' || s.type === 'group_dm').map((s) => s.id);
    let memberIdsBySpace = new Map<string, string[]>();
    // The people in them that member_ids leaves out: they left the workspace, or are a paused agent.
    const pastMembersBySpace = new Map<string, Array<{ id: string; name: string; left: boolean }>>();
    if (dmSpaceIds.length > 0) {
      const memberRows = await db.select({
        space_id: spaceMembers.space_id,
        user_id: spaceMembers.user_id,
        name: users.name,
        told: directChatPersonToldSql(user),
        // Of an agent a guest is not told: their list of people names neither a paused nor a removed one.
        left: sql<boolean>`(NOT COALESCE(${orgMembers.is_active}, false) AND (${users.kind} <> 'agent' OR ${fullWorkspaceViewSql(user.id, sql`${user.org_id}`)}))`,
        present: sql<boolean>`(COALESCE(${orgMembers.is_active}, false) AND ${visibleLiveSpaceMemberForOrg(user.org_id)})`,
        // On the reader's own row: who else the chat is named after, and whether to say that they are not in it any more.
        named: sql<string | null>`CASE WHEN ${users.id} = ${user.id} THEN ${namedOthersSql(users.name)} END`,
        tells: sql<boolean>`(${users.id} = ${user.id} AND ${fullWorkspaceViewSql(user.id, sql`${user.org_id}`)})`,
      })
        .from(spaceMembers)
        .innerJoin(spaces, eq(spaceMembers.space_id, spaces.id))
        .innerJoin(users, eq(spaceMembers.user_id, users.id))
        .leftJoin(orgMembers, and(
          eq(orgMembers.user_id, users.id),
          eq(orgMembers.org_id, user.org_id),
        ))
        .where(inArray(spaceMembers.space_id, dmSpaceIds));
      for (const row of memberRows) {
        if (!row.present && !row.told) continue;
        if (!row.present) {
          pastMembersBySpace.set(row.space_id, [...pastMembersBySpace.get(row.space_id) ?? [], { id: row.user_id, name: row.name, left: row.left }]);
          continue;
        }
        const existing = memberIdsBySpace.get(row.space_id) ?? [];
        existing.push(row.user_id);
        memberIdsBySpace.set(row.space_id, existing);
      }
      // Somebody removed from the workspace has no row in the chat any more: where the reader is told of nobody else, its name tells who they were.
      const others = new Set(memberRows.flatMap((row) => (row.user_id !== user.id && (row.present || row.told) ? row.space_id : [])));
      const chats = new Map(orgSpaces.map((space) => [space.id, space]));
      for (const row of memberRows) {
        if (!row.named || others.has(row.space_id)) continue;
        const { name, type } = chats.get(row.space_id)!;
        pastMembersBySpace.set(row.space_id, (type === 'group_dm' ? row.named.split(', ') : [row.named])
          .map((person, index) => ({ id: `${row.space_id}:${index}`, name: person, left: row.tells && row.named !== name })));
      }
    }

    const enriched = orgSpaces.map(({ created_by, ...s }) => ({
      ...s,
      can_rename: (s.type === 'public' || s.type === 'private') && created_by === user.id,
      // Not for a direct message of two: it would leave a conversation with nobody.
      can_remove_members: (s.type === 'public' || s.type === 'private' || s.type === 'group_dm') && created_by === user.id,
      member_ids: memberIdsBySpace.get(s.id),
      past_members: pastMembersBySpace.get(s.id),
    }));

    return c.json(enriched);
  } catch (err) {
    console.error('Failed to fetch spaces:');
    return c.json({ error: 'Failed to fetch spaces', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/spaces/unread — get unread counts for all spaces (must be before /:id)
spaceRoutes.get('/unread', async (c) => {
  try {
    const user = c.get('user');

    // One count per joined room, of the messages after its marker only. A
    // message carries its room's workspace, which leads the index this reads
    // (message_top_level_org_space_created_idx).
    const unread = db.select({ count: sql<number>`count(*)::int`.as('unread_count') })
      .from(messages)
      .where(and(
        eq(messages.org_id, user.org_id),
        eq(messages.space_id, spaceMembers.space_id),
        // Compare the joined marker in PostgreSQL to preserve microseconds.
        sql`${messages.created_at} > COALESCE(${spaceMembers.last_read_at}, 'epoch'::timestamp)`,
        eq(messages.is_deleted, false),
        isConversationMessageSql(messages.metadata),
        sql`${messages.user_id} != ${user.id}`,
        isNull(messages.parent_id),
      ))
      .as('unread');
    const counts = await db.select({
      space_id: spaceMembers.space_id,
      unread: unread.count,
    })
      .from(spaceMembers)
      .innerJoin(spaces, eq(spaceMembers.space_id, spaces.id))
      .innerJoinLateral(unread, sql`${unread.count} > 0`)
      .where(and(
        eq(spaceMembers.user_id, user.id),
        eq(spaces.org_id, user.org_id),
        eq(spaces.is_archived, false),
      ));

    return c.json(counts);
  } catch (err) {
    console.error('Failed to fetch unread counts:');
    return c.json({ error: 'Failed to fetch unread counts', code: 'INTERNAL_ERROR' }, 500);
  }
});

const browseQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  include_joined: z.enum(['1', 'true', '0', 'false']).optional(),
});

// GET /api/spaces/browse — public spaces of the caller's org (must be before /:id).
// Returns only directory fields. A member who is not a guest may also read a
// public space before joining (details, member list, messages, threads, edit
// history, pins, clips, attachments); every write stays membership-gated.
spaceRoutes.get('/browse', async (c) => {
  try {
    const user = c.get('user');
    const parsed = browseQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    if (!(await canSelfJoinPublicSpaces(user.id, user.org_id))) {
      return c.json({ error: 'Browsing spaces is not available', code: 'FORBIDDEN' }, 403);
    }
    const { q, limit, offset } = parsed.data;
    const includeJoined = parsed.data.include_joined === '1' || parsed.data.include_joined === 'true';
    const isMember = sql<boolean>`(${spaceMembers.id} IS NOT NULL)`;
    const memberCount = sql<number>`(
      SELECT count(*)::int FROM ${spaceMembers} sm
      INNER JOIN ${orgMembers} om ON om.user_id = sm.user_id AND om.org_id = ${user.org_id} AND om.is_active = true
      WHERE sm.space_id = ${spaces.id}
    )`;
    const conditions = [
      eq(spaces.org_id, user.org_id),
      eq(spaces.type, 'public'),
      eq(spaces.is_archived, false),
    ];
    if (!includeJoined) conditions.push(sql`${spaceMembers.id} IS NULL`);
    if (q) conditions.push(sql`${spaces.name} ILIKE ${`%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`}`);

    const rows = await db.select({
      id: spaces.id,
      name: spaces.name,
      description: spaces.description,
      topic: spaces.topic,
      created_at: spaces.created_at,
      member_count: memberCount,
      is_member: isMember,
    })
      .from(spaces)
      .leftJoin(spaceMembers, and(eq(spaceMembers.space_id, spaces.id), eq(spaceMembers.user_id, user.id)))
      .where(and(...conditions))
      .orderBy(sql`lower(${nameOrderSql(spaces.name)})`, asc(spaces.id))
      .limit(limit)
      .offset(offset);

    return c.json({ spaces: rows });
  } catch (err) {
    console.error('Failed to browse spaces:');
    return c.json({ error: 'Failed to browse spaces', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/spaces/:id/join — the caller adds themselves to a public space of their org.
// Any space they may not join gets the same denial as a space they cannot see.
spaceRoutes.post('/:id/join', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('id');
    // The caller's user and org membership rows stay share-locked until the
    // membership row is written. A new membership locks the space row FOR
    // UPDATE first, the lock the space_members trigger takes, so concurrent
    // joins queue on it and a concurrent archive is seen or waits. An existing
    // member returns before taking the space lock.
    const joinableSpace = and(
      eq(spaces.id, spaceId),
      eq(spaces.org_id, user.org_id),
      eq(spaces.type, 'public'),
      eq(spaces.is_archived, false),
    );
    const result = await db.transaction(async (tx) => {
      if (!(await canSelfJoinPublicSpaces(user.id, user.org_id, tx))) return null;
      const [space] = await tx.select({ id: spaces.id }).from(spaces).where(joinableSpace).limit(1);
      if (!space) return null;
      const [existing] = await tx.select({ id: spaceMembers.id })
        .from(spaceMembers)
        .where(and(eq(spaceMembers.space_id, space.id), eq(spaceMembers.user_id, user.id)))
        .limit(1);
      if (existing) return { space, inserted: [] };
      const [locked] = await tx.select({ id: spaces.id }).from(spaces).where(joinableSpace).limit(1).for('update');
      if (!locked) return null;
      const inserted = await tx.insert(spaceMembers)
        .values({ space_id: space.id, user_id: user.id })
        .onConflictDoNothing()
        .returning({ id: spaceMembers.id });
      return { space, inserted };
    });
    if (!result) return c.json(NOT_A_MEMBER, 403);
    const { space, inserted } = result;

    if (inserted.length > 0) {
      const io = getIO();
      if (io) {
        io.to([`space:${space.id}`, `org-user:${user.org_id}:${user.id}`])
          .emit('space:member_joined', { space_id: space.id, user_id: user.id });
      }
    }

    return c.json({ space_id: space.id, already_member: inserted.length === 0 });
  } catch (err) {
    console.error('Failed to join space:');
    return c.json({ error: 'Failed to join space', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/spaces/:id — get single space
spaceRoutes.get('/:id', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('id');

    const [space] = await db.select()
      .from(spaces)
      .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, user.org_id)))
      .limit(1);

    // Reading: a member of the space, or a member of the workspace (never a
    // guest) reading a public space before joining it. A missing space, a
    // space in another org and a same-org space the caller may not read all
    // get one identical denial (W1-g).
    const canRead = space ? await canReadSpace(spaceId, user.id, user.org_id) : false;
    if (!space || !canRead) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);

    return c.json(space);
  } catch (err) {
    console.error('Failed to fetch space:');
    return c.json({ error: 'Failed to fetch space', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/spaces/:id/documents[?cursor=] — the chat's Docs tab (F13;
// lib/chat-documents.ts): its linked drive, whether the caller may link one
// (`can_link`), and the documents shared into it, as far as the caller can
// open them, each with the caller's role, 50 a page with `next_cursor`;
// hidden drive and folder names are null. Needs a seat in the chat (a public
// chat's reader who hasn't joined is refused, like a missing chat). The seat
// check and each page's reads share one read-only, repeatable-read snapshot.
// A cursor the server didn't issue is 400.
spaceRoutes.get('/:id/documents', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('id');
    const rawCursor = c.req.query('cursor');
    const cursor = rawCursor === undefined ? null : parseSharedCursor(rawCursor);
    if (rawCursor !== undefined && !cursor) return c.json({ error: 'Invalid cursor', code: 'VALIDATION_ERROR' }, 400);
    const read = () => db.transaction(async (tx) => {
      if (!(await requireSpaceMembership(spaceId, user.id, user.org_id, tx))) return null;
      // A first page in a workspace whose Workspace drive isn't made yet (nothing has asked for the drive
      // list): `can_link` must count it, so it is made and the page read again. While paused, writes nothing.
      if (cursor === null && !isPausedStart() && !(await hasWorkspaceDrive(tx, user.org_id))) return 'no_workspace_drive' as const;
      return spaceDocuments(tx, user.id, user.org_id, spaceId, cursor);
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
    let listed = await read();
    if (listed === 'no_workspace_drive') {
      await ensureWorkspaceDriveOnRead(user.org_id);
      listed = await read();
    }
    if (!listed || listed === 'no_workspace_drive') return c.json(NOT_A_MEMBER, 403);
    return c.json(listed);
  } catch (err) {
    console.error('Failed to list the space’s documents:');
    return c.json({ error: 'Failed to list the documents', code: 'INTERNAL_ERROR' }, 500);
  }
});

// The chat's folder (lib/chat-folder-links.ts holds the rules and the lock order).
// POST /api/spaces/:id/folder-link { role, drive_id, name, parent_folder_id? } makes a
// folder and links it in one transaction; { role, folder_id } links an existing one.
// Needs a seat in the chat and edit on the drive; the role is edit, comment or view.
const folderLinkRoleSchema = z.enum(['full', 'edit', 'comment', 'view']);
const folderLinkSchema = z.union([
  z.object({
    role: folderLinkRoleSchema,
    drive_id: z.string().trim().min(1).max(200),
    name: z.string().trim().min(1).max(200),
    parent_folder_id: z.string().trim().min(1).max(200).nullable().optional(),
  }).strict(),
  z.object({ role: folderLinkRoleSchema, folder_id: z.string().trim().min(1).max(200) }).strict(),
]);

function folderLinkFailure(c: Context, error: unknown, what: string) {
  if (error instanceof DocumentRefusal) return c.json({ error: error.message, code: error.code }, error.status);
  console.error('[spaces] a chat folder request failed');
  return c.json({ error: `Failed to ${what}`, code: 'INTERNAL_ERROR' }, 500);
}

spaceRoutes.post('/:id/folder-link', async (c) => {
  try {
    const user = c.get('user');
    const parsed = folderLinkSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    const body = parsed.data;
    const target = 'folder_id' in body
      ? { folderId: body.folder_id }
      : { driveId: body.drive_id, name: body.name, parentFolderId: body.parent_folder_id ?? null };
    // The home this request made, read under its own locks (lib/chat-folder-links.ts).
    const folder = await linkChatFolder({ orgId: user.org_id, userId: user.id, spaceId: c.req.param('id'), role: body.role, target });
    return c.json({ linked_folder: folder }, 201);
  } catch (error) {
    return folderLinkFailure(c, error, 'link the folder');
  }
});

// DELETE /api/spaces/:id/folder-link { link_id }: unlinks the chat's folder that the caller saw
// (a seat in the chat and edit on the drive). 409 LINK_CHANGED when the chat's folder is now another one.
const folderUnlinkSchema = z.object({ link_id: z.string().trim().min(1).max(200) }).strict();
spaceRoutes.delete('/:id/folder-link', async (c) => {
  try {
    const user = c.get('user');
    const parsed = folderUnlinkSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    await unlinkChatFolder({ orgId: user.org_id, userId: user.id, spaceId: c.req.param('id'), linkId: parsed.data.link_id });
    return c.json({ success: true });
  } catch (error) {
    return folderLinkFailure(c, error, 'unlink the folder');
  }
});

// GET /api/spaces/:id/folder-link/tree: the chat's folder as a tree, for the Docs tab: its
// folders, and the documents under it the caller can open. Needs a seat; one read-only,
// repeatable-read snapshot. 404 when the chat has no folder that gives anything.
spaceRoutes.get('/:id/folder-link/tree', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('id');
    const tree = await db.transaction(async (tx) => {
      if (!(await requireSpaceMembership(spaceId, user.id, user.org_id, tx))) return 'not_member' as const;
      return chatFolderTree(tx, user.id, user.org_id, spaceId);
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
    if (tree === 'not_member') return c.json(NOT_A_MEMBER, 403);
    if (!tree) return c.json({ error: 'This chat has no linked folder', code: 'NOT_FOUND' }, 404);
    return c.json(tree);
  } catch (error) {
    return folderLinkFailure(c, error, 'list the folder');
  }
});

// PATCH /api/spaces/:id — update space (name, description, topic)
spaceRoutes.patch('/:id', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('id');
    const body = await c.req.json();
    const parsed = updateSpaceSchema.safeParse(body);

    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    const [existing] = await db.select()
      .from(spaces)
      .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, user.org_id)))
      .limit(1);

    if (!existing || !(await canSeeSpaceForCreatorRoute(existing, user))) return c.json(NOT_A_MEMBER, 403);

    // Only creator can update (could extend to admin/owner check)
    if (!(await managesAsCreator(existing, user))) {
      return c.json({ error: 'Forbidden', code: 'FORBIDDEN' }, 403);
    }

    if (existing.type !== 'public' && existing.type !== 'private') {
      return c.json({ error: 'Direct messages and agent conversations cannot be renamed', code: 'FORBIDDEN' }, 403);
    }
    if (existing.is_archived) {
      return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
    }

    const updateData: Record<string, any> = {};
    if (parsed.data.name !== undefined) updateData.name = parsed.data.name;
    if (parsed.data.description !== undefined) updateData.description = parsed.data.description;
    if (parsed.data.topic !== undefined) updateData.topic = parsed.data.topic;

    if (Object.keys(updateData).length === 0) {
      return c.json({ error: 'No fields to update', code: 'VALIDATION_ERROR' }, 400);
    }

    const [updated] = await db.update(spaces)
      .set(updateData)
      .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, user.org_id), eq(spaces.is_archived, false)))
      .returning();

    if (!updated) {
      return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
    }

    // Whoever can open the room reads its new name; the event holds the id only.
    if (Object.entries(updateData).some(([field, value]) => existing[field as keyof typeof existing] !== value)) {
      emitToRoomReaders(user.org_id, spaceId, 'space:updated', { id: spaceId });
    }
    return c.json(updated);
  } catch (err) {
    console.error('Failed to update space:');
    return c.json({ error: 'Failed to update space', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/spaces/:id/members — list members of a space
spaceRoutes.get('/:id/members', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('id');

    // Reading: a member of the space, or a member of the workspace (never a
    // guest) reading a public space before joining it. The check binds the
    // space to the active org, so a missing space, a space in another org and
    // a same-org space the caller may not read all get one identical denial (W1-g).
    const canRead = await canReadSpace(spaceId, user.id, user.org_id);
    if (!canRead) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);

    const members = await db.select({
      id: users.id,
      name: users.name,
      email: users.email,
      avatar_url: avatarColumn(c),
      kind: users.kind,
      last_seen_at: users.last_seen_at,
      status_emoji: users.status_emoji,
      status_text: users.status_text,
      status_expires_at: users.status_expires_at,
      joined_at: spaceMembers.joined_at,
      is_muted: spaceMembers.is_muted,
    })
      .from(spaceMembers)
      .innerJoin(users, eq(spaceMembers.user_id, users.id))
      .where(and(
        eq(spaceMembers.space_id, spaceId),
        visibleLiveSpaceMemberForOrg(user.org_id),
      ));

    // Everyone listed shares this space with the caller; a guest still sees
    // no email address but their own (lib/people-visibility.ts).
    const viewer = await peopleViewer(user.org_id, user.id);
    return c.json(withoutHiddenEmails(viewer, members.map((member) => withoutEndedStatus(member)), (member) => member.id));
  } catch (err) {
    console.error('Failed to fetch space members:');
    return c.json({ error: 'Failed to fetch space members', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/spaces/:id/members — add member to space
spaceRoutes.post('/:id/members', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('id');
    const body = await c.req.json();
    const { user_id } = body;

    if (!user_id || typeof user_id !== 'string') {
      return c.json({ error: 'user_id required', code: 'VALIDATION_ERROR' }, 400);
    }

    // requireSpaceMembership binds the space to the active org, so a missing
    // space, a space in another org and a same-org space the caller is not in
    // all get one identical denial (W1-g).
    const isMember = await requireSpaceMembership(spaceId, user.id, user.org_id);
    if (!isMember) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);

    const [spaceMeta] = await db.select({ type: spaces.type, is_archived: spaces.is_archived })
      .from(spaces)
      .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, user.org_id)))
      .limit(1);
    if (!spaceMeta) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    if (spaceMeta.type === 'dm' || spaceMeta.type === 'agent_conversation') {
      return c.json({ error: 'Members cannot be added to this conversation', code: 'FORBIDDEN' }, 403);
    }
    if (spaceMeta.is_archived) {
      return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
    }

    // A guest may add only people they can already see; anyone else is
    // answered like an unknown id (lib/people-visibility.ts).
    const viewer = await peopleViewer(user.org_id, user.id);
    const [targetMember] = await db.select({ id: users.id, role: orgMembers.role,
        mayInvite: personalWorkAllowedSql({ kind: 'seat', orgId: user.org_id, actor: user.id, userId: users.id }),
      })
      .from(orgMembers)
      .innerJoin(users, eq(orgMembers.user_id, users.id))
      .where(and(
        eq(orgMembers.org_id, user.org_id),
        eq(orgMembers.is_active, true),
        eq(orgMembers.user_id, user_id),
        visibleLiveSpaceMemberForOrg(user.org_id),
        personVisibleSql(viewer, users.id),
      ))
      .limit(1);
    if (!targetMember) {
      return c.json({ error: 'Member not found or inactive', code: 'MEMBER_NOT_FOUND' }, 404);
    }

    if (!targetMember.mayInvite) return c.json({ error: 'Only the owner of this personal agent can send it work.', code: 'FORBIDDEN' }, 403);

    // Check if already a member
    const [existing] = await db.select()
      .from(spaceMembers)
      .where(
        and(
          eq(spaceMembers.space_id, spaceId),
          eq(spaceMembers.user_id, user_id),
        )
      )
      .limit(1);

    if (existing) {
      return c.json({ error: 'User is already a member', code: 'CONFLICT' }, 409);
    }

    const member = await db.transaction(async (tx) => {
      // The person who adds may leave at this moment, and the one they add may
      // become a guest or leave. All of it takes the same lock, so read the
      // adder's seat (their own Claude or Codex goes with it) and the other's
      // membership again under it.
      for (const id of [...new Set([user.id, targetMember.id])].sort()) await lockRoomAccessChange(tx, user.org_id, id);
      const [room] = await tx.select({ type: spaces.type, is_archived: spaces.is_archived })
        .from(spaces)
        .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, user.org_id)))
        .limit(1)
        .for('update');
      if (!room || !(await requireSpaceMembership(spaceId, user.id, user.org_id, tx))) return null;
      if (room.type === 'dm' || room.type === 'agent_conversation') return 'fixed_members' as const;
      if (room.is_archived) return 'archived' as const;
      const [target] = await tx.select({ role: orgMembers.role }).from(orgMembers)
        .where(and(eq(orgMembers.org_id, user.org_id), eq(orgMembers.user_id, user_id), eq(orgMembers.is_active, true),
          personVisibleSql(await peopleViewer(user.org_id, user.id, tx), orgMembers.user_id))).limit(1);
      if (!target) return undefined;
      const [added] = await tx.insert(spaceMembers).values({ space_id: spaceId, user_id }).onConflictDoNothing().returning();
      if (!added) return 'there' as const;
      if (target.role === 'guest') await keepAddedGuest(tx, { orgId: user.org_id, actorId: user.id, roomId: spaceId, userId: user_id });
      return added;
    });
    if (member === 'fixed_members') return c.json({ error: 'Members cannot be added to this conversation', code: 'FORBIDDEN' }, 403);
    if (member === 'archived') return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
    if (member === 'there') return c.json({ error: 'User is already a member', code: 'CONFLICT' }, 409);
    if (member === undefined) return c.json({ error: 'Member not found or inactive', code: 'MEMBER_NOT_FOUND' }, 404);
    if (!member) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);

    // W2-LIFE-003: the added person's open screens show the room at once.
    emitSpaceMemberAdded(user.org_id, user_id, spaceId);

    return c.json(member, 201);
  } catch (err) {
    console.error('Failed to add space member:');
    return c.json({ error: 'Failed to add member', code: 'INTERNAL_ERROR' }, 500);
  }
});

// PATCH /api/spaces/:id/mute — toggle mute for current user
const muteBody = z.object({ muted: z.boolean() });
spaceRoutes.patch('/:id/mute', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('id');
    // A body that is not JSON, or not { muted: true | false }, is the client's error (#769).
    const body = muteBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'muted must be true or false', code: 'VALIDATION_ERROR' }, 400);
    const { muted } = body.data;

    const isMember = await requireSpaceMembership(spaceId, user.id, user.org_id);
    if (!isMember) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);

    const updated = await db.update(spaceMembers)
      // Unmuting keeps "Mentions only"; only a muted level goes back to all.
      .set(muted ? { is_muted: true } : { is_muted: false, notification_level: sql`CASE WHEN ${spaceMembers.notification_level} = 'nothing' THEN 'all' ELSE ${spaceMembers.notification_level} END` })
      .where(and(eq(spaceMembers.space_id, spaceId), eq(spaceMembers.user_id, user.id)))
      .returning({ id: spaceMembers.id });

    if (updated.length === 0) {
      return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    }

    return c.json({ success: true, muted });
  } catch (err) {
    console.error('Failed to toggle mute:');
    return c.json({ error: 'Failed to toggle mute', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/spaces/:id/read — mark space as read
spaceRoutes.post('/:id/read', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('id');

    const body = await c.req.json().catch(() => ({})) as { through?: unknown } | null;
    const through = body ? body.through : undefined;
    // The person's row for this room, in the workspace they are in: the rule of
    // requireSpaceMembership, tested by the update itself.
    const ownRow = and(
      eq(spaceMembers.space_id, spaceId),
      eq(spaceMembers.user_id, user.id),
      eq(spaces.id, spaceMembers.space_id),
      eq(spaces.org_id, user.org_id),
    );
    // Where the marker was: a subquery of RETURNING still reads the row as it was before the update.
    const readBefore = sql`COALESCE((SELECT max(before.last_read_at) FROM ${spaceMembers} before
      WHERE before.space_id = ${spaceId} AND before.user_id = ${user.id}), 'epoch'::timestamp)`;
    // Their other windows and devices count again, when there was something new to read.
    const tellRead = (moved: Array<{ advanced: boolean }>) => {
      if (moved.some((row) => row.advanced)) emitToUser(user.org_id, user.id, 'space:read', { space_id: spaceId });
    };

    // A chat read as messages arrive says how far: the newest message its screen
    // showed. Read up to that message, never past it (one still on its way to the
    // screen stays unread, so its phone alert still goes) and never back.
    if (through !== undefined) {
      const moveTo = (messageId: string) => db.update(spaceMembers)
        // The message's exact time, in SQL (a JS Date would cut it to the millisecond).
        // Unread counts compare against the marker in SQL too (lib/room-read-marker.ts).
        .set({
          last_read_message_id: sql`CASE WHEN ${spaceMembers.last_read_at} IS NULL OR ${spaceMembers.last_read_at} <= ${messages.created_at} THEN ${messages.id} ELSE ${spaceMembers.last_read_message_id} END`,
          last_read_at: sql`GREATEST(${spaceMembers.last_read_at}, ${messages.created_at})`,
        })
        .from(spaces)
        .innerJoin(messages, and(
          eq(messages.id, messageId),
          eq(messages.space_id, spaces.id),
          eq(messages.org_id, spaces.org_id),
          isNull(messages.parent_id),
        ))
        .where(ownRow)
        .returning({ advanced: sql<boolean>`${messages.created_at} > ${readBefore}` });
      let moved = typeof through === 'string' ? await moveTo(through) : [];
      if (moved.length === 0) {
        // Nothing moved: say why, to a member only.
        if (!await requireSpaceMembership(spaceId, user.id, user.org_id)) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
        if (typeof through !== 'string') return c.json({ error: 'through must be a message id', code: 'VALIDATION_ERROR' }, 400);
        // Someone added to the room since the update is a member only now, so it is tried once more.
        moved = await moveTo(through);
        if (moved.length === 0) return c.json({ error: 'Message not found', code: 'NOT_FOUND' }, 404);
      }
      // A mention read here is seen in the Inbox too (168 M1), and the room's entry closes; never fails the read.
      await roomRead({ orgId: user.org_id, userId: user.id, spaceId });
      tellRead(moved);
      return c.json({ success: true });
    }

    // The whole room, and its latest top-level conversation message. A room with none keeps the id it had.
    const latestRoomMessageScope = and(
      eq(messages.space_id, spaceId),
      eq(messages.org_id, user.org_id),
      isNull(messages.parent_id),
      eq(messages.is_deleted, false),
      isConversationMessageSql(messages.metadata),
    );
    const latestId = db.select({ id: messages.id })
      .from(messages)
      .where(latestRoomMessageScope)
      .orderBy(desc(messages.created_at), desc(messages.id))
      .limit(1);
    const latestAt = db.select({ created_at: messages.created_at })
      .from(messages)
      .where(latestRoomMessageScope)
      .orderBy(desc(messages.created_at), desc(messages.id))
      .limit(1);
    const moved = await db.update(spaceMembers)
      .set({
        // Never before that message: a JS Date is cut to the millisecond, and the
        // message may have been written in this very one.
        last_read_at: sql`GREATEST(${sql.param(new Date(), spaceMembers.last_read_at)}::timestamp, (${latestAt}))`,
        last_read_message_id: sql`COALESCE((${latestId}), ${spaceMembers.last_read_message_id})`,
      })
      .from(spaces)
      .where(ownRow)
      .returning({
        advanced: sql<boolean>`COALESCE((${latestAt}) > ${readBefore}, false)`,
        // How far it was read until now, where the screen draws its "New messages" line: a query in RETURNING still sees the row as it was.
        read_before: sql<string | null>`(SELECT to_char(was.last_read_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM space_members AS was WHERE was.id = space_members.id)`,
      });
    if (moved.length === 0) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    await roomRead({ orgId: user.org_id, userId: user.id, spaceId });
    tellRead(moved);

    return c.json({ success: true, read_before: moved[0]!.read_before });
  } catch (err) {
    console.error('Failed to mark space as read:');
    return c.json({ error: 'Failed to mark space as read', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/spaces/:id/members/me — leave space (registered before
// /:id/members/:userId so the literal path wins)
spaceRoutes.delete('/:id/members/me', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('id');

    // A missing space, a space in another org and a space the caller is not in
    // all get the one W1-g denial (S4-d).
    const isMember = await requireSpaceMembership(spaceId, user.id, user.org_id);
    if (!isMember) return c.json(NOT_A_MEMBER, 403);

    const deleted = await removeSpaceMember(user.org_id, spaceId, user.id);

    if (deleted === 'fixed_members') {
      return c.json({ error: 'Cannot leave a direct message or agent conversation', code: 'FORBIDDEN' }, 403);
    }
    if (deleted === 'archived') {
      return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
    }
    if (!deleted?.length) return c.json(NOT_A_MEMBER, 403);

    await evictActiveHuddleParticipants({
      orgId: user.org_id,
      spaceId,
      userId: user.id,
      reason: 'space_membership_revoked',
    });

    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to leave space:');
    return c.json({ error: 'Failed to leave space', code: 'INTERNAL_ERROR' }, 500);
  }
});

/**
 * Who may take `userId` out of the space: whoever manages it as its creator; an
 * owner a guest from the general room when nobody does (lib/general-guests.ts).
 */
async function mayRemoveMember(space: typeof spaces.$inferSelect, user: { id: string; org_id: string }, userId: string): Promise<boolean> {
  return (await managesAsCreator(space, user)) || (space.is_default && !space.is_archived && space.type === 'public'
    && await ownerMayRemoveGuest(db, { orgId: user.org_id, actorId: user.id, roomId: space.id, userId }));
}

// GET /api/spaces/:id/members/:userId/still-named — for whoever may remove
// this member, before they do: the tasks a guest goes on seeing. Empty for
// anyone but a guest.
spaceRoutes.get('/:id/members/:userId/still-named', async (c) => {
  try {
    const user = c.get('user');
    const userId = c.req.param('userId');
    const [space] = await db.select().from(spaces)
      .where(and(eq(spaces.id, c.req.param('id')), eq(spaces.org_id, user.org_id))).limit(1);
    if (!space) return c.json(NOT_A_MEMBER, 403);
    if (!await mayRemoveMember(space, user, userId)) {
      return (await canSeeSpaceForCreatorRoute(space, user)) ? c.json({ error: 'Forbidden', code: 'FORBIDDEN' }, 403) : c.json(NOT_A_MEMBER, 403);
    }
    const [member] = await db.select({ id: spaceMembers.id }).from(spaceMembers)
      .where(and(eq(spaceMembers.space_id, space.id), eq(spaceMembers.user_id, userId))).limit(1);
    if (!member) return c.json({ error: 'User is not a member of this space', code: 'NOT_FOUND' }, 404);
    const guest = (await peopleViewer(user.org_id, userId)).guest;
    return c.json(guest ? await stillNamedFor({ orgId: user.org_id, askerId: user.id, guestId: userId }) : NOTHING_NAMED);
  } catch {
    console.error('Failed to read what still names a guest');
    return c.json({ error: 'Failed to check the tasks', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/spaces/:id/members/:userId — remove member from space
spaceRoutes.delete('/:id/members/:userId', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('id');
    const userId = c.req.param('userId');

    // Verify space belongs to user's org
    const [space] = await db.select()
      .from(spaces)
      .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, user.org_id)))
      .limit(1);

    if (!space) return c.json(NOT_A_MEMBER, 403);

    // Anyone who may not is answered without a lock; the owner is asked about
    // again under it.
    const isCreator = await managesAsCreator(space, user);
    const ownerMay = (reader: Pick<typeof db, 'select'>) =>
      ownerMayRemoveGuest(reader, { orgId: user.org_id, actorId: user.id, roomId: spaceId, userId });
    const allowed = isCreator || await mayRemoveMember(space, user, userId);
    if (!allowed) {
      return (await canSeeSpaceForCreatorRoute(space, user)) ? c.json({ error: 'Forbidden', code: 'FORBIDDEN' }, 403) : c.json(NOT_A_MEMBER, 403);
    }
    if (space.type === 'dm' || space.type === 'agent_conversation') {
      return c.json({ error: 'Members cannot be removed from this conversation', code: 'FORBIDDEN' }, 403);
    }
    if (space.is_archived) {
      return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
    }
    const deleted = await removeSpaceMember(user.org_id, spaceId, userId, isCreator ? undefined : ownerMay);
    if (deleted === 'fixed_members') {
      return c.json({ error: 'Members cannot be removed from this conversation', code: 'FORBIDDEN' }, 403);
    }
    if (deleted === 'archived') {
      return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
    }
    if (!deleted) {
      return (await canSeeSpaceForCreatorRoute(space, user)) ? c.json({ error: 'Forbidden', code: 'FORBIDDEN' }, 403) : c.json(NOT_A_MEMBER, 403);
    }

    if (deleted.length === 0) {
      return c.json({ error: 'User is not a member of this space', code: 'NOT_FOUND' }, 404);
    }

    await evictActiveHuddleParticipants({
      orgId: user.org_id,
      spaceId,
      userId,
      reason: 'space_membership_revoked',
    });

    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to remove space member:');
    return c.json({ error: 'Failed to remove member', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/spaces/:id — archive (soft delete) a space
spaceRoutes.delete('/:id', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('id');

    const [space] = await db.select()
      .from(spaces)
      .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, user.org_id)))
      .limit(1);

    if (!space || !(await canSeeSpaceForCreatorRoute(space, user))) return c.json(NOT_A_MEMBER, 403);

    if (space.is_default) {
      return c.json({ error: 'Cannot delete the default space', code: 'FORBIDDEN' }, 403);
    }

    // Only creator or admin can delete
    if (!(await managesAsCreator(space, user))) {
      return c.json({ error: 'Only the space creator can delete it', code: 'FORBIDDEN' }, 403);
    }

    // DFX2: archiving ends unjoined reading of a public room. The update holds
    // the room's row lock, which every approval claim takes (shared) before
    // its claiming statement, so no claim commits on a pre-archive snapshot;
    // the pending actions that lose their room close in the same transaction.
    const { closedActions, documentLoss, open } = await db.transaction(async (tx) => {
      const [before] = await tx.select({ is_archived: spaces.is_archived }).from(spaces).where(eq(spaces.id, spaceId)).for('no key update');
      await tx.update(spaces)
        .set({ is_archived: true })
        .where(eq(spaces.id, spaceId));
      const closedActions = await closeLostRoomActionsInTx(tx, { orgId: user.org_id });
      // Drives and documents (rule C3). An archived chat keeps granting its
      // members (rule C7), so this re-checks rather than takes anything away.
      const change = { orgId: user.org_id, spaceId };
      return { closedActions, documentLoss: { change, result: await applyAccessLossInTx(tx, change) }, open: before?.is_archived === false };
    });
    await finishLostRoomCancellations(user.org_id, closedActions);
    await finishAccessLoss(documentLoss.change, documentLoss.result);

    await evictActiveHuddleParticipants({
      orgId: user.org_id,
      spaceId,
      reason: 'space_archived',
    });

    // Who could open it until now. Archived once more, there is nobody to tell.
    if (open) emitToRoomReaders(user.org_id, spaceId, 'space:deleted', { id: spaceId });

    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to delete space:');
    return c.json({ error: 'Failed to delete space', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /:id/mark-unread — mark a message as unread (resets read position)
spaceRoutes.post('/:id/mark-unread', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('id');
    const { message_id } = await c.req.json();

    if (!message_id) {
      return c.json({ error: 'message_id required', code: 'VALIDATION_ERROR' }, 400);
    }

    // Membership first, so a non-member cannot tell an existing message/space
    // pair from a missing one (S4-d).
    const isMember = await requireSpaceMembership(spaceId, user.id, user.org_id);
    if (!isMember) return c.json(NOT_A_MEMBER, 403);

    // Get the message's created_at, then set read position to 1ms before it
    const [msg] = await db.select({ created_at: messages.created_at })
      .from(messages)
      .where(and(eq(messages.id, message_id), eq(messages.space_id, spaceId), eq(messages.org_id, user.org_id)))
      .limit(1);

    if (!msg) {
      return c.json({ error: 'Message not found', code: 'NOT_FOUND' }, 404);
    }

    const unreadAt = new Date(msg.created_at!.getTime() - 1);
    const updated = await db.update(spaceMembers)
      .set({ last_read_at: unreadAt, last_read_message_id: null })
      .where(and(eq(spaceMembers.space_id, spaceId), eq(spaceMembers.user_id, user.id)))
      .returning({ id: spaceMembers.id });

    if (updated.length === 0) {
      return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    }

    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to mark unread:');
    return c.json({ error: 'Failed to mark unread', code: 'INTERNAL_ERROR' }, 500);
  }
});

// PATCH /:id/notification-level — set per-channel notification level
const notificationLevelBody = z.object({ level: z.enum(['all', 'mentions', 'nothing']) });
spaceRoutes.patch('/:id/notification-level', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('id');
    // A body that is not JSON, or not { level }, is the client's error (#769).
    const body = notificationLevelBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      return c.json({ error: 'level must be all, mentions, or nothing', code: 'VALIDATION_ERROR' }, 400);
    }
    const { level } = body.data;

    const isMember = await requireSpaceMembership(spaceId, user.id, user.org_id);
    if (!isMember) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);

    await db.update(spaceMembers)
      .set({
        notification_level: level,
        is_muted: level === 'nothing',
      })
      .where(and(eq(spaceMembers.space_id, spaceId), eq(spaceMembers.user_id, user.id)));

    return c.json({ success: true, level });
  } catch (err) {
    console.error('Failed to set notification level:');
    return c.json({ error: 'Failed to set notification level', code: 'INTERNAL_ERROR' }, 500);
  }
});
