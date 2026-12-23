// Yes, maybe and no to a Deft event, and who is told about it.
//
// The answer is `responseStatus` on the person's own entry of the event's
// people (metadata.attendees). Everything here runs under the event row's
// lock, in the transaction that changes the event, so an edit and answers at
// the same moment keep each other, and nobody is told twice or about an event
// they were just taken off.
//
// Each person has at most one notice per event in the inbox (an attention
// item): the invitation, which becomes the new time or the cancellation. The
// organizer has one with everybody's answers.
//
// Only a Deft event is answered: not one from a subscribed calendar, not an
// accepted invitation, not one an app made. People outside the workspace,
// agents and deactivated people are told nothing.
//
// An event that repeats is answered once, for all its dates, until the last of
// them is over. A notice about it says how it repeats and shows its next date.
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, like, sql } from 'drizzle-orm';
import { attentionEvents, attentionItems, events, nativeCreateRequests, orgMembers, orgs, users } from '@deft/db/schema';
import { emitToUser } from '../socket.js';
import { emitAttention, upsertAttentionItem } from './attention.js';
import { DEFT_EVENT_FIELD_NAMES } from './calendar-event-visibility.js';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db } from './db.js';
import { knownToOrganizerSql, onEventSql } from './event-people.js';
import { eventRepeat, lastSeriesDate, nextOrLastDate } from './event-repeat.js';
import { meetingPlaces, type MeetingPlace } from './meeting-link.js';
import { calendarDayInZone, isValidTimezone } from './task-dates.js';

type Tx = CoreDatabaseTransaction;
type Event = typeof events.$inferSelect;
type Item = typeof attentionItems.$inferSelect;
type Attendee = { email?: string; displayName?: string; name?: string; responseStatus?: string };
type Person = { id: string; email: string; guest: boolean; timezone: string | null; told: boolean };
type Notice = 'invite' | 'new_time' | 'cancelled' | 'replies';

/** Run in order once the transaction has committed: live updates and browser alerts. */
export type AfterCommit = Array<() => Promise<void>>;

export const EVENT_ANSWERS = ['accepted', 'tentative', 'declined'] as const;
export type EventAnswer = (typeof EVENT_ANSWERS)[number];
/** The words of the event's own list of people (apps/web/src/lib/meeting-notes.ts). */
const ANSWER_LABEL: Record<EventAnswer, string> = { accepted: 'Going', tentative: 'Maybe', declined: 'Declined' };
const TITLE: Record<Notice, string> = { invite: 'Invitation', new_time: 'New time', cancelled: 'Cancelled', replies: 'Replies' };

const APP_CREATED = 'app-native:calendar.events.create.v1';
const emailKey = (email: unknown) => (typeof email === 'string' ? email.trim().toLowerCase() : '');
const objectOf = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});
const answerOf = (value: unknown): EventAnswer | null => (EVENT_ANSWERS as readonly unknown[]).includes(value) ? value as EventAnswer : null;
const inviteKey = (eventId: string) => `event-invite:${eventId}`;
const repliesKey = (eventId: string) => `event-replies:${eventId}`;

function attendeesOf(event: Pick<Event, 'metadata'>): Attendee[] {
  const list = objectOf(event.metadata).attendees;
  return Array.isArray(list) ? list.filter((entry) => entry && typeof entry === 'object') : [];
}

function timesOf(event: Pick<Event, 'metadata' | 'timestamp'>) {
  const metadata = objectOf(event.metadata);
  const read = (value: unknown, otherwise: Date) => {
    const date = typeof value === 'string' ? new Date(value) : otherwise;
    return Number.isNaN(date.getTime()) ? otherwise : date;
  };
  const start = read(metadata.start, event.timestamp);
  return { start, end: read(metadata.end, start), allDay: metadata.allDay === true };
}

/** When the event is over, a repeating one with its last date; null for one that repeats without an end. */
function endOf(event: Pick<Event, 'metadata' | 'timestamp'>): Date | null {
  const repeat = eventRepeat(event.metadata);
  if (repeat && repeat.until === null && repeat.count === null) return null;
  const last = repeat && lastSeriesDate(event);
  return last ? last.end ?? last.start : timesOf(event).end;
}

const isOver = (event: Pick<Event, 'metadata' | 'timestamp'>) => (endOf(event)?.getTime() ?? Infinity) <= Date.now();

