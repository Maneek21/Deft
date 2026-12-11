// Whether the people someone has just tagged will be told (M2), for the quiet
// note under the chat composer and the document editor ("Sam isn't in
// #budget-room and won't be notified", "Sam can't open this document and won't
// be notified").
//
// The answer follows the delivery rules:
// - a chat mention tells members of the chat (notification-policy:
//   not_space_member; native-mentions publishNativeMentions);
// - a document mention tells people who can open the document (the same
//   loadNativeSource check publication makes).
//
// It reveals nothing the tagger couldn't already see. It is answered only to a
// member of the chat (who can list its members) or to an editor of the
// document (who can see who has access); anyone else gets null (404). Only
// people the tagger can see (the people rule: a guest sees the people they
// share a chat with) and only active people of the workspace are answered
// about. Agents are left out: the note is about people.
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { orgMembers, spaceMembers, spaces, users } from '@deft/db/schema';
import { db } from './db.js';
import { documentRoleFor, roleAtLeast } from './document-access.js';
import { canSeePerson, peopleViewer, visiblePersonIds } from './people-visibility.js';
import { loadNativeSource } from './native-mentions.js';

/** At most this many people per question: a message or a page rarely tags more. */
export const MENTION_REACH_MAX = 50;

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
    for (const person of people) {
      const name = person.name;
      const opens = await loadNativeSource({ orgId: ctx.orgId, userId: person.id }, { kind: 'document', id: context.id });
      items.push(opens
        ? { id: person.id, name, will_notify: true }
        : { id: person.id, name, will_notify: false, reason: 'no_document_access' });
    }
  }
  // The order asked in, so the note lists people as they were tagged.
  const order = new Map(ids.map((id, index) => [id, index]));
  return items.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

