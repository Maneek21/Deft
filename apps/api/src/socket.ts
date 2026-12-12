import { Server as SocketIOServer, type Socket } from 'socket.io';
import type { Server as HTTPServer } from 'node:http';
import { verifyWebAccess, webSessionEvents } from './lib/web-sessions.js';
import { db } from './lib/db.js';
import { agentEmployees, users, orgMembers, spaceMembers, spaces } from '@deft/db/schema';
import { eq, and, ne, sql } from 'drizzle-orm';
import { canSeePerson, visiblePersonIds } from './lib/people-visibility.js';
import * as huddle from './huddle-rooms.js';
import { requireActiveOrgMembership } from './lib/org-membership.js';
import { createNotificationIfAllowed } from './lib/notification-policy.js';
import { PAUSED_ERROR, isPausedStart } from './lib/paused-start.js';
import {
  isOrgTaskEvent,
  neutralTaskAgentProgressPayload,
  orgTaskEventPayload,
  type OrgTaskEvent,
  type OrgTaskEventPayload,
  type TaskAgentProgressPayload,
} from './lib/task-realtime.js';
import { taskAliasColumns, visibleTaskSql } from './lib/task-visibility.js';
import { socketAllowedWebOrigins, socketOriginAllowed } from './lib/web-origins.js';

export type SocketUser = {
  id: string;
  email: string;
  org_id: string;
  sid?: string;
  exp?: number;
  role?: 'owner' | 'admin' | 'member' | 'guest';
};
type HuddleEventName = 'huddle:create' | 'huddle:list' | 'huddle:join' | 'huddle:leave' | 'huddle:signal' | 'huddle:mute';
type HuddleErrorCode = 'INVALID_PAYLOAD' | 'FORBIDDEN' | 'ROOM_NOT_FOUND' | 'NOT_PARTICIPANT' | 'TARGET_NOT_FOUND' | 'ALREADY_IN_HUDDLE' | 'INTERNAL_ERROR';

export async function getHuddleSpaceAccess(spaceId: string, user: SocketUser) {
  const [access] = await db.select({
    membership_id: spaceMembers.id,
    space_id: spaces.id,
    space_name: spaces.name,
    user_name: users.name,
  })
    .from(spaceMembers)
    .innerJoin(spaces, eq(spaceMembers.space_id, spaces.id))
    .innerJoin(users, eq(spaceMembers.user_id, users.id))
    .innerJoin(orgMembers, and(
      eq(orgMembers.user_id, spaceMembers.user_id),
      eq(orgMembers.org_id, spaces.org_id),
    ))
    .where(and(
      eq(spaceMembers.space_id, spaceId),
      eq(spaceMembers.user_id, user.id),
      eq(spaces.org_id, user.org_id),
      eq(spaces.is_archived, false),
      eq(orgMembers.is_active, true),
    ))
    .limit(1);
  return access;
}

export async function getAccessibleHuddleSpaceIds(user: SocketUser): Promise<Set<string>> {
  const memberships = await db.select({ space_id: spaceMembers.space_id })
    .from(spaceMembers)
    .innerJoin(spaces, eq(spaceMembers.space_id, spaces.id))
    .innerJoin(orgMembers, and(
      eq(orgMembers.user_id, spaceMembers.user_id),
      eq(orgMembers.org_id, spaces.org_id),
    ))
    .where(and(
      eq(spaceMembers.user_id, user.id),
      eq(spaces.org_id, user.org_id),
      eq(spaces.is_archived, false),
      eq(orgMembers.is_active, true),
    ));
  return new Set(memberships.map((membership) => membership.space_id));
}

export async function getAuthorizedHuddleRecipientIds(
  spaceId: string,
  orgId: string,
  excludedUserId: string,
): Promise<string[]> {
  const recipients = await db.select({ user_id: spaceMembers.user_id })
    .from(spaceMembers)
    .innerJoin(spaces, eq(spaceMembers.space_id, spaces.id))
    .innerJoin(orgMembers, and(
      eq(orgMembers.user_id, spaceMembers.user_id),
      eq(orgMembers.org_id, orgId),
      eq(orgMembers.is_active, true),
    ))
    .where(and(
      eq(spaceMembers.space_id, spaceId),
      eq(spaces.org_id, orgId),
      eq(spaces.is_archived, false),
      ne(spaceMembers.user_id, excludedUserId),
    ));
  return recipients.map((recipient) => recipient.user_id);
}

function updateLastSeen(userId: string) {
  db.update(users).set({ last_seen_at: new Date() }).where(eq(users.id, userId)).catch(() => {});
}

let io: SocketIOServer | null = null;
let realtimeAccessGeneration = 0;

// Compare lookup starts, not completions. A different row alone could be an
// even older membership whose removal is also still returning from commit.
let spaceLookup = 0;
type SpaceGrant = { membershipId: string; lookup: number };
const grants = new WeakMap<Socket, Map<string, SpaceGrant>>();
const lastPacketInvalidation = new WeakMap<Socket, number>();

/** Snapshot under the deletion lock. Rollback must have no live effects. */
export function removedSpaceGrant(membershipId: string): SpaceGrant {
  return { membershipId, lookup: spaceLookup };
}

function renewed(socket: Socket | undefined, room: string, removed?: SpaceGrant): boolean {
  const grant = socket && grants.get(socket)?.get(room);
  return !!(removed?.membershipId && grant && grant.lookup > removed.lookup && grant.membershipId !== removed.membershipId);
}

// A successful insert started after the removal snapshot proves membership
// even before the tab rejoins. A delayed older insert must not hide a loss.
// Record it only on commit, separately from chat and call subscriptions.
export function beginSpaceMemberAddition(orgId: string, userId: string, spaceId: string) {
  const lookup = ++spaceLookup;
  return (membershipId: string) => {
    const key = `membership:${spaceId}`;
    for (const id of io?.sockets.adapter.rooms.get(`org-user:${orgId}:${userId}`) ?? []) {
      const socket = io?.sockets.sockets.get(id);
      const entries = socket && grants.get(socket);
      if (entries && (entries.get(key)?.lookup ?? 0) < lookup) entries.set(key, { membershipId, lookup });
    }
  };
}

// A new membership protects pending verification and suppresses the obsolete
// loss notice. Only a verified join can keep the corresponding room.
function renewedMembership(socket: Socket, orgId: string, spaceId: string, removed?: SpaceGrant): boolean {
  if (!removed) return false;
  if (renewed(socket, `membership:${spaceId}`, removed)) return true;
  if (renewed(socket, `space:${spaceId}`, removed)) return true;
  const call = huddle.getRoomBySpace(spaceId, orgId);
  return !!call && renewed(socket, `huddle:${call.id}`, removed);
}

export function captureRealtimeAccessGeneration(): number {
  return realtimeAccessGeneration;
}

export function isRealtimeAccessGenerationCurrent(generation: number): boolean {
  return generation === realtimeAccessGeneration;
}

export function bumpRealtimeAccessGeneration(scope: HuddleEvictionScope): number {
  realtimeAccessGeneration += 1;
  // Initialization and in-flight room reads still check the global generation.
  // Invalidate packets only on affected connections. A restored session may
  // already be processing packets when the old removal returns.
  const users = onlineUsers.get(scope.orgId);
  const targets = 'userId' in scope ? [users?.get(scope.userId)] : users?.values() ?? [];
  for (const ids of targets) {
    for (const id of ids ?? []) {
      const socket = io?.sockets.sockets.get(id);
      if (!socket) continue;
      if (scope.reason === 'org_membership_revoked' && scope.sessionIds) {
        const sid = socketSessionId(id);
        if (sid && !scope.sessionIds.has(sid)) continue;
      }
      if (scope.reason === 'space_membership_revoked' && renewedMembership(socket, scope.orgId, scope.spaceId, scope.removed)) continue;
      lastPacketInvalidation.set(socket, realtimeAccessGeneration);
    }
  }
  return realtimeAccessGeneration;
}

export type HuddleEvictionReason = 'space_membership_revoked' | 'org_membership_revoked' | 'space_archived';

export type HuddleEvictionScope =
  | {
      orgId: string;
      spaceId: string;
      userId: string;
      reason: 'space_membership_revoked';
      removed?: SpaceGrant;
    }
  | {
      orgId: string;
      spaceId: string;
      reason: 'space_archived';
    }
  | {
      orgId: string;
      userId: string;
      reason: 'org_membership_revoked';
      sessionIds?: ReadonlySet<string>;
    }
  | {
      orgId: string;
      userId: string;
      reason: 'org_role_changed';
    };

export type RealtimeRevocationServer = {
  in(room: string): {
    socketsLeave(room: string): void;
    disconnectSockets(close?: boolean): void;
  };
};

function socketSessionId(socketId: string): string | undefined {
  const socket = io?.sockets.sockets.get(socketId) as { user?: SocketUser } | undefined;
  return socket?.user?.sid;
}

/** Snapshot only. The caller still holds the membership lock and may roll back. */
export function connectedSessionIds(orgId: string, userId: string): Set<string> {
  const ids = new Set<string>();
  // Authenticated sockets still awaiting their second check have no data
  // rooms yet. That check may already have read a now-revoked session.
  for (const socket of io?.sockets.sockets.values() ?? []) {
    const user = (socket as Socket & { user?: SocketUser }).user;
    if (user?.org_id === orgId && user.id === userId && user.sid) ids.add(user.sid);
  }
  return ids;
}