/** What a notice shows of the event's times: a repeating event's next date, or its last. */
function shownTimes(event: Pick<Event, 'metadata' | 'timestamp'>) {
  const times = timesOf(event), date = nextOrLastDate(event);
  return date ? { ...times, start: date.start, end: date.end ?? date.start } : times;
}

/** How the event repeats, without the dates left out. */
const rhythmOf = (event: Pick<Event, 'metadata'>) => {
  const repeat = eventRepeat(event.metadata);
  return repeat && [repeat.frequency, repeat.until, repeat.count].join();
};
/** The form gives whole minutes: seconds alone are not a new time. */
const minute = (date: Date) => Math.floor(date.getTime() / 60_000);

/** An event made in Deft and not cancelled: its metadata holds only what Deft writes (calendar-event-visibility.ts). */
function isDeftEvent(event: Pick<Event, 'source' | 'event_type' | 'metadata'>): boolean {
  const metadata = objectOf(event.metadata);
  return event.source === 'native' && event.event_type === 'calendar_event' && !['canceled', 'cancelled'].includes(String(metadata.status))
    && Object.keys(metadata).every((name) => (DEFT_EVENT_FIELD_NAMES as readonly string[]).includes(name));
}

/** Of these events, those an app made (app-native-calendar-executor.ts). */
async function madeByApps(executor: Pick<typeof db, 'select'>, orgId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await executor.select({ id: nativeCreateRequests.resource_id }).from(nativeCreateRequests).where(and(
    eq(nativeCreateRequests.org_id, orgId), eq(nativeCreateRequests.operation, APP_CREATED), inArray(nativeCreateRequests.resource_id, ids)));
  return new Set(rows.map((row) => row.id));
}

const isAnswered = async (tx: Tx, event: Event) => isDeftEvent(event) && !(await madeByApps(tx, event.org_id, [event.id])).has(event.id);

/** Each address once, as it was first written. */
export function onePerAddress<T extends { email?: string }>(list: readonly T[]): T[] {
  const seen = new Set<string>();
  return list.filter((entry) => {
    const key = emailKey(entry.email);
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The new list of people with the answers already given: matched by address,
 * never read from the request. An organizer on their own list is going.
 */
export function keepAnswers(event: Event, next: Array<{ email: string; displayName: string }>, organizerEmail: string | null): Attendee[] {
  const given = new Map(attendeesOf(event).filter((entry) => typeof entry.responseStatus === 'string')
    .map((entry) => [emailKey(entry.email), entry.responseStatus!]));
  const organizer = isDeftEvent(event) ? emailKey(organizerEmail) : '';
  return next.map((entry) => {
    const key = emailKey(entry.email);
    const responseStatus = key && key === organizer ? 'accepted' : given.get(key);
    return responseStatus ? { ...entry, responseStatus } : entry;
  });
}

/** The active people of the workspace on the event, but its organizer. `told`: they want calendar notices, and a guest who organizes shares a room with them. */
async function peopleOn(tx: Tx, event: Event): Promise<Person[]> {
  const emails = [...new Set(attendeesOf(event).map((entry) => emailKey(entry.email)).filter(Boolean))];
  if (emails.length === 0 || !event.user_id) return [];
  const rows = await tx.select({
    id: users.id, email: users.email, role: orgMembers.role, timezone: users.timezone,
    told: sql<boolean>`((${users.notification_preferences}->'channels'->>'calendar') IS DISTINCT FROM 'false' AND ${knownToOrganizerSql(sql`${event.user_id}`, sql`${event.org_id}`, sql`${users.id}`)})`,
  }).from(users).innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, event.org_id), eq(orgMembers.is_active, true)))
    .where(and(inArray(sql`lower(${users.email})`, emails), eq(users.kind, 'human')));
  return rows.filter((row) => row.id !== event.user_id)
    .map((row) => ({ id: row.id, email: emailKey(row.email), guest: row.role === 'guest', timezone: row.timezone, told: row.told }));
}

