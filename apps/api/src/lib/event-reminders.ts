// Each person's own reminder on an event (upgrade 0.3.0-preview.172.15).
//
// Everyone who sees an event can be reminded of it, before each of its dates.
// The setting is one row per person and event; the row also says when the next
// reminder is, and one queue job waits for it (workers/handlers/
// event-reminder-fire.ts). When that one is sent the next takes its place, so
// a series never has more than one waiting. A change to an event works the
// next ones out again (rescheduleEventReminders), and a person who no longer
// sees the event loses theirs. An all-day event starts at the person's own
// midnight, so a change of time zone moves its reminders too
// (reschedulePersonZone, rescheduleWorkspaceZone). Before one is sent, the
// event, its date and who sees it are read again. No text of the event is kept
// here.
import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { events, icsSubscriptions, orgMembers, users } from '@deft/db/schema';
import { eventReminders, type EventReminderRow } from '@deft/db/event-reminders';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db } from './db.js';
import { liveHumanCalendarEventCondition } from './calendar-event-visibility.js';
import { eventRepeat, isDateOnly, LATEST, lengthOf, seriesDates, type EventRow } from './event-repeat.js';
import { instantOf } from './ics-series.js';
import { enqueue, enqueueOrRearmFailed, QUEUE_NAMES } from './queues.js';
import { dateOnlyLastsPastSql, eventEndSql, isValidTimezone, lastsPastSql, resolveViewerTimezone } from './task-dates.js';
import { assertScheduleRoom } from './workspace-limits.js';

type Tx = CoreDatabaseTransaction;
type Person = { orgId: string; userId: string };

export const EVENT_REMINDER_JOB = 'event-reminder-fire';
export const EVENT_REMINDER_ZONE_JOB = 'event-reminder-zone';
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

/** An imported event that carries a repeat rule of its own, which only its importer reads. */
const repeatsElsewhere = (metadata: unknown): boolean => Object.values((metadata ?? {}) as Record<string, any>)
  .some((value) => typeof value?.rrule === 'string' || typeof value?.event?.rrule === 'string');

/** An event that is still on and that Deft has the dates of, so that it can have a reminder. */
const canRemind = (event: Pick<EventRow, 'metadata'>): boolean =>
  (event.metadata as Record<string, unknown> | null)?.status !== 'canceled' && !repeatsElsewhere(event.metadata);

/**
 * One date of an event as a person sees it. `stored` is its start in the event,
 * which for an all-day event is that day at midnight UTC; `start` is the
 * moment it starts for them, for an all-day event their own midnight.
 */
export type ReminderDate = { event: EventRow; stored: Date; start: Date; allDay: boolean; timezone: string };

/**
 * The first date of the reminder's event that starts after `after`, of those
 * stored at `since` or later. Null when there is none, 'gone' when the event
 * is deleted, cancelled, repeats by a rule Deft does not read, or is not
 * theirs to see. With `over`, a date that has ended, it is the first one that
 * starts later than that and has not ended at `after`: it can be on already.
 */
