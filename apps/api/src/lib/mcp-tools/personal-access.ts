/**
 * What a member's own Claude or Codex may use, and the one check before it
 * writes (lib/personal-agents.ts).
 *
 * It gets at most what its owner may see at that moment. Its owner is
 * therefore always one of the readers its lookups and targets are held to
 * (room-reads.ts loadRoomReads), also outside any request, and a tool that
 * can't be held that way is refused. In a room the other readers count too.
 *
 * A write that waits for its owner's approval is checked when it is proposed
 * and again when it runs (personalActionRefusal). A write that lands without
 * one is also held to its place: everyone who can read the place must be
 * among the readers the lookups were held to. So a message goes to the room
 * the question came from, and never from the direct message with its owner to
 * a room.
 */
import { and, eq, sql } from 'drizzle-orm';
import { agentActions, agentEmployees, messages, spaceMembers, spaces } from '@deft/db/schema';
import { db } from '../db.js';
import { deftyConversationAudience } from '../defty-audience.js';
import { currentEmployeeOwnerSql } from '../agent-owner-rule.js';
import { isPersonalAgentSql } from '../personal-agent-rule.js';
import type { ToolContext } from './types.js';

export const PERSONAL_TOOL_REFUSAL = 'Personal agents can’t use this.';
export const PERSONAL_PLACE_REFUSAL = 'A personal agent can only write where it was asked. Ask it in that room.';
export const PERSONAL_NOTHING = 'This personal agent can’t do anything now. Its owner may have lost access, or personal agents are off.';

/**
 * Every tool an agent's key can name, and what a personal agent gets of it:
 * - `limited`: it runs, held to its owner and to everyone who reads the answer.
 * - `own`: it reads and changes only the agent's own work and logs.
 * - `refused`: it can't be limited that way, or it is a tool connection, an
 *   App or app records, which a personal agent has none of.
 * A tool that is not here is refused (test/personal-agent-tools.test.ts fails
 * until someone decides).
 */
export const PERSONAL_TOOLS: Readonly<Record<string, 'limited' | 'own' | 'refused'>> = {
  platform_context: 'limited', memory_recall: 'limited', memory_list: 'limited',
  task_query: 'limited', task_detail: 'limited', project_progress: 'limited',
  messages_search: 'limited', thread_fetch: 'limited', fetch_unread: 'limited', poll_pending_work: 'limited',
  attachment_list: 'limited', attachment_read: 'limited', space_memory_get: 'limited',
  member_list: 'limited', team_list: 'limited',
  document_search: 'limited', document_get: 'limited', sheet_read_range: 'limited', drive_list: 'limited',
  native_mentions_search: 'limited', native_mentions_resolve: 'limited',

  task_create: 'limited', task_update: 'limited', message_post: 'limited', send_message: 'limited',
  space_memory_set: 'limited', memory_write: 'limited', memory_update: 'limited', wiki_create: 'limited', wiki_update: 'limited',
  document_send: 'limited', document_create: 'limited', document_comment: 'limited', document_edit: 'limited', sheet_write_cells: 'limited',
  record_progress: 'limited', request_human_approval: 'limited', work_item_close: 'limited',

  renew_work_lease: 'own', cancel_work_lease: 'own', ping_alive: 'own', delegation_self_report: 'own',
  record_conversation_turn: 'own', record_decision: 'own', record_outcome: 'own', record_reasoning_step: 'own', record_action_attempt: 'own',

  // Lookups over the whole workspace that no reader check narrows.
  team_get: 'refused', team_context: 'refused', team_workload: 'refused', events_query: 'refused',
  mention_attention_list: 'refused', mention_attention_acknowledge: 'refused',
  work_record_get: 'refused', work_record_upsert: 'refused', workspace_plan_import: 'refused',
  request_external_decision: 'refused', report_external_outcome: 'refused',
  // Apps, app records and connected tools.
  module_list: 'refused', module_schema_get: 'refused', module_record_search: 'refused', module_record_query: 'refused',
  module_record_get: 'refused', module_record_incoming: 'refused', module_record_latest_related: 'refused', module_record_task_links: 'refused',
  module_record_create: 'refused', module_record_bulk_create: 'refused', module_record_update: 'refused', module_record_archive: 'refused',
  module_record_task_link: 'refused', module_record_task_unlink: 'refused',
  capability_list: 'refused', capability_get: 'refused', app_binding_invoke: 'refused', app_run_get: 'refused',
  app_runtime_action_list: 'refused', app_runtime_action_get: 'refused',
  app_action_batch_propose: 'refused', app_action_batch_get: 'refused', app_action_batch_cancel: 'refused',
  app_private_resource_read: 'refused', app_private_resource_search: 'refused', app_private_resource_cite: 'refused',
};