async function orgZoneOf(tx: Tx, orgId: string): Promise<string> {
  const [org] = await tx.select({ timezone: orgs.timezone }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
  return isValidTimezone(org?.timezone) ? org.timezone : 'UTC';
}

/** Accounts before inbox items, in id order: the order removing a member takes them. */
async function lockAccounts(tx: Tx, ids: string[]) {
  if (ids.length > 0) await tx.select({ id: users.id }).from(users).where(inArray(users.id, ids)).orderBy(users.id).for('key share');
}

const noticesOf = (tx: Tx, event: Event) => tx.select().from(attentionItems).where(and(
  eq(attentionItems.org_id, event.org_id), eq(attentionItems.source_type, 'calendar'), eq(attentionItems.source_id, event.id),
  like(attentionItems.dedupe_key, 'event-%'))).orderBy(attentionItems.id).for('no key update');

/** What a notice says. The page writes the time again in the reader's own time zone, from `start` and `end`. */
function contentOf(event: Event, notice: Notice, reader: Pick<Person, 'guest' | 'timezone'>, orgZone: string, extra: { body?: string; reply?: EventAnswer | null } = {}) {
  const { start, end, allDay } = shownTimes(event);
  const repeats = eventRepeat(event.metadata)?.frequency;
  // 'UTC' is what a profile says before its zone is known (task-dates.ts).
  const own = reader.timezone !== 'UTC' && isValidTimezone(reader.timezone) ? reader.timezone : orgZone;
  const timeZone = allDay ? 'UTC' : own;
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone });
  const time = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone });
  const until = day.format(start) === day.format(end) ? time.format(end) : `${day.format(end)}, ${time.format(end)}`;
  return {
    title: `${TITLE[notice]}: ${event.title || 'Untitled event'}`,
    body: extra.body ?? `${day.format(start)}, ${allDay ? 'all day' : `${time.format(start)} – ${until}`}${repeats ? `, repeats ${repeats}` : ''}`,
    // A guest has no calendar entry for it, and a deleted event has no page.
    link: reader.guest || notice === 'cancelled' ? null
      : `/calendar?view=day&date=${calendarDayInZone(timeZone, 0, start)}&event=${encodeURIComponent(event.id)}`,
    metadata: {
      notice, event_title: event.title || 'Untitled event', start: start.toISOString(), end: end.toISOString(), all_day: allDay,
      // `over_at`: when its last date ends; null when it goes on without an end.
      ...(repeats ? { repeats, over_at: endOf(event)?.toISOString() ?? null } : {}),
      ...(extra.reply ? { reply: extra.reply } : {}),
    },
  };
}

async function tell(tx: Tx, event: Event, userId: string, notice: Notice, content: ReturnType<typeof contentOf>, afterCommit: AfterCommit, alert: boolean) {
  const item = await upsertAttentionItem({
    orgId: event.org_id, userId, kind: notice === 'replies' ? 'event_replies' : 'event_invite',
    lane: notice === 'invite' || notice === 'new_time' ? 'needs_you' : 'updates', priority: 'normal',
    dedupeKey: notice === 'replies' ? repliesKey(event.id) : inviteKey(event.id),
    sourceType: 'calendar', sourceId: event.id, sourceEventId: `event-notice:${event.id}:${randomUUID()}`, ...content,
  }, { deliver: alert, executor: tx, afterCommit: (effect) => afterCommit.push(effect) });
  // The notice says how things are now, so it does not count what it said before.
  if (item && item.event_count > 1) await tx.update(attentionItems).set({ event_count: 1 }).where(and(eq(attentionItems.id, item.id), eq(attentionItems.org_id, item.org_id)));
}

/** Changes what a notice says, and nothing else: it is not new again. */
async function rewrite(tx: Tx, item: Item, change: Partial<typeof attentionItems.$inferInsert>, afterCommit: AfterCommit) {
  const [updated] = await tx.update(attentionItems).set({ ...change, version: sql`${attentionItems.version} + 1`, updated_at: new Date() })
    .where(and(eq(attentionItems.id, item.id), eq(attentionItems.org_id, item.org_id))).returning();
  if (updated) afterCommit.push(() => emitAttention('attention:updated', updated));
}

async function remove(tx: Tx, item: Item, afterCommit: AfterCommit) {
  await tx.delete(attentionItems).where(and(eq(attentionItems.id, item.id), eq(attentionItems.org_id, item.org_id)));
  // Ids only: the open list reads itself again.
  afterCommit.push(async () => { emitToUser(item.org_id, item.user_id, 'attention:updated', { id: item.id, lane: item.lane }); });
}