async function nextDate(tx: Tx, reminder: EventReminderRow, after: Date, since = new Date(0), over?: ReminderDate): Promise<ReminderDate | 'gone' | null> {
  const seen = and(liveHumanCalendarEventCondition(reminder.org_id, reminder.user_id), eq(events.event_type, 'calendar_event'));
  const timezone = await resolveViewerTimezone({ userId: reminder.user_id, orgId: reminder.org_id, reader: tx });
  const found = (event: EventRow, stored = event.timestamp): ReminderDate => {
    const allDay = isDateOnly({ timestamp: stored, metadata: event.metadata });
    return { event, stored, start: allDay ? new Date(instantOf(stored.getTime(), timezone)) : stored, allDay, timezone };
  };
  const first = (dates: ReminderDate[]) => dates
    .filter((date) => over ? date.start > over.start && reminderEnd(date) > after.getTime() : date.start > after && date.stored >= since)
    .sort((a, b) => a.start.getTime() - b.start.getTime())[0] ?? null;
  const length = over ? reminderEnd(over) - over.start.getTime() : 0;
  const from = new Date(Math.max(after.getTime() - length - ZONE_ROOM, since.getTime()));

  if (reminder.event_id === null) {
    // Each date of a subscribed calendar's event is a row of its own.
    const ofEvent = and(seen, eq(events.source, 'ics'), sql`starts_with(${events.external_id}, ${`${reminder.ics_subscription_id}:`})`,
      sql`${events.metadata}->>'ics_uid' = ${reminder.ics_uid}`);
    const allDay = sql`(${events.metadata}->>'all_day' = 'true')`;
    // Each row has a length of its own. Those with times are asked for as `first` takes them, so that each of the five counts.
    const wanted = !over ? and(gte(events.timestamp, from), or(gt(events.timestamp, after), allDay))
      : and(gte(events.timestamp, new Date(over.stored.getTime() - ZONE_ROOM)), or(gt(events.timestamp, over.start), allDay), or(gt(events.timestamp, after), lastsPastSql(after),
        and(sql`coalesce(${eventEndSql}, ${events.timestamp}) <= ${events.timestamp}`, gt(events.timestamp, new Date(after.getTime() - 60 * MINUTE))),
        and(allDay, or(gt(events.timestamp, new Date(after.getTime() - DAY - ZONE_ROOM)),
          dateOnlyLastsPastSql(new Date(after.getTime() - ZONE_ROOM).toISOString().slice(0, 10))))));
    const rows = await tx.select().from(events).where(and(ofEvent, wanted)).orderBy(asc(events.timestamp)).limit(5);
    const next = first(rows.map((row) => found(row)));
    if (next) return next;
    return (await tx.select({ id: events.id }).from(events).where(ofEvent).limit(1)).length > 0 ? null : 'gone';
  }

  const [event] = await tx.select().from(events).where(and(eq(events.id, reminder.event_id), seen)).limit(1);
  if (!event || !canRemind(event)) return 'gone';
  if (eventRepeat(event.metadata)) return first(seriesDates(event, from, LATEST, 5 + Math.ceil(ZONE_ROOM / DAY)).map((day) => found(event, day.start)));
  return first([found(event)]);
}

/** The end belongs to this occurrence. For an all-day event the next midnight can be 23 or 25 hours away.
 * An event without an end counts as an hour, or a reminder for the moment it starts would never come. */
function reminderEnd(date: ReminderDate): number {
  const length = lengthOf(date.event) ?? 0;
  return date.allDay
    ? instantOf(date.stored.getTime() + Math.max(DAY, length), date.timezone)
    : date.start.getTime() + (length > 0 ? length : 60 * MINUTE);
}

