import { and, eq, ne } from 'drizzle-orm';
import { orgMembers, spaceMembers, users } from '@deft/db/schema';
import { db } from './db.js';
import { parseBroadcast } from './mentions.js';
import { getUserStatus } from '../socket.js';

/** Only an active full human member can broadcast: a guest's or an agent's @all is plain text. */
export async function mayBroadcast(orgId: string, senderId: string, executor: Pick<typeof db, 'select'> = db): Promise<boolean> {
  const [sender] = await executor.select({ id: users.id }).from(users)
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true), ne(orgMembers.role, 'guest')))
    .where(and(eq(users.id, senderId), eq(users.kind, 'human'))).limit(1);
  return sender !== undefined;
}

/**
 * The people a top-level @all or @here reaches as a mention, so it gets past a
 * channel set to "Mentions only", when its sender may broadcast. @all reaches
 * every active human member of the space; @here only those online right now, not
 * idle or offline. A muted room, or one set to "nothing", still hears nothing;
 * on Do Not Disturb the notice and Inbox item are made and only the browser
 * alert is held, as for any tag (do-not-disturb.ts).
 */
export async function broadcastMentionRecipients(
  orgId: string, spaceId: string, senderId: string, content: string,
  statusOf: (orgId: string, userId: string) => string = getUserStatus,
): Promise<Set<string>> {
  const { here, all } = parseBroadcast(content);
  if (!here && !all) return new Set();
  if (!await mayBroadcast(orgId, senderId)) return new Set();
  const people = await db.select({ user_id: spaceMembers.user_id }).from(spaceMembers)
    .innerJoin(users, eq(users.id, spaceMembers.user_id))
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, spaceMembers.user_id), eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true)))
    .where(and(eq(spaceMembers.space_id, spaceId), eq(users.kind, 'human'), ne(spaceMembers.user_id, senderId)));
  return new Set(people.map((person) => person.user_id).filter((id) => all || statusOf(orgId, id) === 'online'));
}