/** "Going: Mia, Noah. Declined: Gus", in the order of the list; null while nobody has answered. */
function answersText(event: Event, organizerEmail: string): string | null {
  const parts = EVENT_ANSWERS.flatMap((answer) => {
    const names = onePerAddress(attendeesOf(event)).filter((entry) => entry.responseStatus === answer && emailKey(entry.email) !== organizerEmail)
      .map((entry) => entry.displayName?.trim() || entry.name?.trim() || entry.email || '');
    return names.length > 0 ? [`${ANSWER_LABEL[answer]}: ${names.join(', ')}`] : [];
  });
  return parts.length > 0 ? parts.join('. ') : null;
}

async function organizerOf(tx: Tx, event: Event) {
  if (!event.user_id) return null;
  const [row] = await tx.select({
    id: users.id, email: users.email, role: orgMembers.role, timezone: users.timezone,
    told: sql<boolean>`(${users.notification_preferences}->'channels'->>'calendar') IS DISTINCT FROM 'false'`,
  }).from(users).innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, event.org_id), eq(orgMembers.is_active, true)))
    .where(and(eq(users.id, event.user_id), eq(users.kind, 'human'))).limit(1);
  // Their own event: they see it on the calendar, guest or not.
  return row ? { ...row, email: emailKey(row.email), guest: false } : null;
}

/** A new event: everybody on it is asked. Answers the event as stored, with its organizer going. */
export async function tellNewEvent(tx: Tx, event: Event, afterCommit: AfterCommit): Promise<Event> {
  let stored = event;
  const organizer = await organizerOf(tx, event);
  if (organizer && attendeesOf(event).some((entry) => emailKey(entry.email) === organizer.email)) {
    const attendees = keepAnswers(event, attendeesOf(event) as Array<{ email: string; displayName: string }>, organizer.email);
    const [updated] = await tx.update(events).set({ metadata: { ...objectOf(event.metadata), attendees } })
      .where(and(eq(events.id, event.id), eq(events.org_id, event.org_id))).returning();
    stored = updated ?? event;
  }
  await tellChange(tx, null, stored, afterCommit);
  return stored;
}

/** After a change to an event under its lock, with its reminders planned: the people on it are told what they need to know. */
export async function tellChange(tx: Tx, before: Event | null, event: Event, afterCommit: AfterCommit) {
  if (!(await isAnswered(tx, event))) return;
  const [was, now] = [before && timesOf(before), timesOf(event)];
  const newTime = was !== null && (minute(was.start) !== minute(now.start) || minute(was.end) !== minute(now.end) || was.allDay !== now.allDay
    || rhythmOf(before!) !== rhythmOf(event));
  const already = new Set(before ? attendeesOf(before).map((entry) => emailKey(entry.email)) : []);
  const listed = new Set(attendeesOf(event).map((entry) => emailKey(entry.email)));
  const changedPeople = before !== null && [...already].some((email) => !listed.has(email));
  // Also when the date a notice shows was left out of a repeating event.
  const newWords = before !== null && (newTime || before.title !== event.title || shownTimes(before).start.getTime() !== shownTimes(event).start.getTime());
  const over = isOver(event);
  const added = [...listed].some((email) => !already.has(email));
  if (!changedPeople && !newWords && (over || !added)) return;

  const people = await peopleOn(tx, event);
  const asked = over ? [] : people.filter((person) => person.told && (newTime || !already.has(person.email)));
  const organizer = await organizerOf(tx, event);
  await lockAccounts(tx, [...asked.map((person) => person.id), ...(organizer ? [organizer.id] : [])]);
  const notices = before ? await noticesOf(tx, event) : [];
  const invited = new Set(notices.filter((item) => item.dedupe_key === inviteKey(event.id)).map((item) => item.user_id));
  const orgZone = await orgZoneOf(tx, event.org_id);
  const answers = new Map(attendeesOf(event).map((entry) => [emailKey(entry.email), answerOf(entry.responseStatus)]));
  const askedIds = new Set(asked.map((person) => person.id));

  for (const item of notices) {
    if (item.dedupe_key === repliesKey(event.id)) {
      const body = organizer && answersText(event, organizer.email);
      if (!organizer || !body) await remove(tx, item, afterCommit);
      else if (newWords || body !== item.body) await rewrite(tx, item, contentOf(event, 'replies', organizer, orgZone, { body }), afterCommit);
      continue;
    }
    const person = people.find((one) => one.id === item.user_id);
    if (!person) await remove(tx, item, afterCommit);
    else if (newWords && !askedIds.has(person.id)) {
      const notice = objectOf(item.metadata).notice === 'new_time' ? 'new_time' : 'invite';
      await rewrite(tx, item, contentOf(event, notice, person, orgZone, { reply: answers.get(person.email) }), afterCommit);
    }
  }
  for (const person of asked) {
    // A new time is news only to somebody who knew of the event: they were told, or they answered in the calendar.
    const reply = answers.get(person.email);
    const notice = already.has(person.email) && (invited.has(person.id) || reply) ? 'new_time' : 'invite';
    await tell(tx, event, person.id, notice, contentOf(event, notice, person, orgZone, { reply }), afterCommit, true);
  }
}