// The local adapter leaves synchronously. On failure, disconnect just this
// tab and continue with the rest of the audience.
function leaveRevokedRoom(socket: Socket, room: string): void {
  try {
    const leaving = socket.leave(room);
    if (leaving) void leaving.catch(() => console.warn('Failed to leave a revoked room'));
    if (!socket.rooms.has(room)) return;
  } catch {
    console.warn('Failed to leave a revoked room');
  }
  disconnectRevokedSocket(socket);
}

function disconnectRevokedSocket(socket: Socket): void {
  try {
    socket.disconnect(true);
    if (!socket.connected) return;
  } catch {
    console.warn('Failed to disconnect a revoked socket');
  }
  // Close the underlying transport if namespace teardown failed.
  try {
    socket.conn.close(true);
  } catch {
    console.error('Failed to close a revoked connection');
  }
}

function disconnectSession(sid: string): void {
  for (const id of io?.sockets.adapter.rooms.get(`web-session:${sid}`) ?? []) {
    const socket = io?.sockets.sockets.get(id);
    if (socket) disconnectRevokedSocket(socket);
  }
}

/**
 * Remove realtime access after the durable membership/archive mutation has
 * succeeded. This is deliberately independent of active huddle state: a user
 * who is not currently in a huddle must still stop receiving space/org events.
 */
export function revokeRealtimeAccess(
  scope: HuddleEvictionScope,
  server: RealtimeRevocationServer | null = io,
): void {
  if (!server) return;

  if (io && server === io && 'spaceId' in scope) {
    const room = `space:${scope.spaceId}`;
    const selector = scope.reason === 'space_archived' ? room : `org-user:${scope.orgId}:${scope.userId}`;
    for (const id of io.sockets.adapter.rooms.get(selector) ?? []) {
      const socket = io.sockets.sockets.get(id);
      if (!socket?.rooms.has(room)) continue;
      if (scope.reason === 'space_membership_revoked' && renewed(socket, room, scope.removed)) continue;
      leaveRevokedRoom(socket, room);
    }
    return;
  }

  try {
    if (scope.reason === 'space_membership_revoked') {
      server
        .in(`org-user:${scope.orgId}:${scope.userId}`)
        .socketsLeave(`space:${scope.spaceId}`);
      return;
    }

    if (scope.reason === 'space_archived') {
      server.in(`space:${scope.spaceId}`).socketsLeave(`space:${scope.spaceId}`);
      return;
    }

    if (scope.reason === 'org_membership_revoked' && scope.sessionIds) {
      // A restored member can already have a new session. Only end the
      // sessions captured under the membership lock.
      for (const id of scope.sessionIds) {
        try {
          if (server === io) disconnectSession(id);
          else server.in(`web-session:${id}`).disconnectSockets(true);
        } catch {
          console.error('Failed to disconnect a revoked session');
        }
      }
      return;
    }

    // A revoked org member or a member whose role changed must not retain rooms
    // granted under the old authorization. Reconnect re-resolves current role.
    server.in(`org-user:${scope.orgId}:${scope.userId}`).disconnectSockets(true);
  } catch (error) {
    // The access mutation has already committed. Realtime cleanup is best
    // effort and must not change the route's persistence/error semantics.
    console.error('Failed to revoke realtime socket access:');
  }
}

export async function evictActiveHuddleParticipants(scope: HuddleEvictionScope): Promise<number> {
  // Removal routes call this synchronously when the transaction returns,
  // before cleanup, loss notices or success responses. SQL can commit before
  // that continuation runs. Local broadcasts can still be dispatched in that
  // interval, and frames already queued on the transport cannot be recalled.
  // This must happen before the first await and before the room scan. A stale
  // async authorization either mutates before this scan (and is evicted) or
  // observes the new generation and rolls itself back.
  bumpRealtimeAccessGeneration(scope);
  let evicted = 0;
  const changedCalls: { roomId: string; spaceId: string; departed: string }[] = [];
  const spaceId = 'spaceId' in scope ? scope.spaceId : undefined;
  const userId = 'userId' in scope ? scope.userId : undefined;
  const roomIds = huddle.getRoomIdsForScope(scope.orgId, spaceId, userId);
  for (const roomId of roomIds) {
    try {
      const room = huddle.getRoom(roomId);
      if (!room) continue;
      const targetUserIds = userId
        ? [userId]
        : huddle.getParticipantList(roomId).map((participant) => participant.user_id);

      for (const targetUserId of targetUserIds) {
        const participantSocketId = huddle.getParticipantSocketId(roomId, targetUserId);
        if (!participantSocketId) continue;
        const socket = io?.sockets.sockets.get(participantSocketId);
        if (scope.reason === 'space_membership_revoked' && renewed(socket, `huddle:${roomId}`, scope.removed)) continue;
        if (scope.reason === 'org_membership_revoked' && scope.sessionIds) {
          const sid = socketSessionId(participantSocketId);
          if (sid && !scope.sessionIds.has(sid)) continue;
        }
        const removed = huddle.removeParticipant(roomId, targetUserId, participantSocketId);
        if (!removed.removed) continue;
        evicted += 1;

        // The in-process adapter leaves synchronously. Never yield between
        // invalidating pending checks and removing the chat subscriptions.
        if (socket) leaveRevokedRoom(socket, `huddle:${roomId}`);

        io?.to(participantSocketId).emit('huddle:ended', {
          huddle_id: roomId,
          space_id: room.space_id,
          reason: scope.reason,
        });
        // An archive removes everyone. Never send an intermediate roster
        // to the participants still waiting for their termination notice.
        if (scope.reason !== 'space_archived') {
          changedCalls.push({ roomId, spaceId: room.space_id, departed: targetUserId });
        }
      }

      if (room.participants.size === 0) {
        huddle.destroyRoom(roomId);
        const ended = { huddle_id: roomId, space_id: room.space_id, reason: scope.reason };
        io?.to(`space:${room.space_id}`).emit('huddle:ended', ended);
        io?.to(`org:${room.org_id}`).emit('huddle:ended', ended);
      }
    } catch (error) {
      // Revocation already succeeded in the database. Realtime cleanup must not
      // change the route's persistence/error semantics or abort other rooms.
      console.error('Failed to evict revoked huddle participant:');
    }
  }

  // Send direct termination first, then remove every revoked tab before
  // broadcasting any roster. A renewed call with no departure needs no update.
  revokeRealtimeAccess(scope);
  for (const { roomId, spaceId, departed } of changedCalls) {
    const participants = huddle.getParticipantList(roomId);
    if (!participants.length) continue;
    try {
      io?.to(`huddle:${roomId}`).emit('huddle:user_left', {
        huddle_id: roomId, user_id: departed, participants,
      });
      io?.to(`space:${spaceId}`).emit('huddle:updated', {
        huddle_id: roomId, space_id: spaceId, participants,
      });
    } catch {
      console.error('Failed to send updated huddle participants');
    }
  }
  // W2-LIFE-003: every tab of the person who lost the space drops it now.
  if (scope.reason === 'space_membership_revoked') emitSpaceAccessLost(scope.orgId, scope.userId, scope.spaceId, scope.removed);
  return evicted;
}

/**
 * Tell one person's clients in `orgId` that they no longer have `spaceId`, so
 * an open screen drops the room, its messages and its composer at once. The
 * event carries the space id only, never content, and reaches nobody else.
 * Sent after the person's sockets left the space room, so no later message of
 * the space follows it.
 */
export function emitSpaceAccessLost(orgId: string, userId: string, spaceId: string, removed?: SpaceGrant): void {
  try {
    const audience = `org-user:${orgId}:${userId}`;
    for (const id of io?.sockets.adapter.rooms.get(audience) ?? []) {
      const socket = io?.sockets.sockets.get(id);
      if (!socket || renewedMembership(socket, orgId, spaceId, removed)) continue;
      grants.get(socket)?.delete(`membership:${spaceId}`);
      socket.emit('space:access_lost', { space_id: spaceId });
    }
  } catch {
    // Membership already ended in the database; this notice is best effort.
    console.error('Failed to send space access-lost notice:');
  }
}

/**
 * Tell one person's clients in `orgId` that they were added to `spaceId`, so
 * the room appears without a reload. Same event and shape as a self-join
 * (`space:member_joined`); only the added person receives it.
 */
export function emitSpaceMemberAdded(orgId: string, userId: string, spaceId: string): void {
  try {
    emitToUser(orgId, userId, 'space:member_joined', { space_id: spaceId, user_id: userId });
  } catch {
    console.error('Failed to send space member-added notice:');
  }
}

// Presence is tracked per (org, user) from the sockets actually authenticated
// for that org: orgId → userId → socket IDs (a user can have several tabs).
// A person who belongs to orgs A and B but is only connected to B is offline
// for A, so presence never reveals activity in another org.
const onlineUsers = new Map<string, Map<string, Set<string>>>();
// orgId → idle user IDs
const idleUsers = new Map<string, Set<string>>();

function idleSet(orgId: string): Set<string> {
  let set = idleUsers.get(orgId);
  if (!set) {
    set = new Set();
    idleUsers.set(orgId, set);
  }
  return set;
}

function clearIdle(orgId: string, userId: string): void {
  const set = idleUsers.get(orgId);
  if (!set) return;
  set.delete(userId);
  if (set.size === 0) idleUsers.delete(orgId);
}

