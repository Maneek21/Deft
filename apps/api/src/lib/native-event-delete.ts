import { and, eq } from 'drizzle-orm';
import { events, meetingBriefs } from '@deft/db/schema';
import { db } from './db.js';
import { tellEventDeleted, type AfterCommit } from './event-replies.js';

/**
 * Deletes a native calendar event the user created, with its meeting-prep
 * briefs (meeting_briefs.event_id references the event and does not
 * cascade, so the event alone cannot be deleted once a brief exists).
 * The people on it who had not said no are told (event-replies.ts).
 * Returns the deleted event, or null when the user has no such native event.
 * Used by REST `DELETE /api/events/:id` and MCP `calendar_event_cancel`.
 */
export async function deleteOwnNativeEvent(
  orgId: string,
  userId: string,
  eventId: string,
): Promise<{ id: string; title: string | null } | null> {
  const afterCommit: AfterCommit = [];
  const result = await db.transaction(async (tx) => {
    const own = and(eq(events.id, eventId), eq(events.org_id, orgId), eq(events.user_id, userId), eq(events.source, 'native'));
    const [existing] = await tx.select().from(events).where(own).limit(1).for('update');
    if (!existing) return null;
    await tx.delete(meetingBriefs).where(and(eq(meetingBriefs.org_id, orgId), eq(meetingBriefs.event_id, existing.id)));
    await tellEventDeleted(tx, existing, afterCommit);
    const [deleted] = await tx.delete(events).where(own).returning({ id: events.id, title: events.title });
    return deleted ?? null;
  });
  for (const effect of afterCommit) await effect();
  return result;
}