export function personalToolAllowed(tool: string): boolean {
  return Object.hasOwn(PERSONAL_TOOLS, tool) && PERSONAL_TOOLS[tool] !== 'refused';
}

/** Stored proposals that carry another name than the tool that made them. */
const TOOL_OF_ACTION: Readonly<Record<string, string>> = {
  create_document: 'document_create', edit_document: 'document_edit', comment_on_document: 'document_comment', add_task_comment: 'task_update',
};

export type PersonalAgent = { userId: string; ownerId: string | null };

/** The agent and who may use it now, when it is a personal one. A missing employee reads as a personal one nobody may use. */
export async function loadPersonalAgent(orgId: string, employeeId: string): Promise<PersonalAgent | null> {
  const [row] = await db.select({
    userId: agentEmployees.user_id, ownerId: currentEmployeeOwnerSql(orgId), marked: isPersonalAgentSql(agentEmployees.heartbeat_overrides),
  }).from(agentEmployees).where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, employeeId))).limit(1);
  if (!row) return { userId: '', ownerId: null };
  return row.marked ? { userId: row.userId, ownerId: row.ownerId } : null;
}

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const fields = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});

const ROOM_WRITES = new Set(['send_message', 'message_post', 'document_send', 'space_memory_set']);

async function bothSeated(orgId: string, spaceId: string, agent: PersonalAgent): Promise<boolean> {
  const rows = await db.select({ userId: spaceMembers.user_id }).from(spaceMembers)
    .innerJoin(spaces, and(eq(spaces.id, spaceMembers.space_id), eq(spaces.org_id, orgId), eq(spaces.is_archived, false)))
    .where(and(eq(spaceMembers.space_id, spaceId), sql`${spaceMembers.user_id} in (${agent.userId}, ${agent.ownerId})`));
  return new Set(rows.map((row) => row.userId)).size === 2;
}

/**
 * The rooms a call writes to that every reader of them sees: for a message, a
 * file sent to a room, or a room's notes. Every place the arguments name
 * counts, since a tool may read another field than the one it documents. Null
 * for any other tool, and `missing` when a place is absent or not there.
 */
async function roomsWrittenTo(tool: string, args: Record<string, unknown>, orgId: string, agent: PersonalAgent): Promise<string[] | 'missing' | null> {
  if (!ROOM_WRITES.has(tool)) return null;
  const target = fields(args.target);
  const named = (...values: unknown[]) => [...new Set(values.map(text).filter(Boolean))];
  const rooms = new Set(named(args.resolved_space_id, target.space_id, args.space_id, args.target_space_id));
  for (const thread of named(target.thread_id, args.thread_id, args.parent_id, args.resolved_parent_id)) {
    const [parent] = await db.select({ spaceId: messages.space_id }).from(messages)
      .where(and(eq(messages.id, thread), eq(messages.org_id, orgId), eq(messages.is_deleted, false))).limit(1);
    if (!parent) return 'missing';
    rooms.add(parent.spaceId);
  }
  // A person: only its owner, in the direct message that is there from the start.
  for (const person of named(target.user_id, args.user_id, args.target_user_id)) {
    if (person !== agent.ownerId) return 'missing';
    const [dm] = await db.select({ id: spaces.id }).from(spaces).where(and(
      eq(spaces.org_id, orgId), eq(spaces.type, 'dm'), eq(spaces.is_archived, false),
      sql`(select count(*) from space_members seat where seat.space_id = ${spaces.id}) = 2`,
      sql`(select count(*) from space_members seat where seat.space_id = ${spaces.id} and seat.user_id in (${agent.userId}, ${agent.ownerId})) = 2`,
    )).limit(1);
    if (!dm) return 'missing';
    rooms.add(dm.id);
  }
  return rooms.size > 0 ? [...rooms] : 'missing';
}

