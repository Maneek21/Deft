import { and, eq } from 'drizzle-orm';
import { events, meetingBriefs } from '@deft/db/schema';
import { db } from './db.js';
import { removeEventReminders, rescheduleEventReminders } from './event-reminders.js';
import { tellChange, tellEventDeleted, type AfterCommit } from './event-replies.js';
import { eventRepeat, lastSeriesDate, MAX_SKIPPED_DATES, seriesDateOn, type EventRow } from './event-repeat.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const ownEvent = (orgId: string, userId: string, eventId: string) =>
  and(eq(events.id, eventId), eq(events.org_id, orgId), eq(events.user_id, userId), eq(events.source, 'native'));

/** Runs `change` in a transaction, then what it leaves for after the commit. */
async function thenTell<T>(change: (tx: Tx, afterCommit: AfterCommit) => Promise<T>): Promise<T> {
  const afterCommit: AfterCommit = [];
  const result = await db.transaction((tx) => change(tx, afterCommit));
  for (const effect of afterCommit) await effect();
  return result;
}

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
  allDates: boolean,
): Promise<{ id: string; title: string | null } | 'repeats' | null> {
  return thenTell(async (tx, afterCommit) => {
    const [existing] = await tx.select().from(events).where(ownEvent(orgId, userId, eventId)).limit(1).for('update');
    if (existing && !allDates && eventRepeat(existing.metadata)) return 'repeats';
    return existing ? deleteInTx(tx, existing, afterCommit) : null;
  });
}

async function deleteInTx(tx: Tx, event: EventRow, afterCommit: AfterCommit): Promise<{ id: string; title: string | null } | null> {
  await tx.delete(meetingBriefs).where(and(eq(meetingBriefs.org_id, event.org_id), eq(meetingBriefs.event_id, event.id)));
  await removeEventReminders({ orgId: event.org_id, eventId: event.id }, tx);
  await tellEventDeleted(tx, event, afterCommit);
  const [deleted] = await tx.delete(events).where(and(eq(events.id, event.id), eq(events.org_id, event.org_id)))
    .returning({ id: events.id, title: events.title });
  return deleted ?? null;
}

/**
 * Leaves the date `date` (YYYY-MM-DD) out of a repeating event the user
 * created. The other dates and the answers stay; the event itself goes with
 * its last date. Null when the user has no such event, or it has no such date.
 */
export async function deleteOwnEventDate(
  orgId: string, userId: string, eventId: string, date: string,
): Promise<{ id: string; title: string | null } | 'too_many' | null> {
  return thenTell(async (tx, afterCommit) => {
    const [existing] = await tx.select().from(events).where(ownEvent(orgId, userId, eventId)).limit(1).for('update');
    const repeat = existing && eventRepeat(existing.metadata);
    if (!existing || !repeat || !seriesDateOn(existing, date)) return null;
    if (repeat.skipped.length >= MAX_SKIPPED_DATES) return 'too_many';
    const metadata = { ...(existing.metadata as Record<string, unknown>), repeat: { ...repeat, skipped: [...repeat.skipped, date].sort() } };
    const endless = repeat.until === null && repeat.count === null;
    if (!endless && !lastSeriesDate({ timestamp: existing.timestamp, metadata })) return deleteInTx(tx, existing, afterCommit);
    const [event] = await tx.update(events).set({ metadata }).where(and(eq(events.id, existing.id), eq(events.org_id, orgId))).returning();
    await rescheduleEventReminders({ orgId, eventId: existing.id }, tx);
    await tellChange(tx, existing, event!, afterCommit);
    return { id: existing.id, title: existing.title };
  });
}
