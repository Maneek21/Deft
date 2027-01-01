import { and, eq, isNotNull } from 'drizzle-orm';
import { events } from '@deft/db/schema';
import { documentEventLinks } from '@deft/db/documents';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db } from './db.js';
import { tellChange, type AfterCommit } from './event-replies.js';
import { isDeftMadeEvent } from './calendar-event-visibility.js';
import { eventRepeat, lastSeriesDate, movedDate, seriesDates, type EventRepeat, type EventRow, type RepeatInput } from './event-repeat.js';
import { rescheduleEventReminders } from './event-reminders.js';
import { resolveViewerTimezone } from './task-dates.js';

export type EventRefusal = { status: 400 | 404 | 409; code: string; error: string };
/** For a request that does not say that it means every date of a repeating event, as one of a page from before events could repeat. */
export const REPEATING_EVENT: EventRefusal = { status: 409, code: 'REPEATING_EVENT', error: 'This event repeats. Reload the page to change it.' };
export type EventChange = {
  set: { title?: string; body?: string | null; timestamp?: Date };
  /** The whole metadata, without `repeat`. */
  metadata: Record<string, unknown>;
  /** Left out: as it is. Null: it stops repeating. */
  repeat?: RepeatInput | null;
};

/** What is stored for a new repeat rule: its times are of the zone they were chosen in, else the person's own. */
export async function newRepeat(input: RepeatInput, person: { orgId: string; userId: string }, reader?: Pick<typeof db, 'select'>): Promise<EventRepeat> {
  const timezone = input.timezone ?? await resolveViewerTimezone({ ...person, reader });
  return { frequency: input.frequency, timezone, until: input.until ?? null, count: input.count ?? null, skipped: [] };
}

/** Why this repeating event could not be stored, or null. */
export function repeatRefusal(event: { timestamp: Date; metadata: unknown }): EventRefusal | null {
  const repeat = eventRepeat(event.metadata);
  if (!repeat || (repeat.until === null && repeat.count === null)) return null;
  const from = event.timestamp;
  if (seriesDates({ ...event, metadata: { ...(event.metadata as object), repeat: { ...repeat, skipped: [] } } }, from, new Date(from.getTime() + 1), 1).length === 0) {
    return { status: 400, code: 'INVALID_REPEAT', error: 'The last date must not be before the first' };
  }
  return lastSeriesDate(event) ? null : { status: 400, code: 'INVALID_REPEAT', error: 'No date of this event would be left' };
}

/**
 * Changes a native event its owner made, as a whole: a repeating event changes
 * on every date. The dates left out and the meeting notes of single dates move
 * along (movedDate); a skipped date before the first one is dropped and a note's
 * date that fits nowhere stays. The final series is validated before any link
 * is moved. The row is held, so two changes, and answers given meanwhile,
 * follow each other; `plan` gets the event as it is now. The people on it are
 * told what they need to know (event-replies.ts).
 */
export async function changeOwnNativeEvent(
  person: { orgId: string; userId: string }, eventId: string, plan: (existing: EventRow, tx: CoreDatabaseTransaction) => EventChange | EventRefusal | Promise<EventChange | EventRefusal>,
): Promise<{ event: EventRow } | EventRefusal> {
  const afterCommit: AfterCommit = [];
  const result = await db.transaction(async (tx) => {
    const own = and(eq(events.id, eventId), eq(events.org_id, person.orgId), eq(events.user_id, person.userId), eq(events.source, 'native'));
    const [existing] = await tx.select().from(events).where(own).limit(1).for('update');
    if (!existing) return { status: 404, code: 'NOT_FOUND', error: 'Event not found or not editable' } as const;
    const change = await plan(existing, tx);
    if ('error' in change) return change;

    const before = eventRepeat(existing.metadata);
    let repeat = change.repeat === undefined ? before : null;
    if (change.repeat) {
      if (!isDeftMadeEvent(existing)) return { status: 400, code: 'INVALID_REPEAT', error: 'An accepted invitation cannot be made to repeat' } as const;
      // The time zone and the dates left out stay with the event.
      const stored = await newRepeat({ ...change.repeat, timezone: before?.timezone ?? change.repeat.timezone }, person, tx);
      repeat = { ...stored, skipped: before?.skipped ?? [] };
    }
    const next = { timestamp: change.set.timestamp ?? existing.timestamp, metadata: repeat ? { ...change.metadata, repeat } : change.metadata };
    let move: ((date: string) => string | null) | null = null;
    if (before && repeat) {
      move = movedDate(existing, next);
      const moveSkipped = movedDate(existing, next, true);
      repeat = { ...repeat, skipped: [...new Set(repeat.skipped.flatMap((date) => moveSkipped(date) ?? []))].sort() };
      next.metadata = { ...change.metadata, repeat };
    }
    if (repeat) {
      const refusal = repeatRefusal(next);
      if (refusal) return refusal;
    }
    if (move) {
      const links = await tx.select({ id: documentEventLinks.id, date: documentEventLinks.event_date }).from(documentEventLinks)
        .where(and(eq(documentEventLinks.org_id, person.orgId), eq(documentEventLinks.event_id, existing.id), isNotNull(documentEventLinks.event_date)));
      for (const link of links) {
        const date = move(link.date!) ?? link.date!;
        if (date !== link.date) await tx.update(documentEventLinks).set({ event_date: date }).where(eq(documentEventLinks.id, link.id));
      }
    }
    const [event] = await tx.update(events).set({ ...change.set, metadata: next.metadata }).where(own).returning();
    await rescheduleEventReminders({ orgId: person.orgId, eventId: existing.id }, tx);
    await tellChange(tx, existing, event!, afterCommit);
    return { event: event! };
  });
  for (const effect of afterCommit) await effect();
  return result;
}
