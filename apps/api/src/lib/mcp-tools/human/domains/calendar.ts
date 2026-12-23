import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../../db.js';
import { events, users } from '@deft/db/schema';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { eventDistanceSql, liveHumanCalendarEventCondition } from '../../../calendar-event-visibility.js';
import { deleteOwnNativeEvent } from '../../../native-event-delete.js';
import { changeOwnNativeEvent } from '../../../event-replies.js';
import { withMeetingChannels } from '../../../meeting-link.js';
import { type HumanToolContext, requireScope, userCanSeeEvent, requireAnyScope, type HumanToolDescriptor } from '../shared.js';
import { withIdempotency } from '../idempotency.js';
import { read, write, id, limit, iso } from '../schema-helpers.js';

const readerOf = (ctx: HumanToolContext) => ({ orgId: ctx.org_id, userId: ctx.user_id });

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
  return textResult(await withMeetingChannels(readerOf(ctx), (rows as any).rows ?? []));
}

function parseRequiredDate(value: unknown, field: string): Date | ToolResult {
  if (typeof value !== 'string') return errorResult(`${field} is required as an ISO timestamp`);
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? errorResult(`${field} must be a valid ISO timestamp`) : parsed;
}

export async function humanCalendarList(args: { from?: string; until?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:calendar');
  if (scopeError) return scopeError;
  const from = args.from ? new Date(args.from) : new Date(Date.now() - 2 * 60 * 60 * 1000);
  const until = args.until ? new Date(args.until) : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(until.getTime()) || until <= from) return errorResult('from/until must be a valid increasing ISO range');
  const rows = await db.execute(sql`
    SELECT events.* FROM events
    WHERE ${liveHumanCalendarEventCondition(ctx.org_id, ctx.user_id)}
      AND events.event_type = 'calendar_event' AND events.timestamp >= ${from} AND events.timestamp <= ${until}
    ORDER BY events.timestamp ASC LIMIT ${Math.min(Math.max(1, args.limit ?? 100), 200)}
  `);
  return textResult(await withMeetingChannels(readerOf(ctx), (rows as any).rows ?? []));
}

export async function humanCalendarGet(args: { event_id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:calendar');
  if (scopeError) return scopeError;
  if (!args.event_id || !(await userCanSeeEvent(ctx, args.event_id))) return errorResult('Event not found or not visible');
  const rows = await db.select().from(events).where(and(eq(events.id, args.event_id), eq(events.org_id, ctx.org_id))).limit(1);
  return textResult((await withMeetingChannels(readerOf(ctx), rows))[0]);
}

export async function humanCalendarAvailability(args: { from?: string; until?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const result = await humanCalendarList({ from: args.from, until: args.until, limit: 200 }, ctx);
  if (result.isError) return result;
  const rows = JSON.parse(result.content[0]?.text ?? '[]') as Array<any>;
  return textResult({ from: args.from ?? null, until: args.until ?? null, busy: rows.map((row) => ({ event_id: row.id, title: row.title, start: row.metadata?.start ?? row.timestamp, end: row.metadata?.end ?? row.timestamp, source: row.source })) });
}

export async function humanCalendarEventCreate(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:calendar');
  if (scopeError) return scopeError;
  return withIdempotency('calendar_event_create', args, ctx, async () => {
    if (typeof args.title !== 'string' || !args.title.trim()) return errorResult('title is required');
    const start = parseRequiredDate(args.start, 'start'); if (!(start instanceof Date)) return start;
    const end = parseRequiredDate(args.end, 'end'); if (!(end instanceof Date)) return end;
    if (end <= start) return errorResult('end must be after start');
    const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, ctx.user_id)).limit(1);
    const [created] = await db.insert(events).values({ org_id: ctx.org_id, source: 'native', event_type: 'calendar_event', title: args.title.trim(), body: typeof args.description === 'string' ? args.description : null, actor: user?.email ?? null, timestamp: start, metadata: { start: start.toISOString(), end: end.toISOString(), location: typeof args.location === 'string' ? args.location : null, attendees: [], status: 'confirmed', allDay: args.all_day === true }, user_id: ctx.user_id }).returning();
    return textResult({ created: true, event: created, url: `/calendar?event=${created!.id}` });
  });
}