type PresenceStatus = 'online' | 'idle' | 'offline';
type PresenceSender = { id: string; to: (room: string) => { emit: (event: string, payload: unknown) => unknown } };

/**
 * A presence change of `userId` reaches the workspace's owners, admins and
 * members (the org-members room), and only those connected guests who share a
 * space with that person: a guest sees only those people
 * (lib/people-visibility.ts). The socket the change came from never receives
 * it. A guest's socket is one in the org room but not in org-members.
 */
function broadcastPresence(from: PresenceSender, orgId: string, userId: string, status: PresenceStatus): void {
  const payload = { user_id: userId, status };
  from.to(`org-members:${orgId}`).emit('presence:update', payload);
  void notifyGuestsOfPresence(orgId, userId, payload, from.id).catch(() => {
    // Presence is best effort; a guest who misses one update sees the next.
  });
}

function collectConnectedOrgSockets(
  orgId: string,
  except?: Set<string>,
): { memberSockets: Map<string, string[]>; guestSockets: Map<string, string[]> } {
  const memberSockets = new Map<string, string[]>();
  const guestSockets = new Map<string, string[]>();
  const server = io;
  const orgSockets = onlineUsers.get(orgId);
  if (!server || !orgSockets) return { memberSockets, guestSockets };

  for (const [userId, socketIds] of orgSockets) {
    for (const socketId of socketIds) {
      if (except?.has(socketId)) continue;
      const rooms = server.sockets.sockets.get(socketId)?.rooms;
      if (!rooms?.has(`org:${orgId}`)) continue;
      if (except && [...rooms].some((room) => except.has(room))) continue;
      const target = rooms.has(`org-members:${orgId}`) ? memberSockets : guestSockets;
      target.set(userId, [...(target.get(userId) ?? []), socketId]);
    }
  }
  return { memberSockets, guestSockets };
}

/**
 * Emit a person-scoped event to every connected socket in `orgId` whose user
 * may see `subjectUserId` under `people-visibility`, plus `subjectUserId`'s
 * own active sockets (e.g. a second tab). Uses a single batched SQL query per
 * event across all connected users in `orgId` (never per-socket queries).
 */
export function emitToVisiblePeople(
  orgId: string,
  subjectUserId: string,
  event: string,
  payload: unknown,
  options?: { except?: Set<string> },
): void {
  if (!io || !orgId || !subjectUserId) return;
  void deliverToVisiblePeople(orgId, subjectUserId, event, payload, options?.except).catch(() => {
    // Realtime delivery is best-effort; clients refresh on navigation.
  });
}

async function deliverToVisiblePeople(
  orgId: string,
  subjectUserId: string,
  event: string,
  payload: unknown,
  except?: Set<string>,
): Promise<void> {
  const server = io;
  if (!server) return;
  const { memberSockets, guestSockets } = collectConnectedOrgSockets(orgId, except);
  const allSockets = new Map<string, string[]>();
  for (const map of [memberSockets, guestSockets]) {
    for (const [userId, socketIds] of map) {
      allSockets.set(userId, [...(allSockets.get(userId) ?? []), ...socketIds]);
    }
  }
  const allUserIds = [...allSockets.keys()];
  if (allUserIds.length === 0) return;

  const userArraySql = sql`ARRAY[${sql.join(allUserIds.map((id) => sql`${id}`), sql`, `)}]::text[]`;
  const result = await db.execute(sql`
    SELECT viewer.user_id
    FROM unnest(${userArraySql}) AS viewer(user_id)
    JOIN ${orgMembers} active_om
      ON active_om.org_id = ${orgId}
     AND active_om.user_id = viewer.user_id
     AND active_om.is_active = true
    WHERE (
        EXISTS (
          SELECT 1
          FROM ${orgMembers} subject_om
          WHERE subject_om.org_id = ${orgId}
            AND subject_om.user_id = ${subjectUserId}
            AND subject_om.is_active = true
        )
        OR (
          EXISTS (
            SELECT 1
            FROM ${agentEmployees} subject_ae
            WHERE subject_ae.org_id = ${orgId}
              AND subject_ae.user_id = ${subjectUserId}
              AND subject_ae.is_deleted = false
              AND subject_ae.is_active = true
          )
          AND NOT EXISTS (
            SELECT 1
            FROM ${orgMembers} inactive_subject_om
            WHERE inactive_subject_om.org_id = ${orgId}
              AND inactive_subject_om.user_id = ${subjectUserId}
              AND inactive_subject_om.is_active = false
          )
        )
      )
      AND (
        viewer.user_id = ${subjectUserId}
        OR active_om.role IN ('owner', 'admin', 'member')
        OR EXISTS (
          SELECT 1
          FROM ${spaceMembers} viewer_membership
          JOIN ${spaces} shared_space ON shared_space.id = viewer_membership.space_id
          JOIN ${spaceMembers} person_membership ON person_membership.space_id = viewer_membership.space_id
          WHERE shared_space.org_id = ${orgId}
            AND person_membership.user_id = ${subjectUserId}
            AND viewer_membership.user_id = viewer.user_id
        )
      )`);
  const allowed = new Set(
    ((result as unknown as { rows?: Array<{ user_id: string }> }).rows ?? []).map((row) => row.user_id),
  );
  for (const [userId, socketIds] of allSockets) {
    if (!allowed.has(userId)) continue;
    for (const socketId of socketIds) {
      server.to(socketId).emit(event, payload);
    }
  }
}

/**
 * Emit `task:agent_progress` with audience-gated detail:
 * - Every connected user in `orgId` whose user passes `visibleTaskSql` (every
 *   role, including named guests and named members/owners/admins on restricted
 *   tasks) receives the full payload (`step_description`, `error`, etc.).
 * - Active non-guest workspace members who do NOT pass `visibleTaskSql` get
 *   only the ids-and-status-only payload (no `step_description`, no `error`).
 * - Guests (and deactivated users) who do NOT pass `visibleTaskSql` get nothing.
 * Uses a single batched SQL query per event across all connected users in `orgId`.
 */
export function emitTaskAgentProgress(
  orgId: string,
  payload: TaskAgentProgressPayload,
  options?: { except?: Set<string> },
): void {
  if (!io || !orgId) return;
  void deliverTaskAgentProgress(orgId, payload, options?.except).catch(() => {
    // Realtime delivery is best-effort; clients refetch task detail on navigation.
  });
}

async function deliverTaskAgentProgress(
  orgId: string,
  payload: unknown,
  except?: Set<string>,
): Promise<void> {
  const server = io;
  if (!server) return;
  const neutral = neutralTaskAgentProgressPayload(payload);
  if (!neutral) return;
  const taskId = neutral.task_id;

  const { memberSockets, guestSockets } = collectConnectedOrgSockets(orgId, except);
  const allSockets = new Map<string, string[]>();
  for (const map of [memberSockets, guestSockets]) {
    for (const [userId, socketIds] of map) {
      allSockets.set(userId, [...(allSockets.get(userId) ?? []), ...socketIds]);
    }
  }
  const allUserIds = [...allSockets.keys()];
  if (allUserIds.length === 0) return;

  const userArraySql = sql`ARRAY[${sql.join(allUserIds.map((id) => sql`${id}`), sql`, `)}]::text[]`;
  const result = await db.execute(sql`
    SELECT
      viewer.user_id,
      (active_om.role IN ('owner', 'admin', 'member')) AS is_full_member,
      EXISTS (
        SELECT 1
        FROM tasks t
        JOIN projects p
          ON p.id = t.project_id
         AND p.org_id = t.org_id
         AND p.is_deleted = false
        WHERE t.id = ${taskId}
          AND t.org_id = ${orgId}
          AND t.is_deleted = false
          AND ${visibleTaskSql(sql`viewer.user_id`, taskAliasColumns('t'))}
      ) AS can_see_task
    FROM unnest(${userArraySql}) AS viewer(user_id)
    JOIN ${orgMembers} active_om
      ON active_om.org_id = ${orgId}
     AND active_om.user_id = viewer.user_id
     AND active_om.is_active = true`);

  type AccessRow = {
    user_id: string;
    is_full_member: boolean;
    can_see_task: boolean;
  };
  const rows = (result as unknown as { rows?: AccessRow[] }).rows ?? [];
  const accessByUser = new Map(rows.map((row) => [row.user_id, row]));

  for (const [userId, socketIds] of allSockets) {
    const access = accessByUser.get(userId);
    if (!access) continue;
    if (access.can_see_task) {
      for (const socketId of socketIds) {
        server.to(socketId).emit('task:agent_progress', payload);
      }
    } else if (access.is_full_member && memberSockets.has(userId)) {
      const memberOnlySockets = memberSockets.get(userId) ?? [];
      for (const socketId of memberOnlySockets) {
        server.to(socketId).emit('task:agent_progress', neutral);
      }
    }
  }
}

