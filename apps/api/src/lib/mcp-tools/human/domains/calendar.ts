import { and, asc, eq, sql } from 'drizzle-orm';
import { db } from '../../../db.js';
import { events, users } from '@deft/db/schema';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { eventDistanceSql, liveHumanCalendarEventCondition } from '../../../calendar-event-visibility.js';
import { deleteOwnNativeEvent } from '../../../native-event-delete.js';
import { type HumanToolContext, requireScope, userCanSeeEvent, requireAnyScope, type HumanToolDescriptor } from '../shared.js';
import { eventsStartingInSql, eventWhen, localIso, readCalendarTime, readEventTime, timeZoneFacts, type CalendarTime } from '../../../calendar-local-time.js';
import { savedTimezone, type SavedTimezone } from '../../../task-dates.js';
import { withIdempotency } from '../idempotency.js';
import { read, write, id, limit, iso } from '../schema-helpers.js';

export async function humanEventsQuery(args: { limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireAnyScope(ctx, ['read:calendar', 'read:workspace']);
  if (scopeError) return scopeError;
  const rows = await db.execute(sql`
    SELECT * FROM (
      SELECT events.id, events.event_type, events.source, events.title, events.body, events.url, events.actor, events.timestamp, events.metadata, events.created_at
      FROM events
      WHERE ${liveHumanCalendarEventCondition(ctx.org_id, ctx.user_id)}
      ORDER BY ${eventDistanceSql}, events.created_at DESC
      LIMIT ${Math.min(Math.max(1, args.limit ?? 50), 200)}
    ) nearest
    ORDER BY nearest.timestamp DESC NULLS LAST, nearest.created_at DESC
  `);
  return textResult((rows as any).rows ?? []);
}

const callersTimezone = (ctx: HumanToolContext) => savedTimezone({ userId: ctx.user_id, orgId: ctx.org_id });

function parseRequiredDate(value: unknown, field: 'start' | 'end', zone: string, allDay: boolean): Date | ToolResult {
  if (typeof value !== 'string') return errorResult(`${field} is required as an ISO timestamp`);
  return readEventTime(value, zone, field, allDay) ?? errorResult(`${field} must be a valid ISO timestamp`);
}

async function eventsInRange(args: { from?: string; until?: string; limit?: number }, ctx: HumanToolContext, zone: SavedTimezone) {
  const exact = (ms: number): CalendarTime => ({ instant: new Date(ms), wall: null });
  const from = args.from ? readCalendarTime(args.from, zone.time_zone) : exact(Date.now() - 2 * 60 * 60 * 1000);
  const until = args.until ? readCalendarTime(args.until, zone.time_zone) : exact(Date.now() + 30 * 24 * 60 * 60 * 1000);
  if (!from || !until || until.instant <= from.instant) return null;
  const rows = await db.select().from(events)
    .where(and(liveHumanCalendarEventCondition(ctx.org_id, ctx.user_id), eq(events.event_type, 'calendar_event'), eventsStartingInSql(from, until)))
    .orderBy(asc(events.timestamp))
    .limit(Math.min(Math.max(1, args.limit ?? 100), 200));
  return { from: from.instant, until: until.instant, rows: rows.map((row) => ({ ...row, when: eventWhen(row, zone) })) };
}

const invalidRange = () => errorResult('from/until must be a valid increasing ISO range');

export async function humanCalendarList(args: { from?: string; until?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:calendar');
  if (scopeError) return scopeError;
  const found = await eventsInRange(args, ctx, await callersTimezone(ctx));
  return found ? textResult(found.rows) : invalidRange();
}

export async function humanCalendarGet(args: { event_id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:calendar');
  if (scopeError) return scopeError;
  if (!args.event_id || !(await userCanSeeEvent(ctx, args.event_id))) return errorResult('Event not found or not visible');
  const [row] = await db.select().from(events).where(eq(events.id, args.event_id)).limit(1);
  return textResult({ ...row, when: row && eventWhen(row, await callersTimezone(ctx)) });
}

export async function humanCalendarAvailability(args: { from?: string; until?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:calendar');
  if (scopeError) return scopeError;
  const zone = await callersTimezone(ctx);
  const found = await eventsInRange({ from: args.from, until: args.until, limit: 200 }, ctx, zone);
  if (!found) return invalidRange();
  return textResult({
    from: args.from ?? null, until: args.until ?? null,
    range: { from: localIso(found.from, zone.time_zone), until: localIso(found.until, zone.time_zone), ...timeZoneFacts(zone) },
    busy: found.rows.map((row) => {
      const metadata = row.metadata as { start?: unknown; end?: unknown } | null;
      return { event_id: row.id, title: row.title, when: row.when, start: metadata?.start ?? row.timestamp, end: metadata?.end ?? row.timestamp, source: row.source };
    }),
  });
}

export async function humanCalendarEventCreate(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:calendar');
  if (scopeError) return scopeError;
  return withIdempotency('calendar_event_create', args, ctx, async () => {
    if (typeof args.title !== 'string' || !args.title.trim()) return errorResult('title is required');
    const zone = await callersTimezone(ctx);
    const allDay = args.all_day === true;
    const start = parseRequiredDate(args.start, 'start', zone.time_zone, allDay); if (!(start instanceof Date)) return start;
    const end = parseRequiredDate(args.end, 'end', zone.time_zone, allDay); if (!(end instanceof Date)) return end;
    if (end <= start) return errorResult('end must be after start');
    const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, ctx.user_id)).limit(1);
    const [created] = await db.insert(events).values({ org_id: ctx.org_id, source: 'native', event_type: 'calendar_event', title: args.title.trim(), body: typeof args.description === 'string' ? args.description : null, actor: user?.email ?? null, timestamp: start, metadata: { start: start.toISOString(), end: end.toISOString(), location: typeof args.location === 'string' ? args.location : null, attendees: [], status: 'confirmed', allDay }, user_id: ctx.user_id }).returning();
    return textResult({ created: true, when: eventWhen(created!, zone), invitations: NO_INVITATIONS, event: created, url: `/calendar?event=${created!.id}` });
  });
}

export async function humanCalendarEventUpdate(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:calendar');
  if (scopeError) return scopeError;
  if (typeof args.event_id !== 'string') return errorResult('event_id is required');
  return withIdempotency('calendar_event_update', args, ctx, async () => {
    const [current] = await db.select().from(events).where(and(eq(events.id, args.event_id as string), eq(events.org_id, ctx.org_id), eq(events.user_id, ctx.user_id), eq(events.source, 'native'))).limit(1);
    if (!current) return errorResult('Native event not found or not editable');
    const metadata = { ...(current.metadata as Record<string, unknown>) };
    const updates: Record<string, unknown> = {};
    const zone = await callersTimezone(ctx);
    const allDay = metadata.allDay === true || metadata.all_day === true;
    if (typeof args.title === 'string' && args.title.trim()) updates.title = args.title.trim();
    if (args.description !== undefined) updates.body = typeof args.description === 'string' ? args.description : null;
    if (args.start !== undefined) { const start = parseRequiredDate(args.start, 'start', zone.time_zone, allDay); if (!(start instanceof Date)) return start; updates.timestamp = start; metadata.start = start.toISOString(); }
    if (args.end !== undefined) { const end = parseRequiredDate(args.end, 'end', zone.time_zone, allDay); if (!(end instanceof Date)) return end; metadata.end = end.toISOString(); }
    if (args.location !== undefined) metadata.location = typeof args.location === 'string' ? args.location : null;
    const startValue = new Date(String(metadata.start ?? current.timestamp)); const endValue = new Date(String(metadata.end ?? current.timestamp));
    if (!Number.isNaN(endValue.getTime()) && endValue <= startValue) return errorResult('end must be after start');
    updates.metadata = metadata;
    const [updated] = await db.update(events).set(updates).where(eq(events.id, current.id)).returning();
    return textResult({ updated: true, when: eventWhen(updated!, zone), invitations: NO_INVITATIONS, event: updated, url: `/calendar?event=${updated!.id}` });
  });
}

export async function humanCalendarEventCancel(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:calendar');
  if (scopeError) return scopeError;
  if (typeof args.event_id !== 'string') return errorResult('event_id is required');
  return withIdempotency('calendar_event_cancel', args, ctx, async () => {
    // Its meeting-prep briefs go with it (lib/native-event-delete.ts).
    const deleted = await deleteOwnNativeEvent(ctx.org_id, ctx.user_id, args.event_id as string);
    return deleted ? textResult({ cancelled: true, event: deleted }) : errorResult('Native event not found or not cancellable');
  });
}

const NO_INVITATIONS = 'This tool cannot invite people, so nobody was invited. If the person asked for that, tell them to add people in Deft.';
const TIME_READING = 'A time without an offset, such as 2026-12-25T10:00, is read in the time zone of the person\'s Deft profile. Without a zone there, the workspace\'s is used, then UTC. A time with an offset or Z is exact. Tell the person the local time in when.';
const CANNOT_INVITE = 'It cannot invite people. If asked to, say so: people are added in Deft.';
const allDayDates = 'All day: send dates, with end the day after the last.';

export const calendarTools: HumanToolDescriptor[] = [
  {
    name: 'events_query', order: 62, mode: 'read', modeOrder: 35,
    scope: 'read:calendar', scopeOrder: 11,
    handler: humanEventsQuery,
  },
  {
    name: 'calendar_list', order: 79, mode: 'read', modeOrder: 50,
    scope: 'read:calendar', scopeOrder: 56,
    handler: humanCalendarList,
    schemaOrder: 8,
    schema: () => read('calendar_list', 'List Deft Calendar Events', `List the connected user's native and imported calendar events in a time range. ${TIME_READING}`, { from: iso('Range start'), until: iso('Range end'), limit: limit() }),
  },
  {
    name: 'calendar_get', order: 80, mode: 'read', modeOrder: 51,
    scope: 'read:calendar', scopeOrder: 57,
    handler: humanCalendarGet,
    schemaOrder: 9,
    schema: () => read('calendar_get', 'Get Deft Calendar Event', 'Read one visible native or imported calendar event. Tell the person the local time in when.', { event_id: id('Event id') }, ['event_id']),
  },
  {
    name: 'calendar_availability', order: 81, mode: 'read', modeOrder: 52,
    scope: 'read:calendar', scopeOrder: 58,
    handler: humanCalendarAvailability,
    schemaOrder: 10,
    schema: () => read('calendar_availability', 'Check Deft Calendar Availability', `Return busy windows from native and imported calendar context. ${TIME_READING}`, { from: iso('Range start'), until: iso('Range end') }),
  },
  {
    name: 'calendar_event_create', order: 82, mode: 'write', modeOrder: 25,
    scope: 'write:calendar', scopeOrder: 59,
    handler: humanCalendarEventCreate,
    schemaOrder: 11,
    schema: () => write('calendar_event_create', 'Create Deft Calendar Event', `Create a native Deft calendar event owned by the connected user. ${TIME_READING} ${allDayDates} ${CANNOT_INVITE}`, { title: { type: 'string' }, start: iso('Start'), end: iso('End'), description: { type: 'string' }, location: { type: 'string' }, all_day: { type: 'boolean' } }, ['title', 'start', 'end']),
  },
  {
    name: 'calendar_event_update', order: 83, mode: 'write', modeOrder: 26,
    scope: 'write:calendar', scopeOrder: 60,
    handler: humanCalendarEventUpdate,
    schemaOrder: 12,
    schema: () => write('calendar_event_update', 'Update Deft Calendar Event', `Update a native event owned by the connected user. Imported ICS events remain read-only. Send only what changes. ${TIME_READING} ${allDayDates} ${CANNOT_INVITE}`, { event_id: id('Event id'), title: { type: 'string' }, start: iso('Start'), end: iso('End'), description: { type: ['string', 'null'] }, location: { type: ['string', 'null'] } }, ['event_id']),
  },
  {
    name: 'calendar_event_cancel', order: 84, mode: 'write', modeOrder: 27,
    scope: 'write:calendar', scopeOrder: 61,
    handler: humanCalendarEventCancel,
    schemaOrder: 13,
    schema: () => ({ ...write('calendar_event_cancel', 'Cancel Deft Calendar Event', 'Remove a native event owned by the connected user. Imported events cannot be changed.', { event_id: id('Event id') }, ['event_id']), annotations: { readOnlyHint: false, destructiveHint: true } }),
  },
];