/** The date a reminder waits for, or null when the event no longer has it. */
async function dueDate(tx: Tx, reminder: EventReminderRow): Promise<ReminderDate | null> {
  if (!reminder.event_start) return null;
  const date = await nextDate(tx, reminder, new Date(reminder.event_start.getTime() - ZONE_ROOM), reminder.event_start);
  return date !== null && date !== 'gone' && date.stored.getTime() === reminder.event_start.getTime() ? date : null;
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

/** Has a held row wait for `date`, or for none, with its job. A plan that is the same writes nothing. */
async function plan(tx: Tx, reminder: EventReminderRow, date: ReminderDate | null): Promise<EventReminderRow> {
  // One whose time has passed meanwhile is due at once.
  const remindAt = date && new Date(Math.max(date.start.getTime() - reminder.minutes_before * MINUTE, Date.now()));
  const eventStart = date && date.stored;
  const sameTime = reminder.remind_at?.getTime() === remindAt?.getTime();
  if (sameTime && reminder.event_start?.getTime() === eventStart?.getTime()) return reminder;
  if (!sameTime) await dropJob(tx, reminder);
  const [planned] = await tx.update(eventReminders).set({ remind_at: remindAt, event_start: eventStart })
    .where(and(eq(eventReminders.id, reminder.id), eq(eventReminders.org_id, reminder.org_id))).returning();
  await queueReminder(planned!, tx);
  return planned!;
}

/**
 * Sets the next reminder of a held row: the first that is still to come, for a
 * date after `after`. Removes the row when its event is gone. Returns the row
 * as it is now, or null.
 */
async function planNext(tx: Tx, reminder: EventReminderRow, after?: Date): Promise<EventReminderRow | null> {
  const next = await nextDate(tx, reminder, new Date(Date.now() + reminder.minutes_before * MINUTE), after && new Date(after.getTime() + 1));
  if (next !== 'gone') return plan(tx, reminder, next);
  await remove(tx, reminder);
  return null;
}

/** `icsUids`: of a subscribed calendar, the events that changed. */
type ReminderSource = { orgId: string } & ({ eventId: string } | { icsSubscriptionId: string; icsUids: string[] });

const heldReminders = (of: ReminderSource, tx: Tx): Promise<EventReminderRow[]> => tx.select().from(eventReminders)
  .where(and(eq(eventReminders.org_id, of.orgId), 'eventId' in of ? eq(eventReminders.event_id, of.eventId)
    : and(isNull(eventReminders.event_id), eq(eventReminders.ics_subscription_id, of.icsSubscriptionId),
      // One parameter, however many events a calendar has.
      sql`${eventReminders.ics_uid} IN (SELECT jsonb_array_elements_text(${JSON.stringify(of.icsUids)}::jsonb))`)))
  .orderBy(asc(eventReminders.id)).for('update');

/** Works the next reminders out again after an event changed or lost a date, or events of a subscribed calendar did, in the change's transaction. */
export async function rescheduleEventReminders(of: ReminderSource, tx: Tx): Promise<void> {
  for (const row of await heldReminders(of, tx)) {
    // One that is due and not sent yet stays while its date is there.
    if (!row.remind_at || row.remind_at.getTime() > Date.now() || !await dueDate(tx, row)) await planNext(tx, row);
  }
}

/** Waiting reminders that can be on an all-day event, whose start is stored as midnight UTC. */
const onDaysSql = sql`(${isNotNull(eventReminders.remind_at)} AND ${eventReminders.event_start}::time = '00:00')`;

/** Moves the reminders of held rows to the same day in the person's time zone as it is now. */
async function moveToZone(tx: Tx, rows: EventReminderRow[]): Promise<void> {
  for (const row of rows) {
    // One that is due is worked out when it is taken.
    if (!row.remind_at || row.remind_at.getTime() <= Date.now()) continue;
    const date = await dueDate(tx, row);
    if (date) await plan(tx, row, date); else await planNext(tx, row);
  }
}

/** After a person's time zone changed, in the change's transaction: their reminders on all-day events, in each of their workspaces. */
export async function reschedulePersonZone(userId: string, tx: Tx): Promise<void> {
  await moveToZone(tx, await tx.select().from(eventReminders).where(and(
    inArray(eventReminders.org_id, tx.select({ id: orgMembers.org_id }).from(orgMembers).where(eq(orgMembers.user_id, userId))),
    eq(eventReminders.user_id, userId), onDaysSql,
  )).orderBy(asc(eventReminders.id)).for('update'));
}

/** Queues rescheduleWorkspaceZone, to run once the change of the workspace's time zone is there. */
export const queueWorkspaceZone = (orgId: string, tx: Tx): Promise<void> =>
  enqueue(QUEUE_NAMES.SCHEDULED_JOBS, EVENT_REMINDER_ZONE_JOB, { orgId }, { orgId, executor: tx });

/** After a workspace's time zone changed: the reminders on all-day events of the people without a zone of their own, `portion` at a time. */
export async function rescheduleWorkspaceZone(orgId: string, portion = 200): Promise<void> {
  for (let last: string | undefined = ''; last !== undefined;) {
    const after: string = last;
    last = await db.transaction(async (tx) => {
      const rows = await tx.select({ reminder: eventReminders, zone: users.timezone }).from(eventReminders)
        .innerJoin(users, eq(users.id, eventReminders.user_id))
        .where(and(eq(eventReminders.org_id, orgId), onDaysSql, gt(eventReminders.id, after)))
        .orderBy(asc(eventReminders.id)).limit(portion).for('update', { of: eventReminders });
      // As resolveViewerTimezone has it: UTC means that none was chosen.
      await moveToZone(tx, rows.filter(({ zone }) => zone === 'UTC' || !isValidTimezone(zone)).map(({ reminder }) => reminder));
      return rows.length < portion ? undefined : rows.at(-1)!.reminder.id;
    });
  }
}

/** Takes the reminders on an event away before it is deleted, with their jobs. */
export async function removeEventReminders(of: { orgId: string; eventId: string }, tx: Tx): Promise<void> {
  for (const row of await heldReminders(of, tx)) await remove(tx, row);
}

export type OwnReminder = { minutes_before: number | null; next_at: Date | null };

/** The event, when the person sees it and it can have a reminder. */
async function seenEvent(reader: Pick<Tx, 'select'>, person: Person, eventId: string): Promise<EventRow | undefined> {
  const [event] = await reader.select().from(events).where(and(eq(events.id, eventId), eq(events.event_type, 'calendar_event'),
    liveHumanCalendarEventCondition(person.orgId, person.userId))).limit(1);
  return event && canRemind(event) ? event : undefined;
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
    // The event is held as it is, so a change to it comes before or after this. Of a subscribed calendar
    // the calendar is held first, as when it is read (ics-sync.ts), since a reading changes other rows too.
    const thisEvent = and(eq(events.id, eventId), eq(events.org_id, person.orgId));
    const [known] = await tx.select({ source: events.source, metadata: events.metadata }).from(events).where(thisEvent).limit(1);
    const calendar = known && feedEventOf(known);
    if (calendar) {
      await tx.select({ id: icsSubscriptions.id }).from(icsSubscriptions)
        .where(and(eq(icsSubscriptions.id, calendar.subscriptionId), eq(icsSubscriptions.org_id, person.orgId))).for('share');
    }
    await tx.select({ id: events.id }).from(events).where(thisEvent).for('share');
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
 * reminded of once. Nothing is sent for a job that a later change replaced. A
 * reminder whose date starts at another moment by now takes the event's next
 * date, and waits for it when that is later. One whose date has begun, because
 * Deft was stopped, speaks of the next date when that one's time has come too,
 * else of the date that is on. When its own is over, that is the first after it.
 */
export async function takeDueReminder<T>(
  id: string, remindAt: string, send: (tx: Tx, reminder: EventReminderRow, date: ReminderDate) => Promise<T>,
): Promise<T | null> {
  return db.transaction(async (tx) => {
    const [reminder] = await tx.select().from(eventReminders).where(eq(eventReminders.id, id)).limit(1).for('update');
    if (!reminder?.remind_at || !reminder.event_start || reminder.remind_at.toISOString() !== remindAt) return null;
    const now = new Date();
    let date = await dueDate(tx, reminder) ?? await nextDate(tx, reminder, now);
    if (date && date !== 'gone' && now >= date.start) {
      const running = now.getTime() < reminderEnd(date) ? date : await nextDate(tx, reminder, now, undefined, date);
      // When catching up on a lead-time reminder (such as one day before a daily all-day event),
      // prefer the next occurrence whose reminder is already due (or due today across a DST fallback)
      // instead of speaking of an occurrence that already began.
      const upcoming = reminder.minutes_before > 0
        ? await nextDate(tx, reminder, now, new Date(date.stored.getTime() + 1))
        : null;
      const preferUpcoming = upcoming && upcoming !== 'gone' && (
        upcoming.start.getTime() - reminder.minutes_before * MINUTE <= now.getTime()
        || (upcoming.allDay && running && running !== 'gone'
          && upcoming.stored.getTime() - reminder.minutes_before * MINUTE <= running.stored.getTime())
      );
      date = preferUpcoming ? upcoming : running;
    }
    if (!date || date === 'gone') {
      await planNext(tx, reminder);
      return null;
    }
    // Compared with the time it was planned for as well: this clock can be a little behind the queue's.
    if (date.start.getTime() - reminder.minutes_before * MINUTE > Math.max(now.getTime(), reminder.remind_at.getTime())) {
      await plan(tx, reminder, date);
      return null;
    }
    const sent = now.getTime() < reminderEnd(date) ? await send(tx, reminder, date) : null;
    await planNext(tx, reminder, date.stored);
    return sent;
  });
}

/** Every waiting reminder, for the start of the server. */
export const waitingEventReminders = (): Promise<EventReminderRow[]> =>
  db.select().from(eventReminders).where(isNotNull(eventReminders.remind_at));