/** Call before the event is deleted, under its lock. Everybody who had not said no is told, unless it is over; every other notice about it goes. */
export async function tellEventDeleted(tx: Tx, event: Event, afterCommit: AfterCommit) {
  const people = !isOver(event) && await isAnswered(tx, event) ? await peopleOn(tx, event) : [];
  const no = new Set(attendeesOf(event).filter((entry) => entry.responseStatus === 'declined').map((entry) => emailKey(entry.email)));
  const told = people.filter((person) => person.told && !no.has(person.email));
  await lockAccounts(tx, told.map((person) => person.id));
  const toldIds = new Set(told.map((person) => person.id));
  for (const item of await noticesOf(tx, event)) {
    if (item.dedupe_key !== inviteKey(event.id) || !toldIds.has(item.user_id)) await remove(tx, item, afterCommit);
  }
  const orgZone = told.length > 0 ? await orgZoneOf(tx, event.org_id) : 'UTC';
  for (const person of told) await tell(tx, event, person.id, 'cancelled', contentOf(event, 'cancelled', person, orgZone), afterCommit, true);
}

type ReplyOutcome = { ok: true; response: EventAnswer } | { ok: false; status: 404 | 409; error: string; code: string };
const NOT_ON_IT: ReplyOutcome = { ok: false, status: 404, error: 'Event not found, or you are not on it', code: 'NOT_FOUND' };

/** A person's own answer to an event they are on. */
export async function replyToEvent(caller: { orgId: string; userId: string }, eventId: string, response: EventAnswer): Promise<ReplyOutcome> {
  const afterCommit: AfterCommit = [];
  const outcome = await db.transaction(async (tx): Promise<ReplyOutcome> => {
    const [event] = await tx.select().from(events).where(and(eq(events.id, eventId), eq(events.org_id, caller.orgId))).limit(1).for('update');
    if (!event || !isDeftEvent(event)) return NOT_ON_IT;
    const [me] = await tx.select({ email: users.email, known: knownToOrganizerSql(sql`${event.user_id}`, sql`${event.org_id}`, sql`${users.id}`).mapWith(Boolean) }).from(users)
      .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, caller.orgId), eq(orgMembers.is_active, true)))
      .where(and(eq(users.id, caller.userId), eq(users.kind, 'human'))).limit(1);
    if (!me) return NOT_ON_IT;
    if (event.user_id === caller.userId) return { ok: false, status: 409, error: 'You organize this event', code: 'ORGANIZER' };
    const mine = emailKey(me.email);
    const attendees = attendeesOf(event);
    const before = attendees.find((entry) => emailKey(entry.email) === mine);
    if (!mine || !before || !me.known) return NOT_ON_IT;
    if ((await madeByApps(tx, event.org_id, [event.id])).has(event.id)) {
      return { ok: false, status: 409, error: 'This event can’t be answered here', code: 'CANNOT_REPLY' };
    }
    if (isOver(event)) return { ok: false, status: 409, error: 'This event is over', code: 'EVENT_PAST' };

    const changed = before.responseStatus !== response;
    let stored = event;
    if (changed) {
      [stored = event] = await tx.update(events).set({ metadata: {
        ...objectOf(event.metadata), attendees: attendees.map((entry) => (emailKey(entry.email) === mine ? { ...entry, responseStatus: response } : entry)),
      } }).where(and(eq(events.id, event.id), eq(events.org_id, event.org_id))).returning();
    }
    const organizer = await organizerOf(tx, stored);
    await lockAccounts(tx, [caller.userId, ...(organizer ? [organizer.id] : [])]);
    const notices = await noticesOf(tx, stored);

    const asked = notices.find((item) => item.user_id === caller.userId && item.dedupe_key === inviteKey(event.id));
    if (asked) {
      const at = new Date();
      await rewrite(tx, asked, {
        state: 'resolved', resolution: 'replied', resolved_at: at, seen_at: asked.seen_at ?? at, snoozed_until: null,
        metadata: { ...objectOf(asked.metadata), reply: response },
      }, afterCommit);
      if (asked.state !== 'resolved') {
        await tx.insert(attentionEvents).values({ org_id: asked.org_id, attention_item_id: asked.id, user_id: caller.userId, event_type: 'resolved',
          source_event_id: `transition:${asked.id}:${asked.version + 1}:resolved:${at.getTime()}`, actor_user_id: caller.userId, payload: { resolution: 'replied' } });
      }
    }
    const body = changed && organizer?.told ? answersText(stored, organizer.email) : null;
    if (organizer && body) {
      // The browser alert is for the first answer; the notice then follows the others.
      const first = !notices.some((item) => item.dedupe_key === repliesKey(event.id));
      await tell(tx, stored, organizer.id, 'replies', contentOf(stored, 'replies', organizer, await orgZoneOf(tx, event.org_id), { body }), afterCommit, first);
    }
    return { ok: true, response };
  });
  for (const effect of afterCommit) await effect();
  return outcome;
}

