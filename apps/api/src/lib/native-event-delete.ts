import { and, eq } from 'drizzle-orm';
import { events, meetingBriefs } from '@deft/db/schema';
import { db } from './db.js';
import { removeEventReminders, rescheduleEventReminders } from './event-reminders.js';
import { eventRepeat, lastSeriesDate, MAX_SKIPPED_DATES, seriesDateOn } from './event-repeat.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const ownEvent = (orgId: string, userId: string, eventId: string) =>
  and(eq(events.id, eventId), eq(events.org_id, orgId), eq(events.user_id, userId), eq(events.source, 'native'));

/**
 * Deletes a native calendar event the user created, with its meeting-prep
 * briefs (meeting_briefs.event_id references the event and does not
 * cascade, so the event alone cannot be deleted once a brief exists).
 * Returns the deleted event, or null when the user has no such native event.
 * Used by REST `DELETE /api/events/:id` and MCP `calendar_event_cancel`.
 */
export async function deleteOwnNativeEvent(
  orgId: string,
  userId: string,
  eventId: string,
  allDates: boolean,
): Promise<{ id: string; title: string | null } | 'repeats' | null> {
  return db.transaction(async (tx) => {
    const [existing] = await tx.select({ id: events.id, metadata: events.metadata }).from(events).where(ownEvent(orgId, userId, eventId)).limit(1).for('update');
    if (existing && !allDates && eventRepeat(existing.metadata)) return 'repeats';
    return existing ? deleteInTx(tx, orgId, existing.id) : null;
  });
}

async function deleteInTx(tx: Tx, orgId: string, eventId: string): Promise<{ id: string; title: string | null } | null> {
  await tx.delete(meetingBriefs).where(and(eq(meetingBriefs.org_id, orgId), eq(meetingBriefs.event_id, eventId)));
  await removeEventReminders({ orgId, eventId }, tx);
  const [deleted] = await tx.delete(events).where(and(eq(events.id, eventId), eq(events.org_id, orgId)))
    .returning({ id: events.id, title: events.title });
  return deleted ?? null;
}

/**
 * Leaves the date `date` (YYYY-MM-DD) out of a repeating event the user
 * created. The other dates stay; the event itself goes with its last date.
 * Null when the user has no such event, or it has no such date.
 */
export async function deleteOwnEventDate(
  orgId: string, userId: string, eventId: string, date: string,
): Promise<{ id: string; title: string | null } | 'too_many' | null> {
  return db.transaction(async (tx) => {
    const [existing] = await tx.select().from(events).where(ownEvent(orgId, userId, eventId)).limit(1).for('update');
    const repeat = existing && eventRepeat(existing.metadata);
    if (!existing || !repeat || !seriesDateOn(existing, date)) return null;
    if (repeat.skipped.length >= MAX_SKIPPED_DATES) return 'too_many';
    const metadata = { ...(existing.metadata as Record<string, unknown>), repeat: { ...repeat, skipped: [...repeat.skipped, date].sort() } };
    const endless = repeat.until === null && repeat.count === null;
    if (!endless && !lastSeriesDate({ timestamp: existing.timestamp, metadata })) return deleteInTx(tx, orgId, existing.id);
    await tx.update(events).set({ metadata }).where(and(eq(events.id, existing.id), eq(events.org_id, orgId)));
    await rescheduleEventReminders({ orgId, eventId: existing.id }, tx);
    return { id: existing.id, title: existing.title };
  });
}
