import { and, eq, sql } from 'drizzle-orm';
import { agentChannelEvents, agentEmployees, messages, spaceMembers } from '@deft/db/schema';
import { db } from '../db.js';
import { MESSAGE_DELIVERY_PENDING, pendingMessageDeliveryRefusal } from '../dispatch-agent-message.js';
import { deftyConversationAudience, NOT_ONE_ROOM, type DeftyAudience } from '../defty-audience.js';
import { errorResult, type ToolContext, type ToolResult } from './types.js';

export const CITED_MESSAGE_MISMATCH_ERROR = 'cited message is not the delivery being handled';
export const CITED_MESSAGE_UNAVAILABLE_ERROR = 'source message is unavailable';

export function citedMessageError(refusal: string, tool?: string): ToolResult {
  const result = errorResult(tool ? `${tool}: ${refusal}` : refusal);
  if (refusal === MESSAGE_DELIVERY_PENDING) {
    result.structuredContent = { code: 'MESSAGE_DELIVERY_PENDING', retryable: true };
  }
  return result;
}

/**
 * The message whose delivery the call explicitly handles (a named request or
 * active supervised run), or null when it handles none, handles a non-message
 * delivery, or only inferred channel_event_id from the target place.
 */
async function deliveredMessageId(
  ctx: Pick<ToolContext, 'org_id' | 'employee_id' | 'channel_event_id' | 'channel_event_inferred'>,
): Promise<{ id: string | null } | null> {
  if (!ctx.channel_event_id || ctx.channel_event_inferred) return null;
  const [delivery] = await db
    .select({ kind: agentChannelEvents.kind, source_kind: agentChannelEvents.source_kind, source_id: agentChannelEvents.source_id })
    .from(agentChannelEvents)
    .where(and(
      eq(agentChannelEvents.id, ctx.channel_event_id),
      eq(agentChannelEvents.org_id, ctx.org_id),
      eq(agentChannelEvents.agent_employee_id, ctx.employee_id),
    ))
    .limit(1);
  if (!delivery || (delivery.kind !== 'message.created' && delivery.source_kind !== 'message')) return null;
  return { id: delivery.source_id };
}

/**
 * Refuse a citation of a different delivery, or one still on its way to
 * this employee. Other readable messages remain valid citations.
 */
export async function citedMessageRefusal(
  ctx: Pick<ToolContext, 'org_id' | 'employee_id' | 'channel_event_id' | 'channel_event_inferred'>,
  messageId: string,
): Promise<string | null> {
  const delivered = await deliveredMessageId(ctx);
  if (delivered) return delivered.id === messageId ? null : CITED_MESSAGE_MISMATCH_ERROR;
  return pendingMessageDeliveryRefusal(ctx.org_id, ctx.employee_id, messageId);
}

/** Whether a live message of this org sits in a room the employee's user is a member of. */
export async function employeeCanReadCitedMessage(
  orgId: string,
  employeeUserId: string,
  messageId: string,
): Promise<boolean> {
  const [visible] = await db
    .select({ id: messages.id })
    .from(messages)
    .innerJoin(spaceMembers, and(
      eq(spaceMembers.space_id, messages.space_id),
      eq(spaceMembers.user_id, employeeUserId),
    ))
    .where(and(
      eq(messages.id, messageId),
      eq(messages.org_id, orgId),
      eq(messages.is_deleted, false),
    ))
    .limit(1);
  return Boolean(visible);
}

/**
 * The `source_message_id` a proposal cites: null when the call cites none
 * (a missing, null or blank value), the verified id, or the refusal for a
 * citation of another delivery or of a message the employee cannot read.
 * Run it before any side effect of the call. `deliveredId` is the same id
 * when the call handles that message's own delivery, else null: only then may
 * an action that runs by itself be kept with the message.
 */
export async function verifiedCitedMessage(
  ctx: Pick<ToolContext, 'org_id' | 'employee_id' | 'channel_event_id' | 'channel_event_inferred'>,
  value: unknown,
): Promise<{ messageId: string | null; deliveredId: string | null } | { refusal: string }> {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
    return { messageId: null, deliveredId: null };
  }
  // The id must be exact: tools keep the argument as given for execution.
  if (typeof value !== 'string' || value !== value.trim()) return { refusal: CITED_MESSAGE_UNAVAILABLE_ERROR };
  const messageId = value;
  const delivered = await deliveredMessageId(ctx);
  if (delivered && delivered.id !== messageId) return { refusal: CITED_MESSAGE_MISMATCH_ERROR };
  const [employee] = await db
    .select({ user_id: agentEmployees.user_id })
    .from(agentEmployees)
    .where(and(eq(agentEmployees.id, ctx.employee_id), eq(agentEmployees.org_id, ctx.org_id)))
    .limit(1);
  if (!employee?.user_id || !(await employeeCanReadCitedMessage(ctx.org_id, employee.user_id, messageId))) {
    return { refusal: CITED_MESSAGE_UNAVAILABLE_ERROR };
  }
  if (!delivered) {
    const refusal = await pendingMessageDeliveryRefusal(ctx.org_id, ctx.employee_id, messageId);
    if (refusal) return { refusal };
  }
  return { messageId, deliveredId: delivered ? messageId : null };
}

