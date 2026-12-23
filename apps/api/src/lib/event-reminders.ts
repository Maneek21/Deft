// Each person's own reminder on an event (upgrade 0.3.0-preview.172.15).
//
// Everyone who sees an event can be reminded of it, before each of its dates.
// The setting is one row per person and event; the row also says when the next
// reminder is, and one queue job waits for it (workers/handlers/
// event-reminder-fire.ts). When that one is sent the next takes its place, so
// a series never has more than one waiting. A change to an event works the
// next ones out again (rescheduleEventReminders), and a person who no longer
// sees the event loses theirs. Before one is sent, the event, its date and who
// sees it are read again. No text of the event is kept here.
import { and, asc, eq, gt, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { events } from '@deft/db/schema';
import { eventReminders, type EventReminderRow } from '@deft/db/event-reminders';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db } from './db.js';
import { liveHumanCalendarEventCondition } from './calendar-event-visibility.js';
import { eventRepeat, isDateOnly, LATEST, seriesDates, type EventRow } from './event-repeat.js';
import { instantOf } from './ics-series.js';
import { enqueueOrRearmFailed, QUEUE_NAMES } from './queues.js';
import { resolveViewerTimezone } from './task-dates.js';
import { assertScheduleRoom } from './workspace-limits.js';

type Tx = CoreDatabaseTransaction;
type Person = { orgId: string; userId: string };

export const EVENT_REMINDER_JOB = 'event-reminder-fire';
/** Minutes before the start: at the start, 5, 10 or 30 minutes, an hour or a day. */
export const REMINDER_MINUTES = [0, 5, 10, 30, 60, 1440] as const;
export type ReminderMinutes = (typeof REMINDER_MINUTES)[number];

const MINUTE = 60_000;
const DAY = 86_400_000;
/** Further than any time zone is from UTC. */
const ZONE_ROOM = 15 * 60 * MINUTE;

/** The event of a subscribed calendar this row is a date of (workers/handlers/ics-sync.ts), or null. */
function feedEventOf(event: Pick<EventRow, 'source' | 'metadata'>): { subscriptionId: string; uid: string } | null {
  const { ics_subscription_id: subscriptionId, ics_uid: uid } = (event.metadata ?? {}) as Record<string, unknown>;
  return event.source === 'ics' && typeof subscriptionId === 'string' && typeof uid === 'string' ? { subscriptionId, uid } : null;
}

/** The person's reminder on `event`. */
function reminderOn(person: Person, event: Pick<EventRow, 'id' | 'source' | 'metadata'>): SQL {
  const feed = feedEventOf(event);
  return and(eq(eventReminders.org_id, person.orgId), eq(eventReminders.user_id, person.userId), feed
    ? and(eq(eventReminders.ics_subscription_id, feed.subscriptionId), eq(eventReminders.ics_uid, feed.uid))
    : eq(eventReminders.event_id, event.id))!;
}

export type ReminderDate = { event: EventRow; start: Date; allDay: boolean; timezone: string };

/**
 * The first date of the reminder's event that starts after `after`, as the
 * person sees it: an all-day event starts at their midnight. Null when there
 * is none, 'gone' when the event is deleted, cancelled or not theirs to see.
 */
async function nextDate(tx: Tx, reminder: EventReminderRow, after: Date): Promise<ReminderDate | 'gone' | null> {
  const seen = and(liveHumanCalendarEventCondition(reminder.org_id, reminder.user_id), eq(events.event_type, 'calendar_event'));
  const timezone = await resolveViewerTimezone({ userId: reminder.user_id, orgId: reminder.org_id, reader: tx });
  const found = (event: EventRow, start = event.timestamp): ReminderDate => {
    const allDay = isDateOnly({ timestamp: start, metadata: event.metadata });
    return { event, start: allDay ? new Date(instantOf(start.getTime(), timezone)) : start, allDay, timezone };
  };
  const first = (dates: ReminderDate[]) => dates.filter(({ start }) => start > after).sort((a, b) => a.start.getTime() - b.start.getTime())[0] ?? null;
  const from = new Date(after.getTime() - ZONE_ROOM);

  if (reminder.event_id === null) {
    // Each date of a subscribed calendar's event is a row of its own.
    const ofEvent = and(seen, eq(events.source, 'ics'), sql`starts_with(${events.external_id}, ${`${reminder.ics_subscription_id}:`})`,
      sql`${events.metadata}->>'ics_uid' = ${reminder.ics_uid}`);
    const allDay = sql`(${events.metadata}->>'all_day' = 'true')`;
    const rows = await tx.select().from(events)
      .where(and(ofEvent, or(gt(events.timestamp, after), and(sql`${allDay}`, gt(events.timestamp, from)))))
      .orderBy(asc(events.timestamp)).limit(5);
    if (rows.length > 0) return first(rows.map((row) => found(row)));
    return (await tx.select({ id: events.id }).from(events).where(ofEvent).limit(1)).length > 0 ? null : 'gone';
  }

  const [event] = await tx.select().from(events).where(and(eq(events.id, reminder.event_id), seen)).limit(1);
  const metadata = (event?.metadata ?? {}) as Record<string, unknown>;
  if (!event || metadata.status === 'canceled') return 'gone';
  if (eventRepeat(metadata)) return first(seriesDates(event, from, LATEST, 5 + Math.ceil(ZONE_ROOM / DAY)).map((day) => found(event, day.start)));
  return first([found(event)]);
}

