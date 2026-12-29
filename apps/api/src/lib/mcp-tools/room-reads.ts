/**
 * An agent in a room uses only what everyone in that room can see.
 *
 * An agent employee reads with its own access, but its answer is posted where
 * the request came from, and everyone there reads it. So while it works on a
 * request, every read tool uses only what all current readers of that place
 * may see, whatever kind of room it is. The rule is worked out once per call,
 * where both agent entry points meet (mcp-server-v1.ts dispatchTool), and
 * handed to the tools as `ctx.room`. It is the rule Defty answers by
 * (defty-audience.ts), with the same checks.
 *
 * Outside any request nothing changes, and in the owner's own direct message
 * the agent keeps its normal access, within what the owner may see too. A
 * member's personal agent is held to its owner there and everywhere else
 * (personal-access.ts).
 *
 * What this does not do: it limits what the server hands out, not what the
 * agent says. An agent can repeat something it learned earlier in another
 * room (docs/agent-bridge.md tells the owner so).
 */
import { createHash } from 'node:crypto';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { agentActions, agentChannelEvents, agentEmployees, messages } from '@deft/db/schema';
import { db } from '../db.js';
import { currentEmployeeOwnerSql } from '../agent-owner-rule.js';
import { ACTIVE_LEASE_EVENT_STATUSES, acceptedAutonomousEventSql, closeExpiredRequests, expiredAcceptedEventSql, TRIGGER_IN_HAND, triggerInHandSql, triggerSpaceSql, triggerTaskSql, triggerWithoutPlaceSql } from '../agent-work-lease.js';
import { documentCommentAudience, fullWorkspaceViewForAudienceSql, NOT_ONE_ROOM, roomReadableByAudienceSql, sharedAudience, taskAudience, taskVisibleToAudienceSql } from '../defty-audience.js';
import type { DeftyAudience } from '../defty-audience.js';
import { taskAliasColumns } from '../task-visibility.js';
import { combineAudiences, roomAudienceForSpaces } from './cited-message.js';
import { loadPersonalAgent, PERSONAL_TOOL_REFUSAL, personalToolAllowed, type PersonalAgent } from './personal-access.js';
import { requestDocumentSql, requestSpaceSql, requestTaskSql } from './request-space.js';
import type { RoomReads, ToolContext } from './types.js';

/** What a refused lookup answers while others read the request being worked on. */
export const ROOM_LOOKUP_REFUSAL = 'Only available in a direct message with your owner.';
export const ROOM_GUEST_REFUSAL = 'Not available in a conversation with a guest.';
export const ROOM_READ_NOTICE = 'This answer uses only what everyone in this conversation can see.';

/**
 * Where each read tool stands while an agent works on a request:
 * - `held`: it runs, and its handler shows only what every reader can see.
 * - `members`: every member of the workspace may see what it shows and a
 *   guest may not, so it runs only when no guest reads.
 * - `direct`: it can't be held to the readers, so it runs only when nobody
 *   but the agent and its owner reads.
 * - `work`: it looks nothing up; it handles the agent's own work.
 *
 * Every tool in READ_ONLY_TOOLS has a place here (test/agent-room-reads.test.ts
 * fails for one that has none), and one without a place is refused like `direct`.
 */
