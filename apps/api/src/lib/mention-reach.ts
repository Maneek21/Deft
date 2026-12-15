// Whether the people someone has just tagged will be told (M2), for the quiet
// note under the chat composer and the document editor ("Sam isn't in
// #budget-room and won't be notified", "Sam can't open this document and won't
// be notified").
//
// The answer follows the delivery rules:
// - a chat mention tells members of the chat (notification-policy:
//   not_space_member; native-mentions publishNativeMentions);
// - a document mention tells people who can open the document (the same
//   access check publication makes, visibleDocumentIdSql).
//
// It reveals nothing the tagger couldn't already see. It is answered only to a
// member of the chat (who can list its members) or to an editor of the
// document (who can see who has access); anyone else gets null (404). Only
// people the tagger can see (the people rule: a guest sees the people they
// share a chat with) and only active people of the workspace are answered
// about. Agents are left out: the note is about people.
//
// A document reached through a grant the editor can't see (a share to, or a
// drive membership of, or a folder in its drive linked to, a chat they can't
// read, or a person they can't see, or
// any drive grant at all unless they have full access to the drive) is
// answered with no one: the share dialog shows such a grant without a
// name, and a yes or no per person would tell who is behind it (M2 review
// finding 1). The note then simply doesn't show.
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { orgMembers, spaceMembers, spaces, users } from '@deft/db/schema';
import { db } from './db.js';
import { documentRoleFor, driveRoleFor, roleAtLeast, visibleDocumentIdSql } from './document-access.js';
import { canSeePerson, peopleViewer, visiblePersonIds } from './people-visibility.js';
import { unjoinedPublicSpaceReadableSql } from './space-visibility.js';

/** At most this many people per question: the note asks about one at a time. */
export const MENTION_REACH_MAX = 20;

const rows = <T>(result: { rows: unknown[] }) => result.rows as T[];

/**
 * True when `userId` can see every grant on the document `documentId` and its
 * drive: each chat named by a share or a drive membership is one they can
 * read, and each person named is one they can see. A drive's own grants (its
 * members, or an open drive's whole workspace) count only for someone with
 * full access to the drive, the only people shown its members (GET
 * /api/drives/:id/members); for anyone else such a drive is a hidden grant
 * (M2 blind test finding 1).
 */
async function everyGrantVisible(orgId: string, userId: string, documentId: string, visible: ReadonlySet<string> | null): Promise<boolean> {
  const [drive] = rows<{ id: string; open: boolean; has_members: boolean }>(await db.execute(sql`
    SELECT dr.id, dr.kind = 'open' AS open,
      EXISTS (SELECT 1 FROM drive_members dm WHERE dm.drive_id = dr.id AND dm.org_id = dr.org_id) AS has_members
    FROM documents d JOIN drives dr ON dr.id = d.drive_id AND dr.org_id = d.org_id
    WHERE d.org_id = ${orgId} AND d.id = ${documentId}`));
  if (!drive) return false;
  if ((drive.open || drive.has_members) && (await driveRoleFor(userId, orgId, drive.id)) !== 'full') return false;
  const principals = rows<{ principal_type: string; principal_id: string }>(await db.execute(sql`
    SELECT s.principal_type, s.principal_id FROM document_shares s
      WHERE s.org_id = ${orgId} AND s.document_id = ${documentId}
    UNION
    SELECT m.principal_type, m.principal_id FROM drive_members m JOIN documents d ON d.drive_id = m.drive_id AND d.org_id = m.org_id
      WHERE d.org_id = ${orgId} AND d.id = ${documentId}
    UNION
    SELECT f.principal_type, f.principal_id FROM doc_folder_links f JOIN documents d ON d.drive_id = f.drive_id AND d.org_id = f.org_id
      WHERE d.org_id = ${orgId} AND d.id = ${documentId}`));
  if (principals.some((row) => row.principal_type === 'user' && !canSeePerson(visible, row.principal_id))) return false;
  const chats = [...new Set(principals.filter((row) => row.principal_type === 'space').map((row) => row.principal_id))];
  if (chats.length === 0) return true;
  const readable = await db.select({ id: spaces.id }).from(spaces).where(and(
    inArray(spaces.id, chats), eq(spaces.org_id, orgId),
    sql`(EXISTS (SELECT 1 FROM space_members reach_seat WHERE reach_seat.space_id = ${spaces.id} AND reach_seat.user_id = ${userId})
      OR ${unjoinedPublicSpaceReadableSql(userId)})`,
  ));
  return readable.length === chats.length;
}

