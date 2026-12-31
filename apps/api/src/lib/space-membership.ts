import { db } from './db.js';
import { messages, orgMembers, spaceMembers, spaces, users } from '@deft/db/schema';
import { and, eq, inArray, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { readableSpaceSql, unjoinedPublicSpaceReadableSql } from './space-visibility.js';

// The read conditions live in space-visibility.ts, which imports no database
// client, so offline tools (the workspace exporter) can use the same rule.
export { readableSpaceSql, unjoinedPublicSpaceReadableSql };

/**
 * True when `userId` may find and join the public spaces of `orgId`: an active
 * member of that org with role owner, admin or member, and a human user.
 * Guests and agent users are added to spaces by a member instead. The role is
 * read from the database, not from the session.
 */
export async function canSelfJoinPublicSpaces(
  userId: string,
  orgId: string,
  tx?: CoreDatabaseTransaction,
): Promise<boolean> {
  const query = (tx ?? db).select({ id: orgMembers.id })
    .from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(
      eq(orgMembers.org_id, orgId),
      eq(orgMembers.user_id, userId),
      eq(orgMembers.is_active, true),
      inArray(orgMembers.role, ['owner', 'admin', 'member']),
      eq(users.kind, 'human'),
    ))
    .limit(1);
  // Inside a join transaction the user and membership rows are share-locked
  // until commit, in the same order (users, then org_members) that member
  // removal locks them, so the two cannot deadlock.
  if (tx) await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('share');
  const [row] = tx ? await query.for('share', { of: orgMembers }) : await query;
  return !!row;
}

/**
 * True when `userId` is a member of `spaceId` AND that space belongs to
 * `orgId` (the caller's active org). One user can be an active member of
 * several orgs; without the org binding a session for org A passed this check
 * for an org-B space the user belongs to. A space outside the active org is
 * indistinguishable from a space the user is not a member of. Pass the
 * caller's transaction as `executor` when it already holds locks, so the
 * check doesn't wait for a second pooled connection.
 */
export async function requireSpaceMembership(
  spaceId: string, userId: string, orgId: string, executor: Pick<typeof db, 'select'> = db,
): Promise<boolean> {
  const [member] = await executor.select({ id: spaceMembers.id })
    .from(spaceMembers)
    .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
    .where(and(
      eq(spaceMembers.space_id, spaceId),
      eq(spaceMembers.user_id, userId),
      eq(spaces.org_id, orgId),
    ))
    .limit(1);
  return !!member;
}

/**
 * Holds the author's account and then the space's row until `tx` ends. A change of a seat takes the space too (trigger
 * on space_members), so one under way ends first and a later one waits; who has a seat is read after this. Asked right
 * before a message is inserted, which takes both (trigger on messages, reference to users). The account goes first, as
 * in every change of a person's place in the workspace (lib/membership-guard.ts): whoever waits for it leaves the room
 * free for the others.
 */
export async function holdRoom(tx: CoreDatabaseTransaction, spaceId: string, authorId: string) {
  await tx.select({ id: users.id }).from(users).where(eq(users.id, authorId)).for('key share');
  const [room] = await tx.select({ is_archived: spaces.is_archived }).from(spaces).where(eq(spaces.id, spaceId)).for('update');
  return room;
}

/** Only a member gets the room's state, read under the same lock as the insert. */
export async function holdRoomForMember(tx: CoreDatabaseTransaction, spaceId: string, userId: string) {
  const room = await holdRoom(tx, spaceId, userId);
  const [seat] = await tx.select({ id: spaceMembers.id }).from(spaceMembers)
    .where(and(eq(spaceMembers.space_id, spaceId), eq(spaceMembers.user_id, userId))).limit(1);
  return seat ? room : undefined;
}

/** Whether the person has a seat in a live room, held until `tx` ends. */
export async function holdSeat(tx: CoreDatabaseTransaction, spaceId: string, userId: string): Promise<boolean> {
  return (await holdRoomForMember(tx, spaceId, userId))?.is_archived === false;
}

/**
 * True when `userId` may READ `spaceId` in `orgId` (the caller's active org):
 * they are a member of it, or it is a public space they may read before
 * joining (see `unjoinedPublicSpaceReadableSql`; a guest never can). For read
 * routes only: posting and every other write keep `requireSpaceMembership`.
 * `executor` as for requireSpaceMembership.
 */
export async function canReadSpace(
  spaceId: string, userId: string, orgId: string, executor: Pick<typeof db, 'select'> = db,
): Promise<boolean> {
  if (await requireSpaceMembership(spaceId, userId, orgId, executor)) return true;
  const [space] = await executor.select({ id: spaces.id })
    .from(spaces)
    .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, orgId), unjoinedPublicSpaceReadableSql(userId)))
    .limit(1);
  return !!space;
}

/** True for messages the chat shows; work-step rows marked `metadata.hidden = true` stay invisible to user actions. */
export const isShownMessageSql = (metadata: SQLWrapper = messages.metadata): SQL =>
  sql`${metadata}->>'hidden' IS DISTINCT FROM 'true'`;

/** Non-deleted messages the caller may read, including public spaces before joining. Writes use loadMessagesForMember. */
export async function loadMessagesForReader(messageIds: readonly string[], userId: string, orgId: string) {
  if (messageIds.length === 0) return new Map<string, { id: string; space_id: string }>();
  const rows = await db.select({ id: messages.id, space_id: messages.space_id }).from(messages).where(and(
    inArray(messages.id, [...new Set(messageIds)]), eq(messages.org_id, orgId), eq(messages.is_deleted, false),
    isShownMessageSql(messages.metadata),
    readableSpaceSql(userId, messages.space_id, messages.org_id),
  ));
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * Loads the given messages for a caller: each must belong to `orgId`, not be
 * deleted, and sit in a space the caller passes `requireSpaceMembership` for.
 * Ids that are missing or not readable by the caller are simply absent from
 * the result, so callers answer both cases the same way.
 */
export async function loadMessagesForMember(
  messageIds: readonly string[],
  userId: string,
  orgId: string,
): Promise<Map<string, { id: string; space_id: string }>> {
  const result = new Map<string, { id: string; space_id: string }>();
  const ids = [...new Set(messageIds)];
  if (ids.length === 0) return result;
  const rows = await db.select({ id: messages.id, space_id: messages.space_id })
    .from(messages)
    .where(and(
      inArray(messages.id, ids),
      eq(messages.org_id, orgId),
      eq(messages.is_deleted, false),
      isShownMessageSql(messages.metadata),
    ));
  const readableSpaces = new Set<string>();
  for (const spaceId of new Set(rows.map((row) => row.space_id))) {
    if (await requireSpaceMembership(spaceId, userId, orgId)) readableSpaces.add(spaceId);
  }
  for (const row of rows) {
    if (readableSpaces.has(row.space_id)) result.set(row.id, row);
  }
  return result;
}

/** Single-message form of `loadMessagesForMember`; null when missing or not readable. */
export async function loadMessageForMember(messageId: string, userId: string, orgId: string) {
  return (await loadMessagesForMember([messageId], userId, orgId)).get(messageId) ?? null;
}