export const READ_TOOL_PLACES: Readonly<Record<string, 'held' | 'members' | 'direct' | 'work'>> = {
  app_private_resource_read: 'direct',
  app_private_resource_search: 'direct',
  app_private_resource_cite: 'direct',
  platform_context: 'held',
  memory_recall: 'held',
  memory_list: 'held',
  task_query: 'held',
  task_detail: 'held',
  project_progress: 'held',
  messages_search: 'held',
  thread_fetch: 'held',
  fetch_unread: 'held',
  poll_pending_work: 'held',
  attachment_list: 'held',
  attachment_read: 'held',
  space_memory_get: 'held',
  member_list: 'held',
  document_search: 'held',
  document_get: 'held',
  sheet_read_range: 'held',
  drive_list: 'held',
  native_mentions_search: 'held',
  native_mentions_resolve: 'held',
  // Private teams are held to the readers as well.
  team_list: 'members',
  // Every member may read an app's records, no guest may (module-access-policy.ts).
  module_list: 'members',
  module_schema_get: 'members',
  module_record_search: 'members',
  module_record_query: 'members',
  module_record_get: 'members',
  module_record_incoming: 'members',
  module_record_latest_related: 'members',
  // Linked tasks are limited to the readers before pagination.
  module_record_task_links: 'members',
  team_get: 'direct',
  team_context: 'direct',
  team_workload: 'direct',
  events_query: 'direct',
  mention_attention_list: 'direct',
  work_record_get: 'direct',
  capability_list: 'members',
  capability_get: 'members',
  app_binding_invoke: 'direct',
  app_run_get: 'direct',
  app_runtime_action_list: 'direct',
  app_runtime_action_get: 'direct',
  // Proposals for a person to review, and their state.
  app_action_batch_propose: 'direct',
  app_action_batch_get: 'direct',
  app_action_batch_cancel: 'direct',
  renew_work_lease: 'work',
  cancel_work_lease: 'work',
  ping_alive: 'work',
  mention_attention_acknowledge: 'direct',
};

/** Writes can return the old value or a proposed change. Check the target
 * before processing the write, including before asking for approval. */
export const WRITE_TOOL_PLACES: typeof READ_TOOL_PLACES = {
  task_create: 'held', task_update: 'held',
  message_post: 'held', send_message: 'held', space_memory_set: 'held',
  memory_write: 'held', memory_update: 'held', wiki_create: 'held', wiki_update: 'held',
  workspace_plan_import: 'held', work_record_upsert: 'held',
  document_send: 'held', document_create: 'held', document_comment: 'held',
  document_edit: 'held', sheet_write_cells: 'held', work_item_close: 'held',
  module_record_create: 'members', module_record_bulk_create: 'members',
  module_record_update: 'members', module_record_archive: 'members',
  app_reminder_propose: 'members', module_record_task_link: 'members', module_record_task_unlink: 'members',
  delegation_self_report: 'work', record_conversation_turn: 'work',
  record_decision: 'work', record_outcome: 'work', record_progress: 'held',
  record_reasoning_step: 'work', record_action_attempt: 'work', request_human_approval: 'held',
  request_external_decision: 'direct', report_external_outcome: 'direct',
};

/** The refusal for the read tool `toolName` with these readers, or null when it runs. */
export function roomLookupRefusal(toolName: string, room: RoomReads | undefined): string | null {
  if (room?.personal && !personalToolAllowed(toolName)) return PERSONAL_TOOL_REFUSAL;
  if (!room || room.lookups === 'all') return null;
  const place = READ_TOOL_PLACES[toolName] ?? WRITE_TOOL_PLACES[toolName] ?? 'direct';
  if (place === 'members') return room.lookups === 'members' ? null : ROOM_GUEST_REFUSAL;
  return place === 'direct' ? ROOM_LOOKUP_REFUSAL : null;
}

// A retry belongs to the conversation, across deliveries. With no single
// request, identify the combined readers without storing their names or ids.
export function conversationRetry(room: RoomReads | undefined, key: string) {
  const request = room?.request;
  const originSpaceId = request?.space_id ?? null;
  const origin = room && !request
    ? { reader_set: createHash('sha256').update(JSON.stringify([...room.audience.readerIds].sort())).digest('hex') }
    : request && !originSpaceId ? { task_id: request.task_id, document_id: request.document_id } : {};
  const idempotencyKey = room && key
    ? createHash('sha256').update(JSON.stringify([originSpaceId, origin, key])).digest('hex')
    : key;
  return { originSpaceId, origin, idempotencyKey };
}

/** The header a connection sends to say which request its calls are for. The model does not set it. */
export const REQUEST_HEADER = 'x-deft-channel-event';

/**
 * True for a request an agent has in hand, on agent_channel_events under
 * `alias`: a fetched request counts for an hour after the lease ends.
 * Accepted requests count until closed, at most six hours after acceptance.
 */