export const MentionReachRequestSchema = z.strictObject({
  context: z.strictObject({ kind: z.enum(['space', 'document']), id: z.string().min(1).max(64) }),
  person_ids: z.array(z.string().min(1).max(64)).min(1).max(MENTION_REACH_MAX),
});
export type MentionReachRequest = z.infer<typeof MentionReachRequestSchema>;

export type MentionReachItem =
  | { id: string; name: string; will_notify: true }
  | { id: string; name: string; will_notify: false; reason: 'not_space_member' | 'no_document_access' };

/** The answer for `ctx`, or null when the tagger may not ask about this chat or document. */
export async function mentionReach(
  ctx: { orgId: string; userId: string }, request: MentionReachRequest,
): Promise<MentionReachItem[] | null> {
  const { context } = request;
  const [tagger] = await db.select({ id: orgMembers.user_id }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, ctx.orgId), eq(orgMembers.user_id, ctx.userId), eq(orgMembers.is_active, true))).limit(1);
  if (!tagger) return null;
  if (context.kind === 'space') {
    const [member] = await db.select({ id: spaceMembers.user_id }).from(spaceMembers)
      .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
      .where(and(eq(spaceMembers.space_id, context.id), eq(spaceMembers.user_id, ctx.userId), eq(spaces.org_id, ctx.orgId))).limit(1);
    if (!member) return null;
  } else if (!roleAtLeast(await documentRoleFor(ctx.userId, ctx.orgId, context.id), 'edit')) {
    return null;
  }

  const ids = [...new Set(request.person_ids)].filter((id) => id !== ctx.userId);
  if (ids.length === 0) return [];
  const visible = await visiblePersonIds(await peopleViewer(ctx.orgId, ctx.userId));
  const people = (await db.select({ id: users.id, name: users.name }).from(users)
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, ctx.orgId), eq(orgMembers.is_active, true)))
    .where(and(inArray(users.id, ids), eq(users.kind, 'human'))))
    .filter((person) => canSeePerson(visible, person.id));
  if (people.length === 0) return [];

  const items: MentionReachItem[] = [];
  if (context.kind === 'space') {
    const members = new Set((await db.select({ id: spaceMembers.user_id }).from(spaceMembers)
      .where(and(eq(spaceMembers.space_id, context.id), inArray(spaceMembers.user_id, people.map((person) => person.id)))))
      .map((row) => row.id));
    for (const person of people) {
      const name = person.name;
      items.push(members.has(person.id)
        ? { id: person.id, name, will_notify: true }
        : { id: person.id, name, will_notify: false, reason: 'not_space_member' });
    }
  } else {
    if (!(await everyGrantVisible(ctx.orgId, ctx.userId, context.id, visible))) return [];
    // Who can open it, in one statement: the access check a document mention's publication makes for each person.
    const opens = new Set(rows<{ user_id: string }>(await db.execute(sql`SELECT reach_person.user_id
      FROM unnest(${sql.param(people.map((person) => person.id))}::text[]) reach_person(user_id)
      WHERE ${visibleDocumentIdSql(sql.raw('reach_person.user_id'), ctx.orgId, sql`${context.id}`)}`)).map((row) => row.user_id));
    for (const person of people) {
      const name = person.name;
      items.push(opens.has(person.id)
        ? { id: person.id, name, will_notify: true }
        : { id: person.id, name, will_notify: false, reason: 'no_document_access' });
    }
  }
  // The order asked in, so the note lists people as they were tagged.
  const order = new Map(ids.map((id, index) => [id, index]));
  return items.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

