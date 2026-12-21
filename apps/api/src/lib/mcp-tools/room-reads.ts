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
 * the agent keeps its normal access, within what the owner may see too.
 *
 * What this does not do: it limits what the server hands out, not what the
 * agent says. An agent can repeat something it learned earlier in another
 * room (docs/agent-bridge.md tells the owner so).
 */
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { agentActions, agentChannelEvents, agentEmployees } from '@deft/db/schema';
import { db } from '../db.js';
import { fullWorkspaceViewForAudienceSql, roomReadableByAudienceSql, sharedAudience, taskVisibleToAudienceSql } from '../defty-audience.js';
import { taskAliasColumns } from '../task-visibility.js';
import { roomAudienceForSpaces } from './cited-message.js';
import type { RoomReads, ToolContext } from './types.js';

/** What a refused lookup answers while others read the request being worked on. */
export const ROOM_LOOKUP_REFUSAL = 'This lookup is not available here, because not everyone who can read this conversation may be allowed to see what it shows; your owner can ask you for it in a direct message instead.';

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
  // Names tasks, which can be restricted.
  module_record_task_links: 'direct',
  team_get: 'direct',
  team_context: 'direct',
  team_workload: 'direct',
  events_query: 'direct',
  mention_attention_list: 'direct',
  work_record_get: 'direct',
  capability_list: 'direct',
  capability_get: 'direct',
  app_binding_invoke: 'direct',
  app_run_get: 'direct',
  app_runtime_action_list: 'direct',
  app_runtime_action_get: 'direct',
  // Proposals for a person to review, and their state.
  app_action_batch_propose: 'work',
  app_action_batch_get: 'work',
  app_action_batch_cancel: 'work',
  renew_work_lease: 'work',
  cancel_work_lease: 'work',
  ping_alive: 'work',
  mention_attention_acknowledge: 'work',
};

/** The refusal for the read tool `toolName` with these readers, or null when it runs. */
export function roomLookupRefusal(toolName: string, room: RoomReads | undefined): string | null {
  if (!room || room.lookups === 'all') return null;
  const place = READ_TOOL_PLACES[toolName] ?? 'direct';
  return place === 'held' || place === 'work' || (place === 'members' && room.lookups === 'members') ? null : ROOM_LOOKUP_REFUSAL;
}

type Caller = Pick<ToolContext, 'org_id' | 'employee_id' | 'channel_event_id'>;

/** Who reads the answer of the request this call works on, now; undefined when it works on none. */
export async function loadRoomReads(ctx: Caller): Promise<RoomReads | undefined> {
  if (!ctx.channel_event_id) return undefined;
  const requests = await db.select({
    agent_user_id: agentEmployees.user_id,
    owner_id: agentEmployees.created_by,
    // A blank column never hides the room the payload names.
    space_id: sql<string | null>`coalesce(nullif(btrim(${agentChannelEvents.space_id}), ''), nullif(btrim(${agentChannelEvents.payload}->>'space_id'), ''))`,
  }).from(agentChannelEvents)
    .innerJoin(agentEmployees, and(eq(agentEmployees.id, agentChannelEvents.agent_employee_id), eq(agentEmployees.org_id, agentChannelEvents.org_id)))
    .where(and(
      eq(agentChannelEvents.id, ctx.channel_event_id),
      eq(agentChannelEvents.org_id, ctx.org_id),
      eq(agentChannelEvents.agent_employee_id, ctx.employee_id),
    ));
  if (!requests[0]) return undefined;
  const { agent_user_id: agentUserId, owner_id: ownerId } = requests[0];
  const audience = await roomAudienceForSpaces(ctx.org_id, requests.map((request) => request.space_id), agentUserId);
  if (!audience) return undefined;
  const [view] = (await db.execute(sql`SELECT ${fullWorkspaceViewForAudienceSql(audience)} AS full`)).rows as Array<{ full: boolean }>;
  if (view?.full !== true) return { audience, lookups: 'none' };
  return { audience, lookups: audience.readerIds.every((id) => id === agentUserId || id === ownerId) ? 'all' : 'members' };
}

/**
 * Which of the agent's waiting work it is offered while it works on a
 * request: work from a room, or on a task, every reader can see, and its
 * check-ins. The rest is not claimed and comes back once the request is done.
 */
export function workForRoomSql(ctx: Pick<ToolContext, 'room'>): SQL {
  const audience = sharedAudience(ctx.room?.audience);
  if (!audience) return sql`true`;
  return sql`(${agentActions.action} = 'heartbeat_tick'
    OR EXISTS (SELECT 1 FROM messages work_message WHERE work_message.id = ${agentActions.message_id} AND work_message.org_id = ${agentActions.org_id}
      AND ${roomReadableByAudienceSql(audience, sql.raw('work_message.space_id'), sql.raw('work_message.org_id'))})
    OR EXISTS (SELECT 1 FROM tasks work_task WHERE work_task.id = ${agentActions.params}->>'task_id' AND work_task.org_id = ${agentActions.org_id}
      AND ${taskVisibleToAudienceSql(audience, taskAliasColumns('work_task'))}))`;
}