function requestInHandSql(alias: string, includeExpired = false): SQL {
  const event = sql.identifier(alias);
  return sql`(${event}.completed_at IS NULL AND ${event}.status IN (${sql.join(ACTIVE_LEASE_EVENT_STATUSES.map((status) => sql`${status}`), sql`, `)})
    AND ((${event}.claim_token IS NOT NULL AND ${event}.lease_expires_at > now() - interval '1 hour')
      OR (${acceptedAutonomousEventSql(alias)} ${includeExpired ? sql`` : sql`AND NOT ${expiredAcceptedEventSql(alias)}`})))`;
}

/** A request and the place its answer goes to. */
const requestColumns = {
  id: agentChannelEvents.id,
  actor_user_id: sql<string | null>`coalesce(${agentChannelEvents.actor_user_id}, (
    SELECT source.user_id FROM messages source WHERE source.org_id = ${agentChannelEvents.org_id}
      AND ${agentChannelEvents.source_kind} = 'message' AND source.id = ${agentChannelEvents.source_id}))`,
  message_id: sql<string | null>`CASE WHEN ${agentChannelEvents.source_kind} = 'message' THEN ${agentChannelEvents.source_id} END`,
  document_id: requestDocumentSql,
  space_id: requestSpaceSql,
  task_id: requestTaskSql,
};

/** The same for work a trigger started, on agent_actions. Who wrote a message it passed on only narrows; who asked is `askedBy`. */
const triggerColumns = {
  id: agentActions.id,
  actor_user_id: sql<string | null>`(SELECT source.user_id FROM messages source WHERE source.org_id = ${agentActions.org_id} AND source.id = ${agentActions.message_id})`,
  message_id: agentActions.message_id,
  document_id: sql<string | null>`NULL`,
  space_id: triggerSpaceSql,
  task_id: triggerTaskSql,
};

type Caller = Pick<ToolContext, 'org_id' | 'employee_id' | 'channel_event_id' | 'named_event_id'>;

/**
 * Who reads the answer of the request this call works on, now; undefined when
 * it works on none. A call that names one of the agent's requests in hand is
 * for that one. Any other call may be for any of them, so it is held to
 * everyone who reads any of their answers.
 *
 * Work a trigger started counts from when it is handed out: its answer is read
 * on the task it is about, or in the room it came from.
 */
export async function loadRoomReads(ctx: Caller): Promise<RoomReads | undefined> {
  const agent = { agent_user_id: agentEmployees.user_id, owner_id: currentEmployeeOwnerSql(ctx.org_id) };
  const [candidates, triggers] = await Promise.all([db.select({
    ...requestColumns,
    ...agent,
    expired: expiredAcceptedEventSql(),
  }).from(agentChannelEvents)
    .innerJoin(agentEmployees, and(eq(agentEmployees.id, agentChannelEvents.agent_employee_id), eq(agentEmployees.org_id, agentChannelEvents.org_id)))
    .where(and(
      eq(agentChannelEvents.org_id, ctx.org_id),
      eq(agentChannelEvents.agent_employee_id, ctx.employee_id),
      requestInHandSql('agent_channel_events', true),
    )),
  db.select({
    ...triggerColumns,
    ...agent,
  }).from(agentActions)
    .innerJoin(agentEmployees, and(eq(agentEmployees.id, agentActions.agent_employee_id), eq(agentEmployees.org_id, agentActions.org_id)))
    .where(and(
      eq(agentActions.org_id, ctx.org_id),
      eq(agentActions.agent_employee_id, ctx.employee_id),
      eq(agentActions.runtime_request_key, TRIGGER_IN_HAND),
      triggerInHandSql,
    ))]);
  const asked = candidates.filter(r => !r.expired);
  if (candidates.length !== asked.length) await closeExpiredRequests(ctx.org_id, ctx.employee_id);
  const inHand = [...asked, ...triggers];
  const personal = await loadPersonalAgent(ctx.org_id, ctx.employee_id);
  if (!inHand[0]) return personal ? personalReads(ctx.org_id, personal, undefined) : undefined;
  const { agent_user_id: agentUserId, owner_id: ownerId } = inHand[0];
  const named = inHand.filter((request) => request.id === ctx.named_event_id);
  const requests = named.length > 0 ? named : inHand;
  // A request that came from no room but from a task is answered on the task.
  const taskIds = new Set(requests.flatMap((request) => !request.space_id && request.task_id ? [request.task_id] : []));
  const documentIds = new Set(requests.flatMap((r) => r.document_id === null ? [] : [r.document_id]));
  const audience = combineAudiences([
    ...await Promise.all([...documentIds].map((id) => documentCommentAudience(ctx.org_id, id, agentUserId))),
    await roomAudienceForSpaces(ctx.org_id, requests.map((request) => request.space_id), agentUserId),
    ...await Promise.all([...taskIds].map((taskId) => taskAudience(ctx.org_id, taskId, agentUserId))),
  ]);
  const actorsOf = (these: typeof requests) => [...new Set(these.flatMap(r => r.actor_user_id ? [r.actor_user_id] : []))];
  const requesterIds = actorsOf(requests);
  const askedBy = actorsOf(requests.filter((request) => asked.some(({ id }) => id === request.id)));
  const request = requests.length === 1 ? requests[0] : undefined;
  const unasked = asked.length === 0;
  if (personal) return { ...await personalReads(ctx.org_id, personal, audience), requesterIds, askedBy, request, requests, unasked };
  if (!audience) return undefined;
  const [view] = (await db.execute(sql`SELECT ${fullWorkspaceViewForAudienceSql(audience)} AS full,
    EXISTS (SELECT 1 FROM spaces dm WHERE dm.org_id = ${ctx.org_id} AND dm.id = ${audience.conversationId}
      AND dm.type = 'dm') AS direct`)).rows as Array<{ full: boolean; direct: boolean }>;
  const lookups = view?.full !== true ? 'none'
    : view.direct && ownerId && audience.readerIds.includes(ownerId) && audience.readerIds.every((id) => id === agentUserId || id === ownerId) ? 'all' : 'members';
  return { audience, lookups, requesterIds, askedBy, request, requests, unasked };
}