async function notifyGuestsOfPresence(
  orgId: string,
  userId: string,
  payload: { user_id: string; status: PresenceStatus },
  exceptSocketId: string,
): Promise<void> {
  const server = io;
  if (!server) return;
  const { guestSockets } = collectConnectedOrgSockets(orgId, new Set([exceptSocketId]));
  if (guestSockets.size === 0) return;
  const guests = [...guestSockets.keys()];
  const guestArraySql = sql`ARRAY[${sql.join(guests.map((id) => sql`${id}`), sql`, `)}]::text[]`;
  const result = await db.execute(sql`
    SELECT DISTINCT viewer_membership.user_id
    FROM ${spaceMembers} viewer_membership
    JOIN ${spaces} shared_space ON shared_space.id = viewer_membership.space_id
    JOIN ${spaceMembers} person_membership ON person_membership.space_id = viewer_membership.space_id
    WHERE shared_space.org_id = ${orgId}
      AND person_membership.user_id = ${userId}
      AND viewer_membership.user_id = ANY(${guestArraySql})`);
  const seeing = new Set(((result as unknown as { rows?: Array<{ user_id: string }> }).rows ?? []).map((row) => row.user_id));
  seeing.add(userId);
  for (const [guestId, socketIds] of guestSockets) {
    if (!seeing.has(guestId)) continue;
    for (const socketId of socketIds) server.to(socketId).emit('presence:update', payload);
  }
}

export function getIO(): SocketIOServer | null {
  return io;
}

/**
 * Emit an identifier-only task event to the workspace `orgId`: its owners,
 * admins and members get it at once, and a guest only for the tasks they may
 * see (see `routeOrgAudiencePacket`).
 */
export function emitOrgTaskEvent(orgId: string, event: OrgTaskEvent, payload: OrgTaskEventPayload): void {
  try {
    io?.to(`org:${orgId}`).emit(event, orgTaskEventPayload(event, payload));
  } catch {
    // Realtime delivery is best-effort; clients also reload on navigation.
  }
}

type BroadcastPacket = { data?: unknown[] };
type BroadcastOptions = { rooms?: Set<string>; except?: Set<string> };
type BroadcastingAdapter = {
  broadcast(packet: BroadcastPacket, opts: BroadcastOptions): void;
  broadcastWithAck(packet: BroadcastPacket, opts: BroadcastOptions, ...rest: unknown[]): void;
};

type GuestRoutedPayload = { id?: unknown; task_id?: unknown; task_ids?: unknown };

const AUDIENCE_ROUTED_SINK_ROOM = 'audience-routed:handled';
const UNADDRESSED_SINK_ROOM = 'org-task-event:unaddressed';

async function deliverEmployeeEventToVisiblePeople(
  orgId: string,
  employeeId: string,
  event: string,
  payload: unknown,
  except?: Set<string>,
): Promise<void> {
  const server = io;
  if (!server) return;
  const { memberSockets, guestSockets } = collectConnectedOrgSockets(orgId, except);
  const allSockets = new Map<string, string[]>();
  for (const map of [memberSockets, guestSockets]) {
    for (const [userId, socketIds] of map) {
      allSockets.set(userId, [...(allSockets.get(userId) ?? []), ...socketIds]);
    }
  }
  const allUserIds = [...allSockets.keys()];
  if (allUserIds.length === 0) return;

  // Single batched SQL query: resolve the employee's subject user_id in orgId
  // and compute every active viewer permitted by people-visibility (SPEED1).
  const userArraySql = sql`ARRAY[${sql.join(allUserIds.map((id) => sql`${id}`), sql`, `)}]::text[]`;
  const result = await db.execute(sql`
    SELECT viewer.user_id
    FROM unnest(${userArraySql}) AS viewer(user_id)
    JOIN ${agentEmployees} subject_ae
      ON subject_ae.id = ${employeeId}
     AND subject_ae.org_id = ${orgId}
     AND subject_ae.is_deleted = false
     AND subject_ae.is_active = true
     AND subject_ae.user_id IS NOT NULL
    JOIN ${orgMembers} active_om
      ON active_om.org_id = ${orgId}
     AND active_om.user_id = viewer.user_id
     AND active_om.is_active = true
    WHERE NOT EXISTS (
        SELECT 1
        FROM ${orgMembers} inactive_subject_om
        WHERE inactive_subject_om.org_id = ${orgId}
          AND inactive_subject_om.user_id = subject_ae.user_id
          AND inactive_subject_om.is_active = false
      )
      AND (
        viewer.user_id = subject_ae.user_id
        OR active_om.role IN ('owner', 'admin', 'member')
        OR EXISTS (
          SELECT 1
          FROM ${spaceMembers} viewer_membership
          JOIN ${spaces} shared_space ON shared_space.id = viewer_membership.space_id
          JOIN ${spaceMembers} person_membership ON person_membership.space_id = viewer_membership.space_id
          WHERE shared_space.org_id = ${orgId}
            AND person_membership.user_id = subject_ae.user_id
            AND viewer_membership.user_id = viewer.user_id
        )
      )`);
  const allowed = new Set(
    ((result as unknown as { rows?: Array<{ user_id: string }> }).rows ?? []).map((row) => row.user_id),
  );
  for (const [userId, socketIds] of allSockets) {
    if (!allowed.has(userId)) continue;
    for (const socketId of socketIds) {
      server.to(socketId).emit(event, payload);
    }
  }
}

/**
 * Defense-in-depth adapter guard for org-room broadcasts:
 * - Org task events (`task:created`, `task:updated`, etc.) are reduced to
 *   identifier-only payloads, narrowed to `org-members:<orgId>`, and delivered
 *   to guests only for tasks passing `visibleTaskSql` (batched query).
 * - `task:agent_progress` sent to `org:<orgId>` is intercepted and routed
 *   through `deliverTaskAgentProgress` (full payload only to `visibleTaskSql`
 *   readers across all roles; ids-and-status-only to non-reading org members;
 *   nothing to non-reading guests).
 * - `user:status_changed` sent to `org:<orgId>` is intercepted and routed
 *   through `deliverToVisiblePeople` (people visibility + actor's own sockets).
 * - `agent:presence` and `agent:heartbeat:turn` sent to `org:<orgId>` are
 *   intercepted and routed through `deliverEmployeeEventToVisiblePeople`.
 */
function routeOrgAudiencePacket(packet: BroadcastPacket, opts: BroadcastOptions): [BroadcastPacket, BroadcastOptions] {
  const data = packet?.data;
  if (!Array.isArray(data)) return [packet, opts];
  const event: unknown = data[0];
  if (typeof event !== 'string') return [packet, opts];

  const orgEvent = isOrgTaskEvent(event) ? event : null;
  const isAgentProgress = event === 'task:agent_progress';
  const isUserStatus = event === 'user:status_changed';
  const isAgentPresence = event === 'agent:presence';
  const isAgentHeartbeat = event === 'agent:heartbeat:turn';
  if (!orgEvent && !isAgentProgress && !isUserStatus && !isAgentPresence && !isAgentHeartbeat) return [packet, opts];

  const rooms = opts?.rooms;
  const reachesOrg = !rooms || rooms.size === 0 || [...rooms].some((room) => room.startsWith('org:'));
  if (!reachesOrg) return [packet, opts];

  // Unaddressed broadcasts would reach every connected workspace; fail closed.
  if (!rooms || rooms.size === 0) {
    return [packet, { ...opts, rooms: new Set([UNADDRESSED_SINK_ROOM]) }];
  }

  if (isAgentProgress) {
    const routed = new Set<string>();
    for (const room of rooms) {
      if (!room.startsWith('org:')) {
        routed.add(room);
        continue;
      }
      const orgId = room.slice('org:'.length);
      void deliverTaskAgentProgress(orgId, data[1], opts.except).catch(() => {
        // Realtime delivery is best-effort.
      });
    }
    return [packet, { ...opts, rooms: routed.size > 0 ? routed : new Set([AUDIENCE_ROUTED_SINK_ROOM]) }];
  }

  if (isUserStatus) {
    const raw = data[1] && typeof data[1] === 'object' ? (data[1] as Record<string, unknown>) : null;
    const subjectUserId = typeof raw?.user_id === 'string' && raw.user_id.length > 0 ? raw.user_id : null;
    const routed = new Set<string>();
    for (const room of rooms) {
      if (!room.startsWith('org:')) {
        routed.add(room);
        continue;
      }
      if (subjectUserId) {
        const orgId = room.slice('org:'.length);
        void deliverToVisiblePeople(orgId, subjectUserId, 'user:status_changed', data[1], opts.except).catch(() => {
          // Realtime delivery is best-effort.
        });
      }
    }
    return [packet, { ...opts, rooms: routed.size > 0 ? routed : new Set([AUDIENCE_ROUTED_SINK_ROOM]) }];
  }

  if (isAgentPresence || isAgentHeartbeat) {
    const raw = data[1] && typeof data[1] === 'object' ? (data[1] as Record<string, unknown>) : null;
    const rawId = isAgentPresence ? raw?.employee_id : raw?.agent_employee_id;
    const employeeId = typeof rawId === 'string' && rawId.length > 0 ? rawId : null;
    const routed = new Set<string>();
    for (const room of rooms) {
      if (!room.startsWith('org:')) {
        routed.add(room);
        continue;
      }
      if (employeeId) {
        const orgId = room.slice('org:'.length);
        void deliverEmployeeEventToVisiblePeople(orgId, employeeId, event, data[1], opts.except).catch(() => {
          // Realtime delivery is best-effort.
        });
      }
    }
    return [packet, { ...opts, rooms: routed.size > 0 ? routed : new Set([AUDIENCE_ROUTED_SINK_ROOM]) }];
  }

  // Standard org task event (orgEvent !== null)
  const payload: GuestRoutedPayload = orgTaskEventPayload(orgEvent!, data[1]);
  const reduced = { ...packet, data: [event, payload] };
  const routed = new Set<string>();
  for (const room of rooms) {
    if (!room.startsWith('org:')) {
      routed.add(room);
      continue;
    }
    const orgId = room.slice('org:'.length);
    routed.add(`org-members:${orgId}`);
    void sendOrgTaskEventToGuests(orgId, event, payload, opts.except).catch(() => {
      // Realtime delivery is best-effort; a guest reloads task content on navigation.
    });
  }
  return [reduced, { ...opts, rooms: routed.size > 0 ? routed : new Set([AUDIENCE_ROUTED_SINK_ROOM]) }];
}