/**
 * The room of the delivery this call handles, or null: it handles none, or
 * one that names no room. Read only for this employee's own delivery in this
 * workspace, so a call cannot borrow another employee's or workspace's event.
 * The server binds the answer to this room whatever room the call names.
 */
export async function resolveChannelEventSpaceId(
  ctx: Pick<ToolContext, 'org_id' | 'employee_id' | 'channel_event_id'>,
): Promise<string | null> {
  if (!ctx.channel_event_id) return null;
  const [delivery] = await db
    .select({
      // A blank column never hides the room the payload names.
      space_id: sql<string | null>`coalesce(nullif(btrim(${agentChannelEvents.space_id}), ''), nullif(btrim(${agentChannelEvents.payload}->>'space_id'), ''))`,
    })
    .from(agentChannelEvents)
    .where(and(
      eq(agentChannelEvents.id, ctx.channel_event_id),
      eq(agentChannelEvents.org_id, ctx.org_id),
      eq(agentChannelEvents.agent_employee_id, ctx.employee_id),
    ))
    .limit(1);
  return delivery?.space_id ?? null;
}

/**
 * Everyone who can read any of the rooms `spaceIds` (of `orgId`), as one
 * audience: a page passes it only when every reader of every room can see it.
 * Undefined when no room is given. A room that is not found reads as shared
 * with nobody known, which holds back everything (deftyConversationAudience).
 */
export async function roomAudienceForSpaces(
  orgId: string,
  spaceIds: ReadonlyArray<string | null | undefined>,
  askerId: string,
): Promise<DeftyAudience | undefined> {
  const rooms = [...new Set(spaceIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (rooms.length === 0) return undefined;
  return combineAudiences(await Promise.all(rooms.map((id) => deftyConversationAudience(orgId, id, askerId))));
}

/** Everyone in any of `given` (of one workspace and asker), as one audience; undefined when none is given. */
export function combineAudiences(given: ReadonlyArray<DeftyAudience | undefined>): DeftyAudience | undefined {
  const audiences = given.filter((audience): audience is DeftyAudience => audience !== undefined);
  if (audiences.length <= 1) return audiences[0];
  const { orgId, askerId } = audiences[0]!;
  if (audiences.some((audience) => audience.readerIds.length === 0)) {
    return { orgId, conversationId: NOT_ONE_ROOM, askerId, shared: true, readerIds: [], narrowReaderIds: [], agentProjectScopes: [] };
  }
  const readerIds = [...new Set(audiences.flatMap((audience) => audience.readerIds))].sort();
  const narrowReaderIds = [...new Set(audiences.flatMap((audience) => audience.narrowReaderIds))].sort();
  const seenScopes = new Set<string>();
  const agentProjectScopes: string[][] = [];
  for (const scope of audiences.flatMap((audience) => audience.agentProjectScopes)) {
    const key = scope.join('\u0000');
    if (seenScopes.has(key)) continue;
    seenScopes.add(key);
    agentProjectScopes.push([...scope]);
  }
  return {
    orgId,
    conversationId: NOT_ONE_ROOM,
    askerId,
    shared: readerIds.some((id) => id !== askerId),
    readerIds,
    narrowReaderIds,
    agentProjectScopes,
  };
}

/**
 * The readers a read is held to: everyone who reads the answer of the request
 * being worked on (ctx.room), and everyone in the room `spaceId` the read is
 * for, when it names one.
 */
export async function audienceForRead(
  ctx: Pick<ToolContext, 'org_id' | 'room'>, spaceId: string | null | undefined, askerId: string,
): Promise<DeftyAudience | undefined> {
  if (!spaceId || ctx.room?.audience.conversationId === spaceId) return ctx.room?.audience;
  return combineAudiences([ctx.room?.audience, await deftyConversationAudience(ctx.org_id, spaceId, askerId)]);
}