/**
 * A personal agent's readers: its owner as well as whoever reads the answer.
 * Nobody known, so nothing at all, once its owner may not use it. `lookups`
 * is never `all`: the tools that would open can't be held to its owner.
 */
async function personalReads(orgId: string, personal: PersonalAgent, place: DeftyAudience | undefined): Promise<RoomReads> {
  // `ownerId` is an active owner, admin or member, or null (agent-owner-rule.ts).
  const own: DeftyAudience = {
    orgId, conversationId: NOT_ONE_ROOM, askerId: personal.userId, shared: true, agentProjectScopes: [],
    readerIds: personal.ownerId ? [personal.userId, personal.ownerId].sort() : [], narrowReaderIds: personal.ownerId ? [personal.userId] : [],
  };
  const audience = !personal.ownerId ? own : place?.readerIds.includes(personal.ownerId) ? place : combineAudiences([place, own])!;
  const [view] = (await db.execute(sql`SELECT ${fullWorkspaceViewForAudienceSql(audience)} AS full`)).rows as Array<{ full: boolean }>;
  return { personal, audience, lookups: view?.full === true ? 'members' : 'none' };
}

/** Who reads the answer a stored proposal of a personal agent belongs to, now: its request's place, or the message it cites. */
export async function loadActionReads(
  orgId: string, employeeId: string, personal: PersonalAgent, action: { eventId: string | null; messageId: string | null },
): Promise<RoomReads> {
  const [event] = action.eventId ? await db.select(requestColumns).from(agentChannelEvents)
    .where(and(eq(agentChannelEvents.org_id, orgId), eq(agentChannelEvents.agent_employee_id, employeeId), eq(agentChannelEvents.id, action.eventId))) : [];
  const [message] = !event && action.messageId ? await db.select({ spaceId: messages.space_id }).from(messages)
    .where(and(eq(messages.org_id, orgId), eq(messages.id, action.messageId))) : [];
  const spaceId = event?.space_id ?? message?.spaceId;
  const place = combineAudiences([
    event && event.document_id !== null ? await documentCommentAudience(orgId, event.document_id, personal.userId) : undefined,
    await roomAudienceForSpaces(orgId, [spaceId], personal.userId),
    event && !spaceId && event.task_id ? await taskAudience(orgId, event.task_id, personal.userId) : undefined,
  ]);
  const requesterIds = event?.actor_user_id ? [event.actor_user_id] : personal.ownerId ? [personal.ownerId] : [];
  return { ...await personalReads(orgId, personal, place), requesterIds, askedBy: requesterIds, request: event, requests: event ? [event] : [] };
}