/** The task event to each connected guest of `orgId` who may see its task(s), in one batched query. */
async function sendOrgTaskEventToGuests(
  orgId: string,
  event: string,
  payload: GuestRoutedPayload,
  except?: Set<string>,
): Promise<void> {
  const server = io;
  if (!server) return;
  const single = typeof payload.id === 'string' ? payload.id : typeof payload.task_id === 'string' ? payload.task_id : undefined;
  const listed = Array.isArray(payload.task_ids) ? payload.task_ids.filter((id): id is string => typeof id === 'string') : undefined;
  const taskIds = [...new Set([single, ...(listed ?? [])].filter((id): id is string => typeof id === 'string'))];
  if (taskIds.length === 0) return;

  const { guestSockets } = collectConnectedOrgSockets(orgId, except);
  if (guestSockets.size === 0) return;

  const guestIds = [...guestSockets.keys()];
  const guestArraySql = sql`ARRAY[${sql.join(guestIds.map((id) => sql`${id}`), sql`, `)}]::text[]`;
  const taskArraySql = sql`ARRAY[${sql.join(taskIds.map((id) => sql`${id}`), sql`, `)}]::text[]`;
  const result = await db.execute(sql`
    SELECT viewer.user_id, guest_task.id AS task_id
    FROM unnest(${guestArraySql}) AS viewer(user_id)
    JOIN ${orgMembers} active_guest
      ON active_guest.org_id = ${orgId}
     AND active_guest.user_id = viewer.user_id
     AND active_guest.is_active = true
    JOIN tasks guest_task
      ON guest_task.org_id = ${orgId}
     AND guest_task.id = ANY(${taskArraySql})
    WHERE ${visibleTaskSql(sql`viewer.user_id`, taskAliasColumns('guest_task'))}`);

  const visibleByGuest = new Map<string, Set<string>>();
  for (const row of ((result as unknown as { rows?: Array<{ user_id: string; task_id: string }> }).rows ?? [])) {
    let set = visibleByGuest.get(row.user_id);
    if (!set) {
      set = new Set();
      visibleByGuest.set(row.user_id, set);
    }
    set.add(row.task_id);
  }

  for (const [guestId, socketIds] of guestSockets) {
    const visible = visibleByGuest.get(guestId);
    if (!visible || visible.size === 0) continue;
    if (single && !visible.has(single)) continue;
    let shown: GuestRoutedPayload = payload;
    if (listed) {
      const ids = listed.filter((id) => visible.has(id));
      if (ids.length === 0 && !single) continue;
      shown = { ...payload, task_ids: ids };
    }
    for (const socketId of socketIds) server.to(socketId).emit(event, shown);
  }
}

function installOrgTaskEventGuard(server: SocketIOServer) {
  const adapter = server.of('/').adapter as unknown as BroadcastingAdapter;
  const broadcast = adapter.broadcast.bind(adapter);
  const broadcastWithAck = adapter.broadcastWithAck.bind(adapter);
  adapter.broadcast = (packet, opts) => {
    const [routedPacket, routedOpts] = routeOrgAudiencePacket(packet, opts);
    broadcast(routedPacket, routedOpts);
  };
  adapter.broadcastWithAck = (packet, opts, ...rest) => {
    const [routedPacket, routedOpts] = routeOrgAudiencePacket(packet, opts);
    broadcastWithAck(routedPacket, routedOpts, ...rest);
  };
}

/**
 * Emit a per-user event to that user's sockets authenticated for `orgId` only.
 * `orgId` must be the org the event's data belongs to (for a notification, its
 * `org_id`): a user who is a member of several orgs has one socket room per
 * org, and an event about org B must never reach their org-A sockets.
 */
export function emitToUser(orgId: string, userId: string, event: string, data: unknown): void {
  io?.to(`org-user:${orgId}:${userId}`).emit(event, data);
}

/** Get the IDs of users with a socket connected to `orgId`. */
export function getOnlineUserIds(orgId: string): string[] {
  return Array.from(onlineUsers.get(orgId)?.keys() ?? []);
}

/** Get a user's presence status within `orgId`. */
export function getUserStatus(orgId: string, userId: string): 'online' | 'idle' | 'offline' {
  if (!onlineUsers.get(orgId)?.has(userId)) return 'offline';
  return idleUsers.get(orgId)?.has(userId) ? 'idle' : 'online';
}

/**
 * Requests that must be handled in the order a page sent them: the joins and
 * leaves of one room, and starting, joining and leaving calls. Everything
 * else, call signalling included, waits only for its own access check.
 */
function orderedRequests(event: unknown[]): string | null {
  const [name, target] = event;
  if (name === 'huddle:create' || name === 'huddle:join' || name === 'huddle:leave') return 'huddle';
  if ((name === 'space:join' || name === 'space:leave') && validRoomId(target)) return `space:${target}`;
  return null;
}

function validRoomId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

/** More ordered requests than this waiting on one connection is not a page at work. */
const MAX_WAITING_ORDERED_REQUESTS = 200;

/** Lookups of one space join while access keeps changing, before the page is asked to send it again. */
const MAX_SPACE_ACCESS_LOOKUPS = 5;

type SocketSetupDependencies = {
  verifyAccess?: typeof verifyWebAccess;
  requireMembership?: typeof requireActiveOrgMembership;
  getSpaceAccess?: (spaceId: string, user: SocketUser) => Promise<{
    space_id: string; space_name: string; user_name: string; membership_id?: string;
  } | undefined>;
  recordLastSeen?: typeof updateLastSeen;
  onPacketIngress?: (eventName: string) => void;
};