/** Before every write of a personal agent, on top of the checks of its target in room-writes.ts. Null when it may go on. */
export async function personalWriteRefusal(
  tool: string, args: Record<string, unknown>, ctx: Pick<ToolContext, 'org_id' | 'employee_id' | 'room'>,
): Promise<string | null> {
  const agent = ctx.room?.personal;
  if (!agent) return null;
  if (!personalToolAllowed(tool)) return PERSONAL_TOOL_REFUSAL;
  if (!agent.ownerId) return PERSONAL_NOTHING;
  // A progress note shows on the task, to everyone who sees the task.
  if (tool === 'record_progress' && text(args.task_id) && ctx.room!.request?.task_id !== text(args.task_id)) return PERSONAL_PLACE_REFUSAL;
  const rooms = await roomsWrittenTo(tool, args, ctx.org_id, agent);
  if (rooms === null) return null;
  if (rooms === 'missing') return PERSONAL_PLACE_REFUSAL;
  const held = new Set([...ctx.room!.audience.readerIds, agent.userId]);
  for (const room of rooms) {
    if (!(await bothSeated(ctx.org_id, room, agent))) return PERSONAL_PLACE_REFUSAL;
    // A file only goes to a room once its owner has approved it.
    if (tool === 'document_send') continue;
    const readers = (await deftyConversationAudience(ctx.org_id, room, agent.userId)).readerIds;
    if (readers.length === 0 || !readers.every((reader) => held.has(reader))) return PERSONAL_PLACE_REFUSAL;
  }
  return null;
}

/**
 * The same checks for a proposal of a personal agent, at the moment it runs
 * after its owner approved it: against its owner's access and the readers of
 * the place it was asked in, as they are now. Null for any other agent.
 */
export async function personalActionRefusal(orgId: string, actionId: string): Promise<string | null> {
  const [row] = await db.select({
    action: agentActions.action, params: agentActions.params, employeeId: agentActions.agent_employee_id,
    eventId: agentActions.channel_event_id, messageId: agentActions.message_id,
  }).from(agentActions).where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId))).limit(1);
  if (!row?.employeeId) return null;
  const agent = await loadPersonalAgent(orgId, row.employeeId);
  if (!agent) return null;
  if (!agent.ownerId) return PERSONAL_NOTHING;
  const tool = TOOL_OF_ACTION[row.action] ?? row.action;
  const { loadActionReads } = await import('./room-reads.js');
  const { roomWriteRefusal } = await import('./room-writes.js');
  const room = await loadActionReads(orgId, row.employeeId, agent, row);
  const [employee] = await db.select({ slug: agentEmployees.slug }).from(agentEmployees)
    .where(and(eq(agentEmployees.id, row.employeeId), eq(agentEmployees.org_id, orgId))).limit(1);
  const ctx: ToolContext = { org_id: orgId, employee_id: row.employeeId, employee_slug: employee?.slug ?? '', trust_level: 'conservative', room };
  // A copy: the check may settle a drive, which only a new proposal keeps.
  const params = { ...fields(row.params) };
  return await personalWriteRefusal(tool, params, ctx) ?? await roomWriteRefusal(tool, params, ctx);
}
