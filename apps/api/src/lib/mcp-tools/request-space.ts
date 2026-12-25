import { and, eq, sql } from 'drizzle-orm';
import { agentActions, agentChannelEvents } from '@deft/db/schema';
import type { db } from '../db.js';
import type { ToolContext } from './types.js';

/** On agent_channel_events: the room a request came from. A blank column never hides the room the payload names. */
export const requestSpaceSql = sql<string | null>`coalesce(nullif(btrim(${agentChannelEvents.space_id}), ''), nullif(btrim(${agentChannelEvents.payload}->>'space_id'), ''))`;

/**
 * The room an agent was asked in: of the one request it works on, or, for a
 * proposal that runs once it is approved, of the request it was made for.
 * Null when there is none, or it came from a task or a document.
 */
export async function requestSpaceId(
  executor: Pick<typeof db, 'select'>, ctx: Pick<ToolContext, 'org_id' | 'room'>, actionId?: string | null,
): Promise<string | null> {
  if (!actionId) return ctx.room?.request?.space_id ?? null;
  const [asked] = await executor.select({ space_id: requestSpaceSql }).from(agentActions)
    .innerJoin(agentChannelEvents, and(eq(agentChannelEvents.id, agentActions.channel_event_id), eq(agentChannelEvents.org_id, agentActions.org_id)))
    .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, ctx.org_id))).limit(1);
  return asked?.space_id ?? null;
}
