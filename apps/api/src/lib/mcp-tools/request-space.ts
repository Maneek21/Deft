import { and, eq, sql, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { agentActions, agentChannelEvents } from '@deft/db/schema';
import type { db } from '../db.js';
import { actionDeliveryIdSql } from '../agent-channel-authority.js';
import { answeredRequestSql } from '../agent-daily-limit.js';
import { documentCommentAudience, taskAudience } from '../defty-audience.js';
import type { RequestPlace, ToolContext } from './types.js';

/** Where a request says it came from itself. */
const placeNamedBy = (request: Record<'org_id' | 'space_id' | 'source_kind' | 'source_id' | 'payload', SQLWrapper>) => ({
  // A blank column never hides the room the payload names.
  space: sql<string | null>`coalesce(nullif(btrim(${request.space_id}), ''), nullif(btrim(${request.payload}->>'space_id'), ''))`,
  // A decision on what a comment asked for names the comment alone, so its document is looked up; '' when that is gone.
  document: sql<string | null>`CASE WHEN ${request.source_kind} = 'document_comment' THEN coalesce(nullif(btrim(${request.payload}->>'document_id'), ''), (
    SELECT comment.document_id FROM document_comments comment WHERE comment.id = ${request.source_id} AND comment.org_id = ${request.org_id}), '') END`,
  task: sql<string | null>`coalesce(CASE WHEN ${request.source_kind} = 'task' THEN ${request.source_id} END, nullif(btrim(${request.payload}->>'task_id'), ''))`,
});
const itself = placeNamedBy(agentChannelEvents);
const asking = placeNamedBy(alias(agentChannelEvents, 'asking'));
/**
 * A decision about something outside Deft names no place itself: it has the place of the request it was made for, also
 * when it has run out or was taken back since. That request can be such a decision too, so this goes back to the first
 * one that names a place.
 */
const walked = (event: string) => sql.raw(['id', 'org_id', 'agent_employee_id', 'kind', 'idempotency_key', 'space_id', 'source_kind', 'source_id', 'payload'].map((name) => `${event}.${name}`).join(', '));
const passed = placeNamedBy({ org_id: sql`behind.org_id`, space_id: sql`behind.space_id`, source_kind: sql`behind.source_kind`, source_id: sql`behind.source_id`, payload: sql`behind.payload` });
const requestBehindSql = sql`(WITH RECURSIVE behind AS (
    SELECT ${walked('decision')}, 0 AS steps, ARRAY[decision.id] AS path FROM agent_channel_events decision WHERE decision.id = ${agentChannelEvents.id}
    UNION ALL
    SELECT ${walked('origin')}, behind.steps + 1, behind.path || origin.id FROM behind
    JOIN agent_actions decided ON behind.kind = 'approval.resolved' AND decided.org_id = behind.org_id AND decided.agent_employee_id = behind.agent_employee_id
      AND decided.id = CASE WHEN behind.source_kind = 'external_decision' THEN behind.source_id ELSE split_part(behind.idempotency_key, ':', 2) END
    JOIN agent_channel_events origin ON origin.id = ${actionDeliveryIdSql('decided')} AND origin.org_id = behind.org_id AND origin.agent_employee_id = behind.agent_employee_id
    WHERE behind.steps < 16 AND NOT origin.id = ANY(behind.path) AND ${passed.space} IS NULL AND ${passed.document} IS NULL AND ${passed.task} IS NULL
  ) SELECT behind.id FROM behind ORDER BY behind.steps DESC LIMIT 1)`;
const placeSql = (part: keyof typeof itself) => sql<string | null>`coalesce(${itself[part]}, CASE WHEN ${agentChannelEvents.kind} = 'approval.resolved'
  AND ${itself.space} IS NULL AND ${itself.document} IS NULL AND ${itself.task} IS NULL THEN (
    SELECT ${asking[part]} FROM agent_channel_events asking WHERE asking.id = ${requestBehindSql}) END)`;
/** On agent_channel_events: the room a request came from. */
export const requestSpaceSql = placeSql('space');
/** Its document, when it came from a comment. */
export const requestDocumentSql = placeSql('document');
export const requestTaskSql = placeSql('task');

/**
 * On agent_actions, with its request (agent_channel_events) joined when there is one: the room the action was asked for
 * in. A step of a plan was asked for where the plan was made: its text can come from a step before it, which nobody
 * has read. A page Defty writes was asked for in its chat, whatever message the
 * call names.
 */
export const askedSpaceSql = sql<string | null>`coalesce(CASE WHEN ${agentActions.plan_id} IS NOT NULL OR ${agentActions.action} = 'wiki_write' THEN ${agentActions.conversation_id} END, ${requestSpaceSql})`;
export const requestOfAction = and(eq(agentChannelEvents.id, agentActions.channel_event_id), eq(agentChannelEvents.org_id, agentActions.org_id));

/**
 * On agent_actions: anything but work whose request the agent has answered. That work waits until it is closed or a day
 * old and can't be taken again, so it takes no place on a page. A trigger that a message set off is work of its own.
 * `ownEventId`: the request the call names.
 */
export const unansweredActionSql = (ownEventId?: string) => sql`(${agentActions.action} = 'trigger_dispatch' OR NOT EXISTS (SELECT 1 FROM agent_channel_events answered
  WHERE answered.id = ${actionDeliveryIdSql('agent_actions')} AND answered.org_id = ${agentActions.org_id}
    AND ${answeredRequestSql(sql`answered`)} ${ownEventId ? sql`AND answered.id <> ${ownEventId}` : sql``}))`;

const askedIn = sql<unknown>`${agentActions.before_state}->'asked_in'`;
/** On agent_actions, joined with its request: every place it was asked in (`placesOfAction`). */
export const askedPlace = { space_id: askedSpaceSql, document_id: requestDocumentSql, task_id: requestTaskSql, asked_in: askedIn };

/**
 * For the row of a change to a page that waits: every request in hand, as one
 * that runs at once counts them. The row's own request is empty when the agent
 * had several, or took its work in another way than the bridge.
 */
export function askedInValues(ctx: Pick<ToolContext, 'room'>, state: Record<string, unknown> = {}): { before_state?: Record<string, unknown> } {
  const places = (ctx.room?.requests ?? []).map(({ space_id, document_id = null, task_id = null }) => ({ space_id, document_id, task_id }));
  const kept = places.length > 0 ? { ...state, asked_in: places } : state;
  return Object.keys(kept).length > 0 ? { before_state: kept } : {};
}

export function placesOfAction({ asked_in: others, ...own }: RequestPlace & { asked_in: unknown }): RequestPlace[] {
  return [own, ...(Array.isArray(others) ? others.filter((place): place is RequestPlace => place !== null && typeof place === 'object') : [])];
}

/**
 * Where an agent was asked: every request this call may be for, or, for a
 * proposal that runs once it is approved, every request in hand when it was made.
 */
export async function requestPlaces(
  executor: Pick<typeof db, 'select'>, ctx: Pick<ToolContext, 'org_id' | 'room'>, actionId?: string | null,
): Promise<readonly RequestPlace[]> {
  if (!actionId) return ctx.room?.requests ?? [];
  return (await executor.select(askedPlace).from(agentActions).leftJoin(agentChannelEvents, requestOfAction)
    .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, ctx.org_id))).limit(1)).flatMap(placesOfAction);
}