/** The date a reminder waits for, or null when the event no longer has it. */
async function dueDate(tx: Tx, reminder: EventReminderRow): Promise<ReminderDate | null> {
  if (!reminder.event_start) return null;
  const date = await nextDate(tx, reminder, new Date(reminder.event_start.getTime() - 1));
  return date !== null && date !== 'gone' && date.start.getTime() === reminder.event_start.getTime() ? date : null;
}

const jobKey = (id: string, remindAt: Date): string => `event-reminder:${id}:${remindAt.getTime()}`;

/** Takes the waiting job of a reminder out of the queue. */
async function dropJob(tx: Tx, reminder: EventReminderRow): Promise<void> {
  if (!reminder.remind_at) return;
  await tx.execute(sql`DELETE FROM job_queue WHERE org_id = ${reminder.org_id} AND queue = ${QUEUE_NAMES.SCHEDULED_JOBS}
    AND name = ${EVENT_REMINDER_JOB} AND dedupe_key = ${jobKey(reminder.id, reminder.remind_at)} AND status = 'pending'`);
}

/** Queues the reminder's next job; one that is there already stays, and one that failed is tried again. */
export async function queueReminder(reminder: EventReminderRow, executor?: Tx): Promise<void> {
  if (!reminder.remind_at) return;
  await enqueueOrRearmFailed(QUEUE_NAMES.SCHEDULED_JOBS, EVENT_REMINDER_JOB,
    { eventReminderId: reminder.id, remindAt: reminder.remind_at.toISOString() },
    { delay: Math.max(0, reminder.remind_at.getTime() - Date.now()), orgId: reminder.org_id, dedupeKey: jobKey(reminder.id, reminder.remind_at), executor });
}

async function remove(tx: Tx, reminder: EventReminderRow): Promise<void> {
  await dropJob(tx, reminder);
  await tx.delete(eventReminders).where(eq(eventReminders.id, reminder.id));
}

/**
 * Sets the next reminder of a held row: the first that is still to come, for a
 * date after `after`. Removes the row when its event is gone. Returns the row
 * as it is now, or null.
 */
async function planNext(tx: Tx, reminder: EventReminderRow, after = new Date(0)): Promise<EventReminderRow | null> {
  const lead = reminder.minutes_before * MINUTE;
  const next = await nextDate(tx, reminder, new Date(Math.max(Date.now() + lead, after.getTime())));
  if (next === 'gone') {
    await remove(tx, reminder);
    return null;
  }
  const remindAt = next && new Date(next.start.getTime() - lead);
  if (reminder.remind_at?.getTime() !== remindAt?.getTime()) await dropJob(tx, reminder);
  const [planned] = await tx.update(eventReminders).set({ remind_at: remindAt, event_start: next && next.start })
    .where(eq(eventReminders.id, reminder.id)).returning();
  await queueReminder(planned!, tx);
  return planned!;
}

type ReminderSource = { orgId: string } & ({ eventId: string } | { icsSubscriptionId: string });

const heldReminders = (of: ReminderSource, tx: Tx): Promise<EventReminderRow[]> => tx.select().from(eventReminders)
  .where(and(eq(eventReminders.org_id, of.orgId), 'eventId' in of ? eq(eventReminders.event_id, of.eventId)
    : and(isNull(eventReminders.event_id), eq(eventReminders.ics_subscription_id, of.icsSubscriptionId))))
  .orderBy(asc(eventReminders.id)).for('update');

/** Works the next reminders out again after an event changed or lost a date, or a subscribed calendar was read, in the change's transaction. */
export async function rescheduleEventReminders(of: ReminderSource, tx: Tx): Promise<void> {
  for (const row of await heldReminders(of, tx)) {
    // One that is due and not sent yet stays while its date is there.
    if (!row.remind_at || row.remind_at.getTime() > Date.now() || !await dueDate(tx, row)) await planNext(tx, row);
  }
}

