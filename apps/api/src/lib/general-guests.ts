/**
 * Guests in the workspace's general room (its default space). A guest joins no
 * default space by themselves, and a member who becomes a guest leaves the
 * general room (routes/members.ts). Owners and admins decide once about each
 * one who is there all the same: take them out with the room's own route, or
 * keep them. Whoever made the room takes people out of it; when that person
 * left the workspace, or is a guest outside the room, its owners may take guests
 * out (ownerMayRemoveGuest). Only people count, as makers, as guests and as
 * those who decide: not agents or system accounts.
 *
 * The decision is an entry in the workspace's audit log, which is never
 * deleted: who kept whom, in which room, as ids. Being added to the room by an
 * owner, admin or member counts as a decision too. A second kind of entry marks
 * that the owners were told, once per workspace.
 */
import { and, asc, eq, inArray, isNotNull, ne, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { auditLog, orgMembers, spaceMembers, spaces, users } from '@deft/db/schema';
import { syncNotificationToAttention } from './attention.js';
import { logAuditEvent } from './audit.js';
import { db } from './db.js';
import { emitVisibleNotifications } from './notification-delivery.js';
import { createNotificationIfAllowed } from './notification-policy.js';

const KEPT = 'general_guests.kept';
const TOLD = 'general_guests.owners_told';

type Reader = Pick<typeof db, 'select'>;
type Writer = Pick<typeof db, 'select' | 'insert'>;

/** `spaces` is its workspace's general room: the oldest default room everyone there can open. */
const first = alias(spaces, 'first_room');
const isGeneralRoom = sql`${spaces.id} = (
  SELECT ${first.id} FROM ${spaces} "first_room"
  WHERE ${first.org_id} = ${spaces.org_id} AND ${first.is_default} AND NOT ${first.is_archived} AND ${first.type} = 'public'
  ORDER BY ${first.created_at}, ${first.id} LIMIT 1
)`;

async function generalRoom(reader: Reader, orgId: string) {
  const [room] = await reader.select({ id: spaces.id, name: spaces.name, created_by: spaces.created_by })
    .from(spaces)
    .where(and(eq(spaces.org_id, orgId), isGeneralRoom))
    .limit(1);
  return room ?? null;
}

/** The general room, when this person is in it: they leave it as a guest. */
export async function generalRoomOf(reader: Reader, orgId: string, userId: string) {
  const [room] = await reader.select({ id: spaces.id, name: spaces.name })
    .from(spaceMembers)
    .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
    .innerJoin(users, and(eq(users.id, spaceMembers.user_id), eq(users.kind, 'human')))
    .where(and(eq(spaceMembers.user_id, userId), eq(spaces.org_id, orgId), isGeneralRoom))
    .limit(1);
  return room ?? null;
}

/** The person who made the room, while they manage it (managesAsCreator, routes/spaces.ts): active in the workspace, and as a guest also in the room. */
async function roomMaker(reader: Reader, orgId: string, room: { id: string; created_by: string | null }) {
  if (!room.created_by) return null;
  const [maker] = await reader.select({ id: users.id, name: users.name })
    .from(users)
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true)))
    .leftJoin(spaceMembers, and(eq(spaceMembers.user_id, users.id), eq(spaceMembers.space_id, room.id)))
    .where(and(eq(users.id, room.created_by), eq(users.kind, 'human'), or(ne(orgMembers.role, 'guest'), isNotNull(spaceMembers.id))))
    .limit(1);
  return maker ?? null;
}

/** Whether this is a person with one of these roles in the workspace. */
async function hasRole(reader: Reader, orgId: string, userId: string, roles: Array<'owner' | 'admin' | 'member' | 'guest'>): Promise<boolean> {
  const [member] = await reader.select({ id: orgMembers.id }).from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true), inArray(orgMembers.role, roles), eq(users.kind, 'human')))
    .limit(1);
  return !!member;
}

const notDecided = sql`NOT EXISTS (
  SELECT 1 FROM ${auditLog}
  WHERE ${auditLog.entity_type} = 'org' AND ${auditLog.entity_id} = ${spaces.org_id} AND ${auditLog.org_id} = ${spaces.org_id}
    AND ${auditLog.action} = ${KEPT}
    AND ${auditLog.after_state} @> jsonb_build_object('space_id', ${spaces.id}, 'guest_ids', jsonb_build_array(${users.id}))
)`;

function undecidedGuests(reader: Reader, orgId: string, roomId: string, userId?: string) {
  return reader.select({ id: users.id, name: users.name, avatar_url: users.avatar_url })
    .from(spaceMembers)
    .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
    .innerJoin(users, eq(users.id, spaceMembers.user_id))
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, spaces.org_id)))
    .where(and(
      eq(spaces.org_id, orgId), eq(spaces.id, roomId),
      eq(orgMembers.role, 'guest'), eq(orgMembers.is_active, true), eq(users.kind, 'human'),
      notDecided,
      userId ? eq(users.id, userId) : undefined,
    ))
    .orderBy(asc(users.name), asc(users.id));
}