export async function humanCalendarEventUpdate(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:calendar');
  if (scopeError) return scopeError;
  if (typeof args.event_id !== 'string') return errorResult('event_id is required');
  return withIdempotency('calendar_event_update', args, ctx, async () => {
    const changed = await changeOwnNativeEvent<ToolResult>({ orgId: ctx.org_id, userId: ctx.user_id }, args.event_id as string, (current) => {
      const metadata = { ...(current.metadata as Record<string, unknown>) };
      const updates: Partial<typeof events.$inferInsert> = {};
      if (typeof args.title === 'string' && args.title.trim()) updates.title = args.title.trim();
      if (args.description !== undefined) updates.body = typeof args.description === 'string' ? args.description : null;
      if (args.start !== undefined) { const start = parseRequiredDate(args.start, 'start'); if (!(start instanceof Date)) return { refused: start }; updates.timestamp = start; metadata.start = start.toISOString(); }
      if (args.end !== undefined) { const end = parseRequiredDate(args.end, 'end'); if (!(end instanceof Date)) return { refused: end }; metadata.end = end.toISOString(); }
      if (args.location !== undefined) metadata.location = typeof args.location === 'string' ? args.location : null;
      const startValue = new Date(String(metadata.start ?? current.timestamp)); const endValue = new Date(String(metadata.end ?? current.timestamp));
      if (!Number.isNaN(endValue.getTime()) && endValue <= startValue) return { refused: errorResult('end must be after start') };
      return { updates: { ...updates, metadata } };
    });
    if (!changed) return errorResult('Native event not found or not editable');
    if ('refused' in changed) return changed.refused;
    const [updated] = await withMeetingChannels(readerOf(ctx), [changed.event]);
    return textResult({ updated: true, event: updated, url: `/calendar?event=${changed.event.id}` });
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
    schema: () => read('calendar_list', 'List Deft Calendar Events', "List the connected user's native and imported calendar events in a time range.", { from: iso('ISO range start'), until: iso('ISO range end'), limit: limit() }),
  },
  {
    name: 'calendar_get', order: 80, mode: 'read', modeOrder: 51,
    scope: 'read:calendar', scopeOrder: 57,
    handler: humanCalendarGet,
    schemaOrder: 9,
    schema: () => read('calendar_get', 'Get Deft Calendar Event', 'Read one visible native or imported calendar event.', { event_id: id('Event id') }, ['event_id']),
  },
  {
    name: 'calendar_availability', order: 81, mode: 'read', modeOrder: 52,
    scope: 'read:calendar', scopeOrder: 58,
    handler: humanCalendarAvailability,
    schemaOrder: 10,
    schema: () => read('calendar_availability', 'Check Deft Calendar Availability', 'Return busy windows from native and imported calendar context.', { from: iso('ISO range start'), until: iso('ISO range end') }),
  },
  {
    name: 'calendar_event_create', order: 82, mode: 'write', modeOrder: 25,
    scope: 'write:calendar', scopeOrder: 59,
    handler: humanCalendarEventCreate,
    schemaOrder: 11,
    schema: () => write('calendar_event_create', 'Create Deft Calendar Event', 'Create a native Deft calendar event owned by the connected user.', { title: { type: 'string' }, start: iso('ISO start'), end: iso('ISO end'), description: { type: 'string' }, location: { type: 'string' }, all_day: { type: 'boolean' } }, ['title', 'start', 'end']),
  },
  {
    name: 'calendar_event_update', order: 83, mode: 'write', modeOrder: 26,
    scope: 'write:calendar', scopeOrder: 60,
    handler: humanCalendarEventUpdate,
    schemaOrder: 12,
    schema: () => write('calendar_event_update', 'Update Deft Calendar Event', 'Update a native event owned by the connected user. Imported ICS events remain read-only.', { event_id: id('Event id'), title: { type: 'string' }, start: iso('ISO start'), end: iso('ISO end'), description: { type: ['string', 'null'] }, location: { type: ['string', 'null'] } }, ['event_id']),
  },
  {
    name: 'calendar_event_cancel', order: 84, mode: 'write', modeOrder: 27,
    scope: 'write:calendar', scopeOrder: 61,
    handler: humanCalendarEventCancel,
    schemaOrder: 13,
    schema: () => ({ ...write('calendar_event_cancel', 'Cancel Deft Calendar Event', 'Remove a native event owned by the connected user. Imported events cannot be changed.', { event_id: id('Event id') }, ['event_id']), annotations: { readOnlyHint: false, destructiveHint: true } }),
  },
];