/** On agent_actions: a trigger from the place where the agent was asked `eventId`, also when that is answered by now. Nobody reads a trigger's answer in a document. */
export const triggerFromPlaceOfSql = (eventId: string): SQL => sql`EXISTS (SELECT 1 FROM agent_channel_events
  WHERE ${agentChannelEvents.id} = ${eventId} AND ${agentChannelEvents.org_id} = ${agentActions.org_id} AND ${agentChannelEvents.agent_employee_id} = ${agentActions.agent_employee_id}
    AND ${requestDocumentSql} IS NULL AND CASE WHEN ${requestSpaceSql} IS NOT NULL THEN ${triggerSpaceSql} = ${requestSpaceSql}
      ELSE ${triggerSpaceSql} IS NULL AND ${triggerTaskSql} = ${requestTaskSql} END)`;

/**
 * On agent_actions: anything but a trigger that has to wait. Its answer and the others in hand are seldom read by the
 * same people, and each would hold the other. So it is offered while the agent has nothing else in hand, and to a call
 * that names its request only when both came from the same place.
 */
function triggerTurnSql(ctx: Pick<ToolContext, 'room' | 'named_event_id'>): SQL {
  if (!ctx.named_event_id && !ctx.room?.requests?.length) return sql`true`;
  const turn = !ctx.named_event_id ? triggerInHandSql : ctx.room?.request?.id === ctx.named_event_id ? triggerFromPlaceOfSql(ctx.named_event_id) : sql`false`;
  return sql`(${agentActions.action} <> 'trigger_dispatch' OR ${triggerWithoutPlaceSql} OR ${turn})`;
}

/**
 * Which of the agent's waiting work it is offered while it works on a
 * request: its single identified claim, work from a room or on a task every
 * reader can see, and its check-ins. The rest, also a webhook's call or a
 * newcomer, whose details are for members, is not claimed and comes back
 * once the request is done.
 */
export function workForRoomSql(ctx: Pick<ToolContext, 'room' | 'named_event_id'>): SQL {
  const audience = sharedAudience(ctx.room?.audience);
  if (!audience) return triggerTurnSql(ctx);
  return sql`(${triggerTurnSql(ctx)} AND (${agentActions.action} = 'heartbeat_tick'
    OR ${ctx.room?.request ? sql`EXISTS (SELECT 1 FROM agent_channel_events own_work
      WHERE own_work.org_id = ${agentActions.org_id} AND own_work.agent_employee_id = ${agentActions.agent_employee_id} AND ${requestInHandSql('own_work')}
        AND own_work.id = ${ctx.room.request.id}
        AND (own_work.id = ${agentActions.channel_event_id} OR own_work.payload->>'pending_action_id' = ${agentActions.id}
          OR (own_work.source_kind = 'message' AND own_work.source_id = ${agentActions.message_id})))` : sql`false`}
    OR (${agentActions.message_id} IS NULL AND ${triggerSpaceSql} IS NOT NULL AND ${roomReadableByAudienceSql(audience, triggerSpaceSql, sql`${agentActions.org_id}`)})
    OR ${workSourceVisibleSql(ctx)}))`;
}

/** Having claimed a work item is not enough to use it to edit a document. */
export function workSourceVisibleSql(ctx: Pick<ToolContext, 'room'>): SQL {
  const audience = sharedAudience(ctx.room?.audience);
  if (!audience) return sql`true`;
  return sql`(EXISTS (SELECT 1 FROM messages work_message WHERE work_message.id = ${agentActions.message_id} AND work_message.org_id = ${agentActions.org_id}
      AND NOT work_message.is_deleted AND ${roomReadableByAudienceSql(audience, sql.raw('work_message.space_id'), sql.raw('work_message.org_id'))})
    OR (${agentActions.message_id} IS NULL AND EXISTS (SELECT 1 FROM tasks work_task WHERE work_task.id = coalesce(${triggerTaskSql}, ${agentActions.params}->>'task_id') AND work_task.org_id = ${agentActions.org_id}
      AND NOT work_task.is_deleted AND ${taskVisibleToAudienceSql(audience, taskAliasColumns('work_task'))})))`;
}
