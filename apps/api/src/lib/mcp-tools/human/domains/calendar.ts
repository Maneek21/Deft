import { rejectKey, suppliedKey } from '../unkeyed-policy.js';
import { and, eq, sql } from 'drizzle-orm';
import { db, type DbTransaction } from '../../../db.js';
import { getActiveOrgMembership } from '../../../org-membership.js';
import { McpWriteError } from '../../../mcp-intent.js';
import { events, meetingBriefs, orgMembers, users } from '@deft/db/schema';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { liveHumanCalendarEventCondition } from '../../../calendar-event-visibility.js';
import { createNativeCalendarEventInTransaction } from '../../../native-calendar.js';
import { validateCalendarEventRange } from '../../../calendar-event-range.js';
import { type HumanToolContext, requireScope, type HumanToolDescriptor } from '../shared.js';
import { withActiveReplay, withCheckedReceipt } from './tasks.js';
import { read, write, id, limit, iso } from '../schema-helpers.js';

export async function humanEventsQuery(args: { limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:calendar');
  if (scopeError) return scopeError;
  const rows = await db.execute(sql`
    SELECT events.id, events.event_type, events.source, events.title, events.body, events.url, events.actor, events.timestamp, events.metadata, events.created_at
    FROM events
    WHERE ${liveHumanCalendarEventCondition(ctx.org_id, ctx.user_id)}
    ORDER BY events.timestamp DESC NULLS LAST, events.created_at DESC
    LIMIT ${Math.min(Math.max(1, args.limit ?? 50), 200)}
  `);
  return textResult((rows as any).rows ?? []);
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
  return textResult((rows as any).rows ?? []);
}

export async function humanCalendarGet(args: { event_id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:calendar');
  if (scopeError) return scopeError;
  if (!args.event_id) return errorResult('Event not found or not visible');
  const [row] = await db.select().from(events).where(and(
    eq(events.id, args.event_id), liveHumanCalendarEventCondition(ctx.org_id, ctx.user_id),
  )).limit(1);
  return row ? textResult(row) : errorResult('Event not found or not visible');
}

export async function humanCalendarAvailability(args: { from?: string; until?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const result = await humanCalendarList({ from: args.from, until: args.until, limit: 200 }, ctx);
  if (result.isError) return result;
  const rows = JSON.parse(result.content[0]?.text ?? '[]') as Array<any>;
  return textResult({ from: args.from ?? null, until: args.until ?? null, busy: rows.map((row) => ({ event_id: row.id, title: row.title, start: row.metadata?.start ?? row.timestamp, end: row.metadata?.end ?? row.timestamp, source: row.source })) });
}

type CalendarInput = { title: string; start: string; end: string; description?: string; location?: string; all_day?: boolean };

async function insertCalendarEvent(tx: DbTransaction, ctx: HumanToolContext, input: CalendarInput) {
  const [user] = await tx.select({ email: users.email }).from(users)
    .innerJoin(orgMembers, eq(orgMembers.user_id, users.id))
    .where(and(eq(users.id, ctx.user_id), eq(orgMembers.org_id, ctx.org_id), eq(orgMembers.is_active, true)))
    .for('share');
  if (!user) throw new McpWriteError('FORBIDDEN');
  const created = await createNativeCalendarEventInTransaction(tx, {
    orgId: ctx.org_id, userId: ctx.user_id, email: user.email,
    input: { title: input.title.trim(), start: input.start, end: input.end, description: input.description, location: input.location },
  });
  if (!input.all_day) return created;
  const [allDay] = await tx.update(events).set({ metadata: { ...created.metadata as object, allDay: true } })
    .where(and(eq(events.id, created.id), eq(events.org_id, ctx.org_id), eq(events.user_id, ctx.user_id))).returning();
  if (!allDay) throw new McpWriteError('INVALID_EFFECT_RESULT');
  return allDay;
}

function eventWriteResult(ctx: HumanToolContext, operation: 'created' | 'updated', event: typeof events.$inferSelect) {
  if (requireScope(ctx, 'read:calendar')) return textResult({ [operation]: true, event: { id: event.id } });
  return textResult({ [operation]: true, event, url: `/calendar?event=${event.id}` });
}

function eventReceipt(ctx: HumanToolContext, operation: 'created' | 'updated') {
  const reference = (answer: ToolResult) => {
    try {
      const { event } = JSON.parse(answer.content[0]!.text);
      if (typeof event?.id === 'string') return textResult({ [operation]: true, event: { id: event.id } });
    } catch { /* An unreadable result cannot identify a current event. */ }
    return errorResult('Event not found or not visible');
  };
  return {
    storedAs: reference,
    async replay(answer: ToolResult) {
      const ref = reference(answer);
      if (ref.isError) return ref;
      const { event: { id } } = JSON.parse(ref.content[0]!.text) as {event: {id: string}};
      const [event] = await db.select().from(events).where(and(ownedNativeEvent(ctx, id), liveHumanCalendarEventCondition(ctx.org_id, ctx.user_id)));
      if (!event) return errorResult('Event not found or not visible');
      return eventWriteResult(ctx, operation, event);
    },
  };
}

/** Native events only. Platform supplies a live credential and scope check. */
export function calendarCreateAdapter(ctx: HumanToolContext, input: CalendarInput, credential: (tx: DbTransaction) => Promise<boolean>) {
  if (!input.title.trim() || !validateCalendarEventRange(input.start, input.end).ok) throw new McpWriteError('VALIDATION_ERROR');
  const validated = { ...input };
  return {
    async authorize(tx: DbTransaction) {
      if (requireScope(ctx, 'write:calendar') || !await credential(tx)) return false;
      return lockEventOwner(tx, ctx);
    },
    async effect(tx: DbTransaction) {
      return (await insertCalendarEvent(tx, ctx, validated)).id;
    },
    async project(tx: DbTransaction, id: string) {
      const [event] = await tx.select().from(events).where(and(eq(events.id, id), eq(events.user_id, ctx.user_id),
        eq(events.source, 'native'), eq(events.event_type, 'calendar_event'), liveHumanCalendarEventCondition(ctx.org_id, ctx.user_id)));
      if (!event) return undefined;
      if (requireScope(ctx, 'read:calendar')) return { created: true, event: { id: event.id } };
      return { created: true, event, url: `/calendar?event=${event.id}` };
    },
  };
}

export async function humanCalendarEventCreate(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:calendar');
  if (scopeError) return scopeError;
  if (suppliedKey(args)) return rejectKey(ctx, true);
  return withActiveReplay('calendar_event_create', args, ctx, async () => {
    if (typeof args.title !== 'string' || !args.title.trim()) return errorResult('title is required');
    const start = parseRequiredDate(args.start, 'start'); if (!(start instanceof Date)) return start;
    const end = parseRequiredDate(args.end, 'end'); if (!(end instanceof Date)) return end;
    if (end <= start) return errorResult('end must be after start');
    try {
      const created = await db.transaction(tx => insertCalendarEvent(tx, ctx, {
        title: args.title as string, start: start.toISOString(), end: end.toISOString(),
        description: typeof args.description === 'string' ? args.description : undefined,
        location: typeof args.location === 'string' ? args.location : undefined, all_day: args.all_day === true,
      }));
      return eventWriteResult(ctx, 'created', created);
    } catch (error) {
      if (error instanceof McpWriteError) return errorResult(error.message);
      throw error;
    }
  }, eventReceipt(ctx, 'created'));
}

function ownedNativeEvent(ctx: HumanToolContext, id: string) {
  return and(eq(events.id, id), eq(events.org_id, ctx.org_id), eq(events.user_id, ctx.user_id),
    eq(events.source, 'native'), eq(events.event_type, 'calendar_event'));
}

// The web route allows active guests to manage their own native events.
// Keep the membership stable until the event and its related rows commit.
async function lockEventOwner(tx: DbTransaction, ctx: HumanToolContext) {
  const [member] = await tx.select({role: orgMembers.role}).from(orgMembers).where(and(
    eq(orgMembers.org_id, ctx.org_id), eq(orgMembers.user_id, ctx.user_id), eq(orgMembers.is_active, true),
  )).for('share');
  return !!member && ['guest', 'member', 'admin', 'owner'].includes(member.role);
}

export async function humanCalendarEventUpdate(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:calendar');
  if (scopeError) return scopeError;
  const id = args.event_id;
  if (typeof id !== 'string') return errorResult('event_id is required');
  const missing = () => errorResult('Event not found or not editable');
  if (suppliedKey(args)) return rejectKey(ctx, true);
  return withActiveReplay('calendar_event_update', args, ctx, () => db.transaction(async tx => {
    if (!await lockEventOwner(tx, ctx)) return missing();
    const target = ownedNativeEvent(ctx, id);
    const [current] = await tx.select().from(events).where(target).limit(1).for('update');
    if (!current) return missing();
    const metadata = { ...(current.metadata as Record<string, unknown>) };
    const updates: Partial<typeof events.$inferInsert> = {};
    if (args.title !== undefined) {
      if (typeof args.title !== 'string' || !args.title.trim()) return errorResult('Invalid event update');
      updates.title = args.title.trim();
    }
    if (args.description !== undefined) updates.body = typeof args.description === 'string' ? args.description : null;
    if (args.start !== undefined || args.end !== undefined) {
      const start = args.start ?? metadata.start ?? current.timestamp.toISOString();
      const end = args.end ?? metadata.end;
      if (typeof start !== 'string' || typeof end !== 'string') return errorResult('Invalid date format');
      const range = validateCalendarEventRange(start, end);
      if (!range.ok) return errorResult(range.error);
      updates.timestamp = range.start;
      metadata.start = range.start.toISOString();
      metadata.end = range.end.toISOString();
    }
    if (args.location !== undefined) metadata.location = typeof args.location === 'string' && args.location || null;
    updates.metadata = metadata;
    const [updated] = await tx.update(events).set(updates).where(target).returning();
    if (!updated) return missing();
    return eventWriteResult(ctx, 'updated', updated);
  }), eventReceipt(ctx, 'updated'));
}

export async function humanCalendarEventCancel(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:calendar');
  if (scopeError) return scopeError;
  const id = args.event_id;
  if (typeof id !== 'string') return errorResult('event_id is required');
  const missing = () => errorResult('Event not found or not deletable');
  let replayed = false;
  if (suppliedKey(args)) return rejectKey(ctx, true);
  const result = await withCheckedReceipt('calendar_event_cancel', args, ctx, () => db.transaction(async tx => {
    if (!await lockEventOwner(tx, ctx)) return missing();
    const target = ownedNativeEvent(ctx, id);
    const [current] = await tx.select({id: events.id}).from(events).where(target).limit(1).for('update');
    if (!current) return missing();
    // As in deleteOwnNativeEvent, delete the dependent briefs first in this transaction.
    await tx.delete(meetingBriefs).where(and(eq(meetingBriefs.org_id, ctx.org_id), eq(meetingBriefs.event_id, id)));
    const [deleted] = await tx.delete(events).where(target).returning({id: events.id, title: events.title});
    if (!deleted) throw new McpWriteError('INVALID_EFFECT_RESULT');
    return requireScope(ctx, 'read:calendar') ? textResult({ cancelled: true }) : textResult({ cancelled: true, event: deleted });
  }), { storedAs: () => textResult({ cancelled: true }), replay: async () => {
    replayed = true;
    return textResult({ cancelled: true });
  } });
  if (replayed && !await getActiveOrgMembership(ctx.org_id, ctx.user_id)) return missing();
  return result;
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