export function setupSocket(server: HTTPServer, dependencies: SocketSetupDependencies = {}) {
  const verifyAccess = dependencies.verifyAccess ?? verifyWebAccess;
  const requireMembership = dependencies.requireMembership ?? requireActiveOrgMembership;
  const readAccess = dependencies.getSpaceAccess ?? getHuddleSpaceAccess;
  const getSpaceAccess = async (spaceId: string, user: SocketUser) => {
    const lookup = ++spaceLookup;
    const access = await readAccess(spaceId, user);
    return access && { ...access, lookup };
  };
  const recordLastSeen = dependencies.recordLastSeen ?? updateLastSeen;
  io = new SocketIOServer(server, {
    cors: {
      // Hosted: only the configured web address (lib/web-origins.ts).
      origin: socketAllowedWebOrigins(),
      credentials: true,
    },
    allowRequest: (request, callback) => callback(null, socketOriginAllowed(request.headers.origin)),
    pingInterval: 10000,
    pingTimeout: 5000,
    // Upgrades on other paths belong to live editing (/api/collab and /collab, collab/server.ts),
    // whose listener also ends every unknown path. engine.io would otherwise end
    // them itself after a second.
    destroyUpgrade: false,
  });
  installOrgTaskEventGuard(io);
  const sockets = io.sockets.sockets;
  io.sockets.adapter.on('leave-room', (room: string, id: string) => {
    const socket = sockets.get(id);
    if (socket) grants.get(socket)?.delete(room);
  });

  // Auth middleware
  webSessionEvents.on('revoked', disconnectSession);
  server.once('close', () => webSessionEvents.off('revoked', disconnectSession));
  io.use(async (socket, next) => {
    // Even connecting broadcasts presence to other people. A restored cell
    // accepts HTTP reads, but opens no realtime session while paused.
    if (isPausedStart()) return next(new Error(PAUSED_ERROR.code));
    const token = socket.handshake.auth.token;
    if (!token) {
      return next(new Error('Authentication required'));
    }
    try {
      const payload = await verifyAccess(token);
      const authorizationGeneration = captureRealtimeAccessGeneration();
      const membership = await requireMembership(payload.org_id, payload.id);
      if (!isRealtimeAccessGenerationCurrent(authorizationGeneration)) {
        return next(new Error('Workspace access changed; reconnect'));
      }
      (socket as any).user = { ...payload, role: membership.role };
      (socket as any).realtimeAccessGeneration = authorizationGeneration;
      next();
    } catch {
      next(new Error('Invalid token'));
    }
  });

  io.on('connection', async (socket) => {
    let settleInitialization!: (ready: boolean) => void;
    let initializationSettled = false;
    const initializationReady = new Promise<boolean>((resolve) => {
      settleInitialization = (ready) => {
        if (initializationSettled) return;
        initializationSettled = true;
        resolve(ready);
      };
    });
    socket.once('disconnect', () => settleInitialization(false));
    const user = (socket as any).user as SocketUser;
    const subscriptions = new Map<string, SpaceGrant>();
    grants.set(socket, subscriptions);
    function remember(room: string, access: { membership_id?: string; lookup: number }) {
      // Concurrent joins can finish out of order on the same tab.
      if (!access.membership_id || (subscriptions.get(room)?.lookup ?? 0) > access.lookup) return;
      subscriptions.set(room, { membershipId: access.membership_id, lookup: access.lookup });
    }
    // Every packet has its own access check, and the checks run side by side,
    // so a later one can end first. Ordered requests then wait for the ones
    // sent before them, or an old "leave" could undo a newer "join".
    const lastOrdered = new Map<string, Promise<void>>();
    let waitingOrdered = 0;
    // Joins whose access is still being looked up, by room. A leave takes them
    // back, so a page that has moved on does not end up in the room.
    const joining = new Set<{ room: string }>();
    socket.use(async (event, next) => {
      dependencies.onPacketIngress?.(String(event[0] ?? ''));
      const packetGeneration = captureRealtimeAccessGeneration();
      const order = orderedRequests(event);
      const earlier = order ? lastOrdered.get(order) : undefined;
      let done = () => {};
      if (order) {
        if (waitingOrdered + joining.size >= MAX_WAITING_ORDERED_REQUESTS) {
          socket.disconnect(true);
          next(new Error('Too many requests; reconnect'));
          return;
        }
        waitingOrdered += 1;
        const handled = new Promise<void>((resolve) => { done = resolve; });
        lastOrdered.set(order, handled);
        void handled.then(() => {
          waitingOrdered -= 1;
          if (lastOrdered.get(order) === handled) lastOrdered.delete(order);
        });
      }
      try {
        if (!await initializationReady || !socket.connected) {
          next(new Error('Socket initialization failed'));
          return;
        }
        // Not in turn: a check that fails ends the connection at once.
        await verifyAccess(socket.handshake.auth.token);
        await earlier;
        // A later change elsewhere must neither disconnect this call nor
        // hide a revocation here while this packet waited its turn.
        if (!socket.connected || (lastPacketInvalidation.get(socket) ?? 0) > packetGeneration) {
          socket.disconnect(true);
          next(new Error('Workspace access changed; reconnect'));
          return;
        }
        next();
      } catch {
        settleInitialization(false);
        socket.disconnect(true);
        next(new Error('Session unavailable; reconnect'));
      } finally {
        done();
      }
    });
    const expiryTimer = setTimeout(() => socket.disconnect(true), Math.max(0, (user.exp ?? 0) * 1000 - Date.now()));
    expiryTimer.unref();
    socket.once('disconnect', () => clearTimeout(expiryTimer));
    const connectionGeneration = (socket as any).realtimeAccessGeneration as number;
    if (!socket.connected || !isRealtimeAccessGenerationCurrent(connectionGeneration)) {
      settleInitialization(false);
      socket.disconnect(true);
      return;
    }

    try {
      // Join only the session-control room until the second verification has
      // closed the handshake/revocation race. Sensitive data rooms follow.
      await socket.join(`web-session:${user.sid}`);
      await verifyAccess(socket.handshake.auth.token);
      if (!socket.connected || !isRealtimeAccessGenerationCurrent(connectionGeneration)) {
        settleInitialization(false);
        socket.disconnect(true);
        return;
      }
      // No shared `user:<id>` room: it would span every org the user belongs
      // to. Per-user events go to `org-user:<org>:<user>` (emitToUser).
      const dataRooms = [
        `org:${user.org_id}`,
        `org-user:${user.org_id}:${user.id}`,
      ];
      if (user.role !== 'guest') dataRooms.push(`org-members:${user.org_id}`);
      await socket.join(dataRooms);
    } catch (error) {
      console.error('Failed to initialize socket rooms:');
      settleInitialization(false);
      socket.disconnect(true);
      return;
    }
    if (!socket.connected || !isRealtimeAccessGenerationCurrent(connectionGeneration)) {
      settleInitialization(false);
      socket.disconnect(true);
      return;
    }

    const emitHuddleError = (event: HuddleEventName, code: HuddleErrorCode, message: string) => {
      socket.emit('huddle:error', { event, code, message });
    };

    // Track this socket under its authenticated org only.
    let orgOnline = onlineUsers.get(user.org_id);
    if (!orgOnline) {
      orgOnline = new Map();
      onlineUsers.set(user.org_id, orgOnline);
    }
    let userSockets = orgOnline.get(user.id);
    if (!userSockets) {
      userSockets = new Set();
      orgOnline.set(user.id, userSockets);
    }
    userSockets.add(socket.id);
    const wasIdle = idleUsers.get(user.org_id)?.has(user.id) ?? false;
    clearIdle(user.org_id, user.id);

    // Update last_seen_at on connect
    recordLastSeen(user.id);

    // Broadcast online to the org for this user's first socket in the org, or
    // when a new socket ends an idle period: peers must not keep showing idle.
    if (userSockets.size === 1 || wasIdle) {
      broadcastPresence(socket, user.org_id, user.id, 'online');
    }

    // Send the users currently connected to this org to the new client. Cost:
    // one pass over this org's online users; no DB query.
    const currentPresence = () => {
      const list: { user_id: string; status: 'online' | 'idle' }[] = [];
      const orgIdle = idleUsers.get(user.org_id);
      for (const uid of onlineUsers.get(user.org_id)?.keys() ?? []) {
        if (uid !== user.id) list.push({ user_id: uid, status: orgIdle?.has(uid) ? 'idle' : 'online' });
      }
      return list;
    };
    if (user.role === 'guest') {
      // A guest is told only about people who share a space with them; if
      // that cannot be read, about no one (lib/people-visibility.ts). Not
      // awaited here: the handlers below, disconnect cleanup included, must
      // be registered before anything else can happen on this socket.
      void visiblePersonIds({ orgId: user.org_id, userId: user.id, guest: true })
        .catch(() => new Set<string>())
        .then((visible) => {
          // Read after the lookup, so no one who left meanwhile is listed.
          if (socket.connected) socket.emit('presence:init', currentPresence().filter((entry) => canSeePerson(visible, entry.user_id)));
        });
    } else {
      socket.emit('presence:init', currentPresence());
    }

    // Display name of the authenticated user, taken from the checked space join
    // (users.name); typing events use it instead of a client-supplied name.
    let authenticatedUserName: string | null = null;

    const takeBackJoins = (room: string) => {
      let found = false;
      for (const request of joining) if (request.room === room) found = joining.delete(request);
      return found;
    };

    // Space rooms. `answer` tells the page that its join has been handled, so
    // it can read what it missed without leaving a gap, or that it could not
    // be finished yet and should be sent again. Ending the connection instead
    // would also end any call on it.
    // Resolves true when the page should send the join again.
    const joinSpace = async (spaceId: string): Promise<boolean> => {
      const request = { room: `space:${spaceId}` };
      joining.add(request);
      let access: Awaited<ReturnType<typeof getSpaceAccess>> | undefined;
      let authorizationGeneration: number;
      let lookups = 0;
      do {
        // Access changed somewhere during the lookup: look again, a few times.
        if (lookups === MAX_SPACE_ACCESS_LOOKUPS) return joining.delete(request);
        lookups += 1;
        authorizationGeneration = captureRealtimeAccessGeneration();
        try {
          access = await getSpaceAccess(spaceId, user);
        } catch {
          return joining.delete(request);
        }
      } while (access && joining.has(request) && !isRealtimeAccessGenerationCurrent(authorizationGeneration));
      if (!access) joining.delete(request);
      if (!access || !joining.has(request)) return false;
      authenticatedUserName = access.user_name;
      try {
        await socket.join(`space:${spaceId}`);
      } catch {
        return joining.delete(request);
      }
      const current = joining.delete(request);
      if (!current || !isRealtimeAccessGenerationCurrent(authorizationGeneration)) {
        try {
          await socket.leave(`space:${spaceId}`);
        } catch {}
        return current;
      }
      remember(`space:${spaceId}`, access);
      const room = huddle.getRoomBySpace(spaceId, user.org_id);
      if (!room) return false;
      const participants = huddle.getParticipantList(room.id);
      if (participants.length === 0) return false;
      socket.emit('huddle:started', {
        huddle_id: room.id,
        space_id: room.space_id,
        created_by: room.created_by,
        participants,
      });
      return false;
    };
    socket.on('space:join', async (spaceId: unknown, answer?: unknown) => {
      const retry = validRoomId(spaceId) && await joinSpace(spaceId);
      if (typeof answer !== 'function') return;
      if (retry) answer({ retry: true });
      else answer();
    });

    socket.on('space:leave', (spaceId: unknown) => {
      if (!validRoomId(spaceId)) return;
      takeBackJoins(`space:${spaceId}`);
      socket.leave(`space:${spaceId}`);
    });

    // Typing. Only relayed into a space room this socket already joined through
    // the checked `space:join` above (membership + active org + not archived;
    // revocation removes the socket from the room), so no per-keystroke query.
    // The display name comes from that checked join, never from the payload.
    const joinedSpaceId = (data: unknown): string | null => {
      const spaceId = (data as { space_id?: unknown } | null)?.space_id;
      if (typeof spaceId !== 'string' || spaceId.length === 0 || spaceId.length > 128) return null;
      return socket.rooms.has(`space:${spaceId}`) ? spaceId : null;
    };

    socket.on('typing:start', (data: unknown) => {
      const spaceId = joinedSpaceId(data);
      if (!spaceId) return;
      socket.to(`space:${spaceId}`).emit('typing:start', {
        user_id: user.id,
        user_name: authenticatedUserName ?? '',
        space_id: spaceId,
      });
    });

    socket.on('typing:stop', (data: unknown) => {
      const spaceId = joinedSpaceId(data);
      if (!spaceId) return;
      socket.to(`space:${spaceId}`).emit('typing:stop', {
        user_id: user.id,
        space_id: spaceId,
      });
    });

    // Idle / active
    socket.on('presence:idle', () => {
      const orgIdle = idleSet(user.org_id);
      if (!orgIdle.has(user.id)) {
        orgIdle.add(user.id);
        broadcastPresence(socket, user.org_id, user.id, 'idle');
      }
    });

    socket.on('presence:active', () => {
      recordLastSeen(user.id);
      if (idleUsers.get(user.org_id)?.has(user.id)) {
        clearIdle(user.org_id, user.id);
        broadcastPresence(socket, user.org_id, user.id, 'online');
      }
    });

    // ── Huddle signaling ──

    socket.on('huddle:list', async (rawData: unknown) => {
      const parsed = huddle.parseListPayload(rawData);
      if (!parsed.success) {
        emitHuddleError('huddle:list', 'INVALID_PAYLOAD', 'Invalid huddle list request');
        return;
      }
      try {
        const authorizationGeneration = captureRealtimeAccessGeneration();
        const allowedSpaceIds = await getAccessibleHuddleSpaceIds(user);
        if (!isRealtimeAccessGenerationCurrent(authorizationGeneration)) {
          emitHuddleError('huddle:list', 'FORBIDDEN', 'Workspace access changed; retry the request');
          return;
        }
        socket.emit('huddle:snapshot', {
          huddles: huddle.getActiveRoomSnapshots(user.org_id, allowedSpaceIds),
        });
      } catch (error) {
        console.error('Failed to list huddles:');
        emitHuddleError('huddle:list', 'INTERNAL_ERROR', 'Unable to list active huddles');
      }
    });

    socket.on('huddle:create', async (rawData: unknown) => {
      const parsed = huddle.parseCreatePayload(rawData);
      if (!parsed.success) {
        emitHuddleError('huddle:create', 'INVALID_PAYLOAD', 'Invalid huddle create request');
        return;
      }
      const data = parsed.data;
      const authorizationGeneration = captureRealtimeAccessGeneration();
      let access: Awaited<ReturnType<typeof getSpaceAccess>>;
      try {
        access = await getSpaceAccess(data.space_id, user);
      } catch (error) {
        console.error('Failed to authorize huddle creation:');
        emitHuddleError('huddle:create', 'INTERNAL_ERROR', 'Unable to start huddle');
        return;
      }
      // Gone meanwhile: the disconnect below has already run, so nothing would take them out of the call.
      if (!socket.connected) return;
      if (!isRealtimeAccessGenerationCurrent(authorizationGeneration)) {
        emitHuddleError('huddle:create', 'FORBIDDEN', 'Workspace access changed; retry the request');
        return;
      }
      if (!access) {
        emitHuddleError('huddle:create', 'FORBIDDEN', 'You are not a member of this space');
        return;
      }
      // Check if there's already an active huddle in this space
      let room = huddle.getRoomBySpace(data.space_id, user.org_id);
      const otherRoom = huddle.getConflictingRoomId(user.id, user.org_id, room?.id);
      if (otherRoom) {
        emitHuddleError('huddle:create', 'ALREADY_IN_HUDDLE', 'Leave your current huddle before starting another');
        return;
      }
      if (room) {
        if (huddle.getParticipantList(room.id).length === 0) {
          // Room is empty (grace period) — destroy it and create fresh
          huddle.destroyRoom(room.id);
          io!.to(`space:${room.space_id}`).emit('huddle:ended', { huddle_id: room.id, space_id: room.space_id });
          io!.to(`org:${room.org_id}`).emit('huddle:ended', { huddle_id: room.id, space_id: room.space_id });
        } else {
          // Room has active participants — join it
          socket.emit('huddle:exists', { huddle_id: room.id });
          return;
        }
      }
      const id = crypto.randomUUID();
      const creatorName = access.user_name || user.email;
      const reservation = huddle.reserveRoom(id, data.space_id, user.org_id, user.id);
      if (!reservation.created) {
        socket.emit('huddle:exists', { huddle_id: reservation.room.id });
        return;
      }
      room = reservation.room;
      const participantAdded = huddle.addParticipant(id, {
        user_id: user.id,
        user_name: creatorName,
        muted: false,
        socket_id: socket.id,
      });
      if (!participantAdded) {
        huddle.destroyRoom(id);
        emitHuddleError('huddle:create', 'INTERNAL_ERROR', 'Unable to start huddle');
        return;
      }
      const rollbackReservation = () => {
        const removed = huddle.removeParticipant(id, user.id, socket.id);
        if (removed.empty) huddle.destroyRoom(id);
      };
      try {
        await socket.join(`huddle:${id}`);
      } catch (error) {
        rollbackReservation();
        console.error('Failed to join newly created huddle socket room:');
        emitHuddleError('huddle:create', 'INTERNAL_ERROR', 'Unable to start huddle');
        return;
      }
      if (!isRealtimeAccessGenerationCurrent(authorizationGeneration)) {
        rollbackReservation();
        try {
          await socket.leave(`huddle:${id}`);
        } catch {}
        emitHuddleError('huddle:create', 'FORBIDDEN', 'Workspace access changed; retry the request');
        return;
      }
      remember(`huddle:${id}`, access);
      // Broadcast to the space that a huddle started
      io!.to(`space:${data.space_id}`).emit('huddle:started', {
        huddle_id: id,
        space_id: data.space_id,
        created_by: user.id,
        participants: huddle.getParticipantList(id),
      });
      socket.emit('huddle:joined', { huddle_id: id, participants: huddle.getParticipantList(id) });

      // Propagate room state to every authorized member. Notification policy
      // controls attention/ring delivery, not discovery of the live room.
      (async () => {
        try {
          const fanoutGeneration = captureRealtimeAccessGeneration();
          const spaceName = access.space_name;
          const recipientIds = await getAuthorizedHuddleRecipientIds(data.space_id, user.org_id, user.id);
          if (!isRealtimeAccessGenerationCurrent(fanoutGeneration) || huddle.getRoom(id) !== room) return;
          const participants = huddle.getParticipantList(id);

          for (const recipientId of recipientIds) {
            if (!isRealtimeAccessGenerationCurrent(fanoutGeneration) || huddle.getRoom(id) !== room) return;
            emitToUser(user.org_id, recipientId, 'huddle:started', {
              huddle_id: id,
              space_id: data.space_id,
              created_by: user.id,
              participants,
            });
            const notification = await createNotificationIfAllowed({
              org_id: user.org_id,
              user_id: recipientId,
              type: 'huddle_started',
              title: `${creatorName} started a huddle`,
              body: `#${spaceName}`,
              link: `/chat?space=${data.space_id}`,
              metadata: { huddle_id: id, space_id: data.space_id },
            }, {
              channel: 'chat',
              spaceId: data.space_id,
              isMention: false,
              respectDnd: true,
            }).catch(() => null);
            if (!isRealtimeAccessGenerationCurrent(fanoutGeneration) || huddle.getRoom(id) !== room) return;
            if (!notification) continue;

            emitToUser(user.org_id, recipientId, 'huddle:ring', {
              huddle_id: id,
              space_id: data.space_id,
              space_name: spaceName,
              created_by: user.id,
              created_by_name: creatorName,
              participants,
            });

            emitToUser(user.org_id, recipientId, 'notification:new', notification);
          }
        } catch (err) {
          console.error('Failed to send huddle rings:');
        }
      })();
    });

    socket.on('huddle:join', async (rawData: unknown) => {
      const parsed = huddle.parseRoomPayload(rawData);
      if (!parsed.success) {
        emitHuddleError('huddle:join', 'INVALID_PAYLOAD', 'Invalid huddle join request');
        return;
      }
      const data = parsed.data;
      const room = huddle.getRoom(data.huddle_id);
      if (!room || room.org_id !== user.org_id) {
        emitHuddleError('huddle:join', 'ROOM_NOT_FOUND', 'Huddle not found');
        return;
      }
      const authorizationGeneration = captureRealtimeAccessGeneration();
      const request = { room: `huddle:${data.huddle_id}` };
      joining.add(request);
      let access: Awaited<ReturnType<typeof getSpaceAccess>>;
      try {
        access = await getSpaceAccess(room.space_id, user);
        // Left again or gone meanwhile. From here to the end of the join nothing else can come in between.
        if (!joining.delete(request) || !socket.connected) return;
      } catch (error) {
        if (!joining.delete(request)) return;
        console.error('Failed to authorize huddle join:');
        emitHuddleError('huddle:join', 'INTERNAL_ERROR', 'Unable to join huddle');
        return;
      }
      if (!isRealtimeAccessGenerationCurrent(authorizationGeneration)) {
        emitHuddleError('huddle:join', 'FORBIDDEN', 'Workspace access changed; retry the request');
        return;
      }
      if (!access) {
        emitHuddleError('huddle:join', 'FORBIDDEN', 'You are not a member of this space');
        return;
      }
      const currentRoom = huddle.getRoom(data.huddle_id);
      if (!currentRoom || currentRoom !== room || currentRoom.org_id !== user.org_id) {
        emitHuddleError('huddle:join', 'ROOM_NOT_FOUND', 'Huddle no longer exists');
        return;
      }
      const otherRoom = huddle.getConflictingRoomId(user.id, user.org_id, data.huddle_id);
      if (otherRoom) {
        emitHuddleError('huddle:join', 'ALREADY_IN_HUDDLE', 'Leave your current huddle before joining another');
        return;
      }
      if (huddle.isParticipantOnDifferentSocket(data.huddle_id, user.id, socket.id)) {
        emitHuddleError('huddle:join', 'ALREADY_IN_HUDDLE', 'This huddle is already active in another tab');
        return;
      }

      try {
        await socket.join(`huddle:${data.huddle_id}`);
      } catch (error) {
        console.error('Failed to join huddle socket room:');
        emitHuddleError('huddle:join', 'INTERNAL_ERROR', 'Unable to join huddle');
        return;
      }
      // Gone during the room join: the disconnect handler has already run.
      if (!socket.connected) return;

      const roomAfterJoin = huddle.getRoom(data.huddle_id);
      const conflictingRoomAfterJoin = huddle.getConflictingRoomId(user.id, user.org_id, data.huddle_id);
      const joinedElsewhereAfterJoin = huddle.isParticipantOnDifferentSocket(data.huddle_id, user.id, socket.id);
      if (
        !isRealtimeAccessGenerationCurrent(authorizationGeneration)
        || !roomAfterJoin
        || roomAfterJoin !== room
        || conflictingRoomAfterJoin
        || joinedElsewhereAfterJoin
      ) {
        try {
          await socket.leave(`huddle:${data.huddle_id}`);
        } catch {}
        if (!isRealtimeAccessGenerationCurrent(authorizationGeneration)) {
          emitHuddleError('huddle:join', 'FORBIDDEN', 'Workspace access changed; retry the request');
        } else if (conflictingRoomAfterJoin || joinedElsewhereAfterJoin) {
          emitHuddleError('huddle:join', 'ALREADY_IN_HUDDLE', 'Huddle state changed; retry the request');
        } else {
          emitHuddleError('huddle:join', 'ROOM_NOT_FOUND', 'Huddle no longer exists');
        }
        return;
      }

      const alreadyJoinedOnThisSocket = huddle.isParticipant(data.huddle_id, user.id, socket.id);
      remember(`huddle:${data.huddle_id}`, access);
      if (alreadyJoinedOnThisSocket) {
        socket.emit('huddle:joined', {
          huddle_id: data.huddle_id,
          participants: huddle.getParticipantList(data.huddle_id),
        });
        return;
      }
      const added = huddle.addParticipant(data.huddle_id, {
        user_id: user.id,
        user_name: access.user_name || user.email,
        muted: false,
        socket_id: socket.id,
      });
      if (!added) {
        try {
          await socket.leave(`huddle:${data.huddle_id}`);
        } catch {}
        emitHuddleError('huddle:join', 'ROOM_NOT_FOUND', 'Huddle no longer exists');
        return;
      }
      const participants = huddle.getParticipantList(data.huddle_id);
      socket.to(`huddle:${data.huddle_id}`).emit('huddle:user_joined', {
        huddle_id: data.huddle_id,
        user_id: user.id,
        participants,
      });
      io!.to(`space:${room.space_id}`).emit('huddle:updated', {
        huddle_id: data.huddle_id,
        space_id: room.space_id,
        participants,
      });
      socket.emit('huddle:joined', { huddle_id: data.huddle_id, participants });
    });

    socket.on('huddle:leave', (rawData: unknown) => {
      const parsed = huddle.parseRoomPayload(rawData);
      if (!parsed.success) {
        emitHuddleError('huddle:leave', 'INVALID_PAYLOAD', 'Invalid huddle leave request');
        return;
      }
      const data = parsed.data;
      const takenBack = takeBackJoins(`huddle:${data.huddle_id}`);
      const existingRoom = huddle.getRoom(data.huddle_id);
      if (!existingRoom || existingRoom.org_id !== user.org_id) {
        emitHuddleError('huddle:leave', 'ROOM_NOT_FOUND', 'Huddle not found');
        return;
      }
      if (!huddle.isParticipant(data.huddle_id, user.id, socket.id)) {
        if (takenBack) return;
        emitHuddleError('huddle:leave', 'NOT_PARTICIPANT', 'You are not an active participant in this huddle');
        return;
      }
      const { empty, room } = huddle.removeParticipant(data.huddle_id, user.id, socket.id);
      socket.leave(`huddle:${data.huddle_id}`);
      if (empty && room) {
        // Start 30s grace period before destroying
        huddle.setGraceTimer(data.huddle_id, () => {
          const orgId = room.org_id;
          const spaceId = room.space_id;
          const hid = data.huddle_id;
          huddle.destroyRoom(hid);
          io!.to(`space:${spaceId}`).emit('huddle:ended', { huddle_id: hid, space_id: spaceId });
          io!.to(`org:${orgId}`).emit('huddle:ended', { huddle_id: hid, space_id: spaceId });
        });
      }
      socket.to(`huddle:${data.huddle_id}`).emit('huddle:user_left', {
        huddle_id: data.huddle_id,
        user_id: user.id,
        participants: huddle.getParticipantList(data.huddle_id),
      });
      if (room) {
        io!.to(`space:${room.space_id}`).emit('huddle:updated', {
          huddle_id: data.huddle_id,
          space_id: room.space_id,
          participants: huddle.getParticipantList(data.huddle_id),
        });
      }
    });

    socket.on('huddle:signal', (rawData: unknown) => {
      const parsed = huddle.parseSignalPayload(rawData);
      if (!parsed.success) {
        emitHuddleError('huddle:signal', 'INVALID_PAYLOAD', 'Invalid huddle signal request');
        return;
      }
      const data = parsed.data;
      const room = huddle.getRoom(data.huddle_id);
      if (!room || room.org_id !== user.org_id) {
        emitHuddleError('huddle:signal', 'ROOM_NOT_FOUND', 'Huddle not found');
        return;
      }
      if (!huddle.isParticipant(data.huddle_id, user.id, socket.id)) {
        emitHuddleError('huddle:signal', 'NOT_PARTICIPANT', 'You are not an active participant in this huddle');
        return;
      }
      const targetSocketId = huddle.getParticipantSocketId(data.huddle_id, data.target_user_id);
      if (!targetSocketId) {
        emitHuddleError('huddle:signal', 'TARGET_NOT_FOUND', 'Target participant not found');
        return;
      }
      io!.to(targetSocketId).emit('huddle:signal', {
        huddle_id: data.huddle_id,
        from_user_id: user.id,
        signal_data: data.signal_data,
      });
    });

    socket.on('huddle:mute', (rawData: unknown) => {
      const parsed = huddle.parseMutePayload(rawData);
      if (!parsed.success) {
        emitHuddleError('huddle:mute', 'INVALID_PAYLOAD', 'Invalid huddle mute request');
        return;
      }
      const data = parsed.data;
      const room = huddle.getRoom(data.huddle_id);
      if (!room || room.org_id !== user.org_id) {
        emitHuddleError('huddle:mute', 'ROOM_NOT_FOUND', 'Huddle not found');
        return;
      }
      if (!huddle.setMuted(data.huddle_id, user.id, socket.id, data.muted)) {
        emitHuddleError('huddle:mute', 'NOT_PARTICIPANT', 'You are not an active participant in this huddle');
        return;
      }
      socket.to(`huddle:${data.huddle_id}`).emit('huddle:mute_changed', {
        huddle_id: data.huddle_id,
        user_id: user.id,
        muted: data.muted,
      });
    });

    // Disconnect
    socket.on('disconnect', () => {
      // Auto-leave any huddle the user was in
      for (const roomId of huddle.getRoomIdsForSocket(socket.id)) {
        const { removed, empty, room } = huddle.removeParticipant(roomId, user.id, socket.id);
        if (removed && room) {
          socket.to(`huddle:${roomId}`).emit('huddle:user_left', {
            huddle_id: roomId, user_id: user.id, participants: huddle.getParticipantList(roomId),
          });
          io!.to(`space:${room.space_id}`).emit('huddle:updated', {
            huddle_id: roomId,
            space_id: room.space_id,
            participants: huddle.getParticipantList(roomId),
          });
          if (empty) {
            huddle.setGraceTimer(roomId, () => {
              const orgId = room.org_id;
              const spaceId = room.space_id;
              const hid = roomId;
              huddle.destroyRoom(hid);
              io!.to(`space:${spaceId}`).emit('huddle:ended', { huddle_id: hid, space_id: spaceId });
              io!.to(`org:${orgId}`).emit('huddle:ended', { huddle_id: hid, space_id: spaceId });
            });
          }
        }
      }

      const orgSockets = onlineUsers.get(user.org_id);
      const sockets = orgSockets?.get(user.id);
      if (orgSockets && sockets) {
        sockets.delete(socket.id);
        // Only mark offline when ALL of this user's sockets in this org are closed
        if (sockets.size === 0) {
          orgSockets.delete(user.id);
          if (orgSockets.size === 0) {
            onlineUsers.delete(user.org_id);
          }
          clearIdle(user.org_id, user.id);
          recordLastSeen(user.id);
          broadcastPresence(socket, user.org_id, user.id, 'offline');
        }
      }
    });
    // Socket.IO awaits per-packet middleware before dispatching to listeners.
    // Packets emitted from the client's `connect` callback remain queued here
    // until initialization and every handler registration above are complete.
    settleInitialization(true);
  });

  return io;
}