const lockWorkspace = (tx: Pick<typeof db, 'execute'>, orgId: string) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`deft-general-guests:${orgId}`}, 0))`);

const recordKept = (tx: Pick<typeof db, 'insert'>, orgId: string, roomId: string, actorId: string, guestIds: string[]) =>
  logAuditEvent({
    orgId, actorType: 'user', actorId, action: KEPT, entityType: 'org', entityId: orgId,
    afterState: { space_id: roomId, guest_ids: guestIds },
  }, tx);

/** What the People page shows an owner or admin (the route checks the role). */
export async function generalGuestsFor(orgId: string, viewerId: string) {
  const room = await generalRoom(db, orgId);
  const guests = room ? await undecidedGuests(db, orgId, room.id) : [];
  if (!room || guests.length === 0) return { room: null, guests: [], can_remove: false, remover_name: null };
  // As DELETE /api/spaces/:id/members/:userId answers. With no name, the owners can.
  const maker = await roomMaker(db, orgId, room);
  const canRemove = maker ? maker.id === viewerId : await hasRole(db, orgId, viewerId, ['owner']);
  return { room: { id: room.id, name: room.name }, guests, can_remove: canRemove, remover_name: canRemove ? null : maker?.name ?? null };
}

/** An owner takes a guest out of the general room while nobody manages it as the person who made it. */
export async function ownerMayRemoveGuest(reader: Reader, input: { orgId: string; actorId: string; roomId: string; userId: string }): Promise<boolean> {
  const room = await generalRoom(reader, input.orgId);
  return room?.id === input.roomId
    && !(await roomMaker(reader, input.orgId, room))
    && await hasRole(reader, input.orgId, input.actorId, ['owner'])
    && await hasRole(reader, input.orgId, input.userId, ['guest']);
}

/** Keeps the guests who were shown. False when the general room is another one by now. */
export async function keepGeneralGuests(input: { orgId: string; actorId: string; roomId: string; guestIds: string[] }): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockWorkspace(tx, input.orgId);
    if ((await generalRoom(tx, input.orgId))?.id !== input.roomId) return false;
    const shown = new Set(input.guestIds);
    const kept = (await undecidedGuests(tx, input.orgId, input.roomId)).map((guest) => guest.id).filter((id) => shown.has(id));
    if (kept.length > 0) await recordKept(tx, input.orgId, input.roomId, input.actorId, kept);
    return true;
  });
}

/** In the transaction that adds a guest to a room: in the general room they are decided on, unless another guest added them. */
export async function keepAddedGuest(tx: Writer, input: { orgId: string; actorId: string; roomId: string; userId: string }): Promise<void> {
  if ((await generalRoom(tx, input.orgId))?.id !== input.roomId) return;
  if (!(await hasRole(tx, input.orgId, input.actorId, ['owner', 'admin', 'member']))) return;
  const [added] = await undecidedGuests(tx, input.orgId, input.roomId, input.userId);
  if (added) await recordKept(tx, input.orgId, input.roomId, input.actorId, [input.userId]);
}

/**
 * Tells the owners of each workspace with such guests, once per workspace:
 * the mark and the notifications are one transaction, under the workspace's
 * lock, so a restart or a second server finds the mark.
 */
export async function notifyOwnersOfGeneralGuests(): Promise<void> {
  const waiting = await db.selectDistinct({ orgId: spaces.org_id })
    .from(spaceMembers)
    .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
    .innerJoin(users, eq(users.id, spaceMembers.user_id))
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, spaces.org_id)))
    .where(and(
      isGeneralRoom,
      eq(orgMembers.role, 'guest'), eq(orgMembers.is_active, true), eq(users.kind, 'human'),
      sql`NOT EXISTS (SELECT 1 FROM ${auditLog} WHERE ${auditLog.entity_type} = 'org' AND ${auditLog.entity_id} = ${spaces.org_id}
        AND ${auditLog.org_id} = ${spaces.org_id} AND ${auditLog.action} = ${TOLD})`,
      notDecided,
    ));
  for (const { orgId } of waiting) {
    try {
      for (const notice of await tellOwners(orgId)) {
        await syncNotificationToAttention(notice)
          .then(() => emitVisibleNotifications([notice]))
          .catch(() => console.warn('[general-guests] passing a notice on failed'));
      }
    } catch {
      console.warn('[general-guests] telling the owners failed');
    }
  }
}

async function tellOwners(orgId: string) {
  return db.transaction(async (tx) => {
    await lockWorkspace(tx, orgId);
    const [told] = await tx.select({ id: auditLog.id }).from(auditLog)
      .where(and(eq(auditLog.org_id, orgId), eq(auditLog.entity_type, 'org'), eq(auditLog.entity_id, orgId), eq(auditLog.action, TOLD)))
      .limit(1);
    const room = told ? null : await generalRoom(tx, orgId);
    const count = room ? (await undecidedGuests(tx, orgId, room.id)).length : 0;
    if (!room || count === 0) return [];
    const owners = await tx.select({ id: orgMembers.user_id }).from(orgMembers)
      .innerJoin(users, eq(users.id, orgMembers.user_id))
      .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.role, 'owner'), eq(orgMembers.is_active, true), eq(users.kind, 'human')));
    if (owners.length === 0) return [];
    await tx.insert(auditLog).values({
      org_id: orgId, actor_type: 'system', actor_id: 'general_guests', action: TOLD, entity_type: 'org', entity_id: orgId,
      after_state: { space_id: room.id },
    });
    const sent = [];
    for (const owner of owners) {
      const notice = await createNotificationIfAllowed({
        org_id: orgId, user_id: owner.id, type: 'system',
        title: `${count} ${count === 1 ? 'guest' : 'guests'} can read #${room.name}`,
        body: 'See who they are on the People page, and choose who stays.',
        link: '/settings/members',
        metadata: { kind: 'general_guests' },
      }, {}, tx);
      if (notice) sent.push(notice);
    }
    return sent;
  });
}
