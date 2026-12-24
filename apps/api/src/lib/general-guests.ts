/**
 * Guests in the workspace's general room (its default space). A guest joins no
 * default space by themselves, so owners and admins decide once about each one
 * who is there: take them out with the room's own route, or keep them.
 *
 * The decision is an entry in the workspace's audit log, which is never
 * deleted: who kept whom, in which room, as ids. Being added to the room by
 * someone counts as a decision too. A second kind of entry marks that the
 * owners were told, once per workspace.
 */
import { and, asc, eq, sql } from 'drizzle-orm';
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

async function generalRoom(reader: Reader, orgId: string) {
  const [room] = await reader.select({ id: spaces.id, name: spaces.name, created_by: spaces.created_by })
    .from(spaces)
    .where(and(eq(spaces.org_id, orgId), eq(spaces.is_default, true), eq(spaces.is_archived, false), eq(spaces.type, 'public')))
    .orderBy(asc(spaces.created_at), asc(spaces.id))
    .limit(1);
  return room ?? null;
}

const notDecided = sql`NOT EXISTS (
  SELECT 1 FROM ${auditLog}
  WHERE ${auditLog.entity_type} = 'org' AND ${auditLog.entity_id} = ${spaces.org_id} AND ${auditLog.org_id} = ${spaces.org_id}
    AND ${auditLog.action} = ${KEPT}
    AND ${auditLog.after_state} @> jsonb_build_object('space_id', ${spaces.id}, 'guest_ids', jsonb_build_array(${users.id}))
)`;

function undecidedGuests(reader: Reader, orgId: string, roomId: string) {
  return reader.select({ id: users.id, name: users.name, avatar_url: users.avatar_url })
    .from(spaceMembers)
    .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
    .innerJoin(users, eq(users.id, spaceMembers.user_id))
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, spaces.org_id)))
    .where(and(
      eq(spaces.org_id, orgId), eq(spaces.id, roomId),
      eq(orgMembers.role, 'guest'), eq(orgMembers.is_active, true), eq(users.kind, 'human'),
      notDecided,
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
  // Only whoever made a room takes people out of it (DELETE /api/spaces/:id/members/:userId).
  const canRemove = room.created_by === viewerId;
  const [creator] = canRemove || !room.created_by ? [] : await db.select({ name: users.name })
    .from(users)
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true)))
    .where(eq(users.id, room.created_by))
    .limit(1);
  return { room: { id: room.id, name: room.name }, guests, can_remove: canRemove, remover_name: creator?.name ?? null };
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

/** In the transaction that adds someone to a room: a guest added to the general room is decided on. */
export async function keepAddedGuest(tx: Writer, input: { orgId: string; actorId: string; roomId: string; userId: string }): Promise<void> {
  if ((await generalRoom(tx, input.orgId))?.id !== input.roomId) return;
  const added = (await undecidedGuests(tx, input.orgId, input.roomId)).some((guest) => guest.id === input.userId);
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
      eq(spaces.is_default, true), eq(spaces.is_archived, false),
      eq(orgMembers.role, 'guest'), eq(orgMembers.is_active, true), eq(users.kind, 'human'),
      sql`NOT EXISTS (SELECT 1 FROM ${auditLog} WHERE ${auditLog.entity_type} = 'org' AND ${auditLog.entity_id} = ${spaces.org_id}
        AND ${auditLog.org_id} = ${spaces.org_id} AND ${auditLog.action} = ${TOLD})`,
      notDecided,
    ));
  for (const { orgId } of waiting) {
    try {
      const sent = await tellOwners(orgId);
      for (const notice of sent) await syncNotificationToAttention(notice);
      await emitVisibleNotifications(sent);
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
