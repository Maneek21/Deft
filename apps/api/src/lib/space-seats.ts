import { and, eq, inArray } from 'drizzle-orm';
import { agentEmployees, spaceMembers } from '@deft/db/schema';
import type { db } from './db.js';
import { personalAgentRowSql } from './personal-agent-rule.js';
import { cancelPendingScheduledMessages } from './scheduled-message-cancel.js';
import { tellCalledOffWithSeat } from './scheduled-work-notice.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Takes one person's seat in a space, with those of their own Claude and
 * Codex, which sit only where they do, and cancels the messages they had
 * scheduled for it, of which it tells them: the caller runs `showNotices` after
 * the commit. The caller holds the person's room-access lock and the
 * affected agents, and closes what else the seat gave in the same transaction:
 * waiting agent work, assistant actions, drives and documents.
 */
export async function takeSeatInTx(tx: Tx, input: { orgId: string; spaceId: string; userId: string }) {
  const { orgId, spaceId, userId } = input;
  const removed = await tx.delete(spaceMembers)
    .where(and(eq(spaceMembers.space_id, spaceId), eq(spaceMembers.user_id, userId)))
    .returning();
  const ownAgents = removed.length ? (await tx.delete(spaceMembers).where(and(
    eq(spaceMembers.space_id, spaceId),
    inArray(spaceMembers.user_id, tx.select({ id: agentEmployees.user_id }).from(agentEmployees)
      .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.created_by, userId), personalAgentRowSql))),
  )).returning({ id: spaceMembers.user_id })).map((seat) => seat.id) : [];
  const showNotices = await tellCalledOffWithSeat(tx, await cancelPendingScheduledMessages(tx, { orgId, spaceId, userId }));
  return { removed, ownAgents, showNotices };
}