type CalendarEntry = Pick<Event, 'id' | 'source' | 'event_type' | 'metadata' | 'timestamp'> & { viewer_is_owner: boolean; series?: { start: string; end: string | null } };
/** An entry of the calendar with the times the event is stored with, which for a date of a repeating event are its first date's. */
const asStored = (entry: CalendarEntry): CalendarEntry => (entry.series
  ? { ...entry, timestamp: new Date(entry.series.start), metadata: { ...objectOf(entry.metadata), start: entry.series.start, end: entry.series.end } } : entry);

/**
 * Of the calendar's events, those `caller` is on and can answer now. The
 * events were read with the calendar's own rule; each date of a repeating
 * event is an entry, and all of them have the one answer.
 */
export async function eventsToAnswer(caller: { orgId: string; userId: string }, rows: readonly CalendarEntry[]): Promise<Set<string>> {
  const others = [...new Map(rows.map((row) => [row.id, row])).values()]
    .filter((row) => row.viewer_is_owner === false && isDeftEvent(row) && !isOver(asStored(row)));
  if (others.length === 0) return new Set();
  const on = (await db.select({ id: events.id }).from(events).where(and(
    eq(events.org_id, caller.orgId), inArray(events.id, others.map((row) => row.id)), onEventSql('events', caller.userId),
    sql`(SELECT caller.kind = 'human' FROM users caller WHERE caller.id = ${caller.userId})`))).map((row) => row.id);
  const apps = await madeByApps(db, caller.orgId, on);
  return new Set(on.filter((id) => !apps.has(id)));
}

/**
 * For a guest's own notices about events: the way into each meeting, by the
 * notice's id. A guest does not see the calendar, so this is the only one they
 * have. Read when the notice is read and never stored in it: only while the
 * event is there, is not over and has this guest on it, and only a web address
 * or a channel the guest is in.
 */
export async function guestMeetings(
  reader: { orgId: string; userId: string }, items: ReadonlyArray<Pick<Item, 'id' | 'kind' | 'source_type' | 'source_id'>>,
): Promise<Map<string, MeetingPlace>> {
  const notices = items.filter((item) => item.source_type === 'calendar' && item.kind === 'event_invite');
  if (notices.length === 0) return new Map();
  const rows = await db.select({ id: events.id, source: events.source, event_type: events.event_type, metadata: events.metadata, timestamp: events.timestamp })
    .from(events)
    .innerJoin(orgMembers, and(eq(orgMembers.org_id, events.org_id), eq(orgMembers.user_id, reader.userId), eq(orgMembers.is_active, true), eq(orgMembers.role, 'guest')))
    .where(and(eq(events.org_id, reader.orgId), inArray(events.id, [...new Set(notices.map((item) => item.source_id))]), onEventSql('events', reader.userId)));
  const places = await meetingPlaces(reader, rows.filter((row) => isDeftEvent(row) && !isOver(row)));
  return new Map(notices.flatMap((item) => {
    const place = places.get(item.source_id);
    return place ? [[item.id, place] as const] : [];
  }));
}