/** Takes the reminders on an event away before it is deleted, with their jobs. */
export async function removeEventReminders(of: { orgId: string; eventId: string }, tx: Tx): Promise<void> {
  for (const row of await heldReminders(of, tx)) await remove(tx, row);
}

export type OwnReminder = { minutes_before: number | null; next_at: Date | null };

/** An imported event that carries a repeat rule of its own, which only its importer reads. */
const repeatsElsewhere = (metadata: unknown): boolean => Object.values((metadata ?? {}) as Record<string, any>)
  .some((value) => typeof value?.rrule === 'string' || typeof value?.event?.rrule === 'string');

/** The event, when the person sees it and it can have a reminder. */
async function seenEvent(reader: Pick<Tx, 'select'>, person: Person, eventId: string): Promise<EventRow | undefined> {
  const [event] = await reader.select().from(events).where(and(eq(events.id, eventId), eq(events.event_type, 'calendar_event'),
    liveHumanCalendarEventCondition(person.orgId, person.userId))).limit(1);
  return event && !repeatsElsewhere(event.metadata) ? event : undefined;
}

/** The caller's reminder on an event; null when they do not see the event. */
export async function readEventReminder(person: Person, eventId: string): Promise<OwnReminder | null> {
  const event = await seenEvent(db, person, eventId);
  if (!event) return null;
  const [row] = await db.select().from(eventReminders).where(reminderOn(person, event)).limit(1);
  return { minutes_before: row?.minutes_before ?? null, next_at: row?.remind_at ?? null };
}

/**
 * Sets or, with null, removes the caller's reminder on an event; null when
 * they do not see it. Throws WorkspaceLimitError when the workspace has no
 * room for another waiting reminder.
 */
export async function setEventReminder(person: Person, eventId: string, minutes: ReminderMinutes | null): Promise<OwnReminder | null> {
  return db.transaction(async (tx) => {
    // The event is held as it is, so a change to it comes before or after this.
    await tx.select({ id: events.id }).from(events).where(and(eq(events.id, eventId), eq(events.org_id, person.orgId))).for('share');
    const event = await seenEvent(tx, person, eventId);
    if (!event) return null;
    const feed = feedEventOf(event);
    const own = reminderOn(person, event);
    const [existing] = await tx.select().from(eventReminders).where(own).limit(1).for('update');
    if (minutes === null) {
      if (existing) await remove(tx, existing);
      return { minutes_before: null, next_at: null };
    }
    if (existing && existing.minutes_before === minutes) return { minutes_before: minutes, next_at: existing.remind_at };
    if (!existing?.remind_at) await assertScheduleRoom(tx, person.orgId, 'reminders');
    let row = existing;
    if (existing) {
      [row] = await tx.update(eventReminders).set({ minutes_before: minutes }).where(eq(eventReminders.id, existing.id)).returning();
    } else {
      [row] = await tx.insert(eventReminders).values({
        org_id: person.orgId, user_id: person.userId, minutes_before: minutes,
        ...(feed ? { ics_subscription_id: feed.subscriptionId, ics_uid: feed.uid } : { event_id: event.id }),
      }).onConflictDoNothing().returning();
      // The same person set one at the same moment: this choice is the later one.
      if (!row) [row] = await tx.update(eventReminders).set({ minutes_before: minutes }).where(own).returning();
    }
    const planned = row ? await planNext(tx, row) : null;
    return planned && { minutes_before: minutes, next_at: planned.remind_at };
  });
}

/**
 * The reminder that is due, for its handler: `send` gets the date it is for,
 * then the next one is planned, all in one transaction, so that a date is
 * reminded of once. Nothing is sent for a job that a later change replaced, or
 * for a date that is no longer there.
 */
export async function takeDueReminder<T>(
  id: string, remindAt: string, send: (tx: Tx, reminder: EventReminderRow, date: ReminderDate) => Promise<T>,
): Promise<T | null> {
  return db.transaction(async (tx) => {
    const [reminder] = await tx.select().from(eventReminders).where(eq(eventReminders.id, id)).limit(1).for('update');
    if (!reminder?.remind_at || !reminder.event_start || reminder.remind_at.toISOString() !== remindAt) return null;
    const date = await dueDate(tx, reminder);
    const sent = date ? await send(tx, reminder, date) : null;
    await planNext(tx, reminder, date ? reminder.event_start : undefined);
    return sent;
  });
}

/** Every waiting reminder, for the start of the server. */
export const waitingEventReminders = (): Promise<EventReminderRow[]> =>
  db.select().from(eventReminders).where(isNotNull(eventReminders.remind_at));
