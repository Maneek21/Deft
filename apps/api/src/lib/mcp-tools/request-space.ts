import { and, eq, sql } from 'drizzle-orm';
import { agentActions, agentChannelEvents } from '@deft/db/schema';
import type { db } from '../db.js';
import { documentCommentAudience, taskAudience } from '../defty-audience.js';
import type { RequestPlace, ToolContext } from './types.js';

/** On agent_channel_events: the room a request came from. A blank column never hides the room the payload names. */
export const requestSpaceSql = sql<string | null>`coalesce(nullif(btrim(${agentChannelEvents.space_id}), ''), nullif(btrim(${agentChannelEvents.payload}->>'space_id'), ''))`;
/** Its document, when it came from a comment. A decision on what a comment asked for names the comment alone, so its document is looked up; '' when that is gone. */
export const requestDocumentSql = sql<string | null>`CASE WHEN ${agentChannelEvents.source_kind} = 'document_comment' THEN coalesce(nullif(btrim(${agentChannelEvents.payload}->>'document_id'), ''), (
    SELECT comment.document_id FROM document_comments comment WHERE comment.id = ${agentChannelEvents.source_id} AND comment.org_id = ${agentChannelEvents.org_id}), '') END`;
export const requestTaskSql = sql<string | null>`coalesce(CASE WHEN ${agentChannelEvents.source_kind} = 'task' THEN ${agentChannelEvents.source_id} END, nullif(btrim(${agentChannelEvents.payload}->>'task_id'), ''))`;

/**
 * On agent_actions, with its request (agent_channel_events) joined when there is one: the room the action was asked for
 * in. A step of a plan was asked for where the plan was made: its text can come from a step before it, which nobody
 * has read. A page Defty writes was asked for in its chat, whatever message the
 * call names.
 */
export const askedSpaceSql = sql<string | null>`coalesce(CASE WHEN ${agentActions.plan_id} IS NOT NULL OR ${agentActions.action} = 'wiki_write' THEN ${agentActions.conversation_id} END, ${requestSpaceSql})`;
export const requestOfAction = and(eq(agentChannelEvents.id, agentActions.channel_event_id), eq(agentChannelEvents.org_id, agentActions.org_id));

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