/**
 * The room that text asked for in `places` is from, for the log of a page whose
 * guests read it through `pageRoom` (wiki-visibility.ts). With several places it
 * may be from any of them, so one that is not the page's room is named. A task
 * or a document is no room: it is named by its own id, which no guest is a
 * member of, unless every guest of the page's room can open it. So are two
 * places outside the page's room, by a word: a guest may be in one of them
 * only. Null when nobody asked for it.
 */
export async function textRoom(
  executor: Pick<typeof db, 'execute'>, orgId: string, places: readonly RequestPlace[], pageRoom: string | null,
): Promise<string | null> {
  const asked = new Map(places.flatMap(({ space_id: room = null, document_id: document = null, task_id: task = null }) => {
    const from = room ?? (document !== null ? document || 'document' : task);
    return from === null ? [] : [[from, { room, document, task }] as const];
  }));
  if (asked.size === 0) return null;
  const outside = new Set([...asked].filter(([from, { room }]) => from !== pageRoom && (room !== null || pageRoom === null)).map(([from]) => from));
  const open = [...asked].filter(([from]) => from !== pageRoom && !outside.has(from));
  const guests = open.length > 0 && outside.size < 2 ? await guestsOfRoom(executor, orgId, pageRoom!) : [];
  for (const [from, { document, task }] of open) {
    if (outside.size > 1) break;
    // eslint-disable-next-line no-await-in-loop -- one executor, mostly one place
    const readers = guests.length === 0 ? null : document !== null ? await documentCommentAudience(orgId, document, '', executor) : await taskAudience(orgId, task!, '', executor);
    if (!readers || !guests.every((guest) => readers.readerIds.includes(guest))) outside.add(from);
  }
  return outside.size > 1 ? 'several' : [...outside][0] ?? pageRoom;
}

/** Everyone who reads the workspace's pages only through a room, in this one. */
async function guestsOfRoom(executor: Pick<typeof db, 'execute'>, orgId: string, room: string): Promise<string[]> {
  return (await executor.execute<{ user_id: string }>(sql`SELECT seat.user_id FROM space_members seat
    JOIN org_members person ON person.user_id = seat.user_id AND person.org_id = ${orgId} AND person.is_active = true
      AND person.role NOT IN ('owner', 'admin', 'member')
    WHERE seat.space_id = ${room}`)).rows.map((seat) => seat.user_id);
}
