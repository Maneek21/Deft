/**
 * Schedules that start an agent (agent_schedules, upgrade 0.3.0-preview.172.5).
 *
 * A run posts the saved prompt in the chosen room as the schedule's owner,
 * mentioning the agent and marked `metadata.schedule`. From there it is an
 * ordinary question: delivery, access, the daily limit, approvals and the
 * answer's thread are those of any mention, for a person's own program as for
 * an agent that polls.
 *
 * Whose schedules an agent has is decided by whoSchedules, and checked by
 * manageSchedules on every change and again on every run. A member's own Claude
 * or Codex (lib/personal-agents.ts) has none. Another agent that answers only
 * its owner has schedules of that owner only. On a shared agent each owner and
 * admin of the workspace has their own, and may pause or delete, but never edit
 * or start, another's: that would put words in that person's mouth.
 *
 * A webhook of the agent that the same person made can start a schedule too. It
 * posts the same prompt. What the caller sent goes along as a file marked as
 * coming from outside (agent-schedule-outside-data.ts), never in the message.
 */
import { createHash, randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, lte, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { agentSchedules, type AgentScheduleRow } from '@deft/db/agent-schedules';
import {
  agentEmployees, agentWebhooks, attachmentDerivatives, files, messageAttachments, messages, orgMembers, spaceMembers, spaces, users,
} from '@deft/db/schema';
import { canActorInvokeEmployee } from './agent-access-policy.js';
import { unansweredWorkSql } from './agent-daily-limit.js';
import { manageAgent, refuseAgentManagement, type AgentManagementResult, type AgentManagementTx, type ManagedAgent, type ManagementActor } from './agent-management.js';
import { emitCurrentMessageToSpaceViewers } from './agent-message-run-details.js';
import { currentEmployeeOwnerSql } from './agent-owner-rule.js';
import { personalEmployeeSql } from './agent-personal-program.js';
import { isPostMessagesOnly } from './agent-posting-only.js';
import { personalAgentRowSql } from './personal-agent-rule.js';
import { OUTSIDE_DATA_FILENAME, outsideDataFile, type OutsideData } from './agent-schedule-outside-data.js';
import { nextScheduleRun, type ScheduleTiming } from './agent-schedule-time.js';
import { processAttachment } from './attachment-processor.js';
import { privateDeftySpaceSql } from './app-private-defty-message-guard.js';
import { db } from './db.js';
import { localFileStore } from './file-store.js';
import { DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { enqueueAgentEmployeeMessageJobs } from './dispatch-agent-message.js';
import { employeeCanAccessSpace } from './mcp-tools/employee-space-access.js';
import { announcingMessage, enqueueMessageAlerts } from './message-alerts.js';
import { getMessageAttachments } from './message-attachments.js';
import { emitVisibleNotifications } from './notification-delivery.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { enqueue, QUEUE_NAMES, type QueueExecutor } from './queues.js';
import { readableSpaceSql } from './space-membership.js';
import { getIO } from '../socket.js';

const DAY_MS = 24 * 60 * 60_000;
export const SCHEDULE_DAYS = 90;
const END_NOTICE_DAYS = 7;
/** A run missed while Deft was down is still made, once, until it is this late. */
const LATEST_MS = 60 * 60_000;
export const MAX_SCHEDULES_PER_AGENT = 20;
const SCAN_BATCH = 100;
const ROOM_TYPES = ['public', 'private', 'dm', 'group_dm'] as const;

/** What its own person is told. */
const STOPPED = {
  room: 'You or the agent can no longer post in its room. Choose another room, then resume it.',
  owner_left: 'You left the workspace or became a guest.',
  agent_owner: 'The agent has a new owner, or its owner left.',
  agent_gone: 'The agent was removed, or it can only post messages now.',
  not_allowed: 'You can no longer use or manage this agent.',
  personal: 'The agent answers only its owner now, and such an agent has no schedules.',
} as const;
export type StopReason = keyof typeof STOPPED;
/** The same for another manager, where the words above speak to its own person. */
const STOPPED_FOR_OTHERS: Partial<Record<StopReason, string>> = {
  room: 'The person it belongs to or the agent can no longer post in its room.',
  owner_left: 'The person it belongs to left the workspace or became a guest.',
  not_allowed: 'The person it belongs to can no longer use or manage this agent.',
};
const stopText = (reason: string | null, mine = true) =>
  (mine ? undefined : STOPPED_FOR_OTHERS[reason as StopReason]) ?? STOPPED[reason as StopReason] ?? 'It could not run.';

export type ScheduleChanges = Partial<ScheduleTiming & { space_id: string; prompt: string; webhook_id: string | null }>;
type Person = { userId: string; orgId: string };

/** Setting, changing or starting a schedule gives the agent work, so it needs what giving it work needs. */
const mayGiveWork = (person: Person, employeeId: string): ManagementActor => ({
  ...person, memberAccess: 'creator', requiresOwner: true, startsWorkFor: employeeId, changes: { schedule: true },
});
/** Looking at an agent's schedules and stopping one. */
const mayManage = (person: Person): ManagementActor => ({ ...person, memberAccess: 'creator', changes: { schedule: true } });

const NOT_OFFERED = { status: 404, code: 'NOT_FOUND', error: 'This agent has no schedules.' } as const;

/**
 * Whose schedules an agent has: nobody's on a member's own Claude or Codex, which carries the server's mark; its current
 * owner's on any other agent that answers only them; those of each owner and admin on a shared one.
 */
export function whoSchedules(agent: Pick<ManagedAgent, 'personal' | 'personalAgent'>): 'nobody' | 'its owner' | 'owners and admins' {
  return agent.personalAgent ? 'nobody' : agent.personal ? 'its owner' : 'owners and admins';
}
/** What whoSchedules needs, on agent_employees. */
const kindOfAgent = () => ({ personal: personalEmployeeSql(), personalAgent: personalAgentRowSql });

async function hasNoSchedules(orgId: string, employeeId: string): Promise<boolean> {
  const [agent] = await db.select(kindOfAgent()).from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, employeeId))).limit(1);
  return agent !== undefined && whoSchedules(agent) === 'nobody';
}

/**
 * manageAgent, which lets nobody but its owner through to an agent that answers only them. It also admits the member who
 * made a shared agent, who is refused here: its schedules are for owners and admins, as its other settings are.
 */
async function manageSchedules<T>(actor: ManagementActor, employeeId: string, work: (tx: AgentManagementTx, agent: ManagedAgent) => Promise<T>): Promise<AgentManagementResult<T>> {
  // Asked first, so everybody gets this answer, and again under the agent's lock.
  if (await hasNoSchedules(actor.orgId, employeeId)) return { ok: false, ...NOT_OFFERED };
  return manageAgent(actor, employeeId, async (tx, agent) => {
    const who = whoSchedules(agent);
    if (who === 'nobody') return refuseAgentManagement(NOT_OFFERED);
    if (who === 'owners and admins') {
      // manageAgent holds this row.
      const [admin] = await tx.select({ id: orgMembers.id }).from(orgMembers).where(and(
        eq(orgMembers.org_id, actor.orgId), eq(orgMembers.user_id, actor.userId), inArray(orgMembers.role, ['owner', 'admin']))).limit(1);
      if (!admin) return refuseAgentManagement({ status: 403, code: 'FORBIDDEN', error: 'Only owners and admins can schedule a shared agent.' });
    }
    return work(tx, agent);
  });
}

type ScheduleKey = Pick<AgentScheduleRow, 'id' | 'org_id' | 'agent_employee_id' | 'owner_user_id'>;
const scheduleKey = { id: agentSchedules.id, org_id: agentSchedules.org_id, agent_employee_id: agentSchedules.agent_employee_id, owner_user_id: agentSchedules.owner_user_id };

const live = (orgId: string, ...more: Array<SQL | undefined>) => and(eq(agentSchedules.org_id, orgId), isNull(agentSchedules.deleted_at), ...more);

/** What the run and the settings both need to know of the agent, under manageAgent's locks. */
async function loadAgent(tx: AgentManagementTx, orgId: string, employeeId: string) {
  const [agent] = await tx.select({
    id: agentEmployees.id, name: agentEmployees.name, user_id: agentEmployees.user_id, created_by: agentEmployees.created_by,
    runtime_kind: agentEmployees.runtime_kind, heartbeat_overrides: agentEmployees.heartbeat_overrides, project_ids: agentEmployees.project_ids,
    disabled_tools: agentEmployees.disabled_tools, is_deleted: agentEmployees.is_deleted, owner: currentEmployeeOwnerSql(orgId),
    own_program: personalEmployeeSql(),
  }).from(agentEmployees).where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, employeeId))).limit(1);
  return agent && !agent.is_deleted && agent.runtime_kind !== DEFTY_SYSTEM_RUNTIME_KIND && !isPostMessagesOnly(agent.disabled_tools) ? agent : null;
}
type StartableAgent = NonNullable<Awaited<ReturnType<typeof loadAgent>>>;

/**
 * The room, when both can post in it now. Its row is held, so a membership or
 * the room cannot go before this commits: shared to save a schedule, and as a
 * new message holds it to post one. The person and the agent are held first,
 * here as when somebody leaves the room (removeSpaceMember in routes/spaces.ts).
 */
async function lockSharedRoom(tx: AgentManagementTx, person: Person, agent: StartableAgent, spaceId: string | null, hold: 'share' | 'update' = 'share') {
  if (!spaceId) return null;
  const [room] = await tx.select({ id: spaces.id, type: spaces.type, sealed: privateDeftySpaceSql(sql.raw('spaces.org_id'), sql.raw('spaces.id')) })
    .from(spaces).where(and(eq(spaces.id, spaceId), eq(spaces.org_id, person.orgId), eq(spaces.is_archived, false), inArray(spaces.type, [...ROOM_TYPES])))
    .for(hold);
  if (!room || room.sealed) return null;
  const [seat] = await tx.select({ id: spaceMembers.id }).from(spaceMembers)
    .where(and(eq(spaceMembers.space_id, spaceId), eq(spaceMembers.user_id, person.userId))).limit(1);
  // A paused agent keeps its questions, so a pause does not end its schedules.
  return seat && await employeeCanAccessSpace(agent.id, person.orgId, spaceId, { executor: tx, forDeliveryNotice: true }) ? room : null;
}

/** The person's own webhook of this agent: whoever holds another's key could otherwise post as them. */
async function ownWebhook(tx: AgentManagementTx, person: Person, employeeId: string, webhookId: string) {
  const [hook] = await tx.select({ id: agentWebhooks.id }).from(agentWebhooks).where(and(
    eq(agentWebhooks.org_id, person.orgId), eq(agentWebhooks.id, webhookId), eq(agentWebhooks.agent_employee_id, employeeId),
    eq(agentWebhooks.created_by, person.userId), eq(agentWebhooks.enabled, true))).for('share');
  return Boolean(hook);
}
async function requireOwnWebhook(tx: AgentManagementTx, person: Person, employeeId: string, webhookId: string | null | undefined) {
  if (webhookId && !await ownWebhook(tx, person, employeeId, webhookId)) {
    throw new ScheduleRefusal(400, 'WEBHOOK_UNAVAILABLE', 'Choose a webhook that you made for this agent.');
  }
}

const noRoom = () => new ScheduleRefusal(400, 'ROOM_UNAVAILABLE', 'Choose a room that both you and the agent can post in.');

export class ScheduleRefusal extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, readonly code: string, message: string) { super(message); }
}

/** The answer of manageSchedules, or its refusal as this file's own. */
async function managed<T>(actor: ManagementActor, employeeId: string, work: Parameters<typeof manageSchedules<T>>[2]): Promise<T> {
  const result = await manageSchedules(actor, employeeId, work);
  if (!result.ok) throw new ScheduleRefusal(result.status, result.code, result.error);
  return result.value;
}

const notFound = () => new ScheduleRefusal(404, 'NOT_FOUND', 'Schedule not found');

async function agentOf(orgId: string, scheduleId: string): Promise<string> {
  const [found] = await db.select({ employeeId: agentSchedules.agent_employee_id }).from(agentSchedules)
    .where(live(orgId, eq(agentSchedules.id, scheduleId))).limit(1);
  if (!found) throw notFound();
  return found.employeeId;
}

async function lockSchedule(tx: AgentManagementTx, orgId: string, scheduleId: string): Promise<AgentScheduleRow | undefined> {
  const [row] = await tx.select().from(agentSchedules).where(live(orgId, eq(agentSchedules.id, scheduleId))).for('update');
  return row;
}

async function requireAgent(tx: AgentManagementTx, person: Person, employeeId: string): Promise<StartableAgent> {
  const [human] = await tx.select({ id: users.id }).from(users).where(and(eq(users.id, person.userId), eq(users.kind, 'human'))).limit(1);
  if (!human) return refuseAgentManagement({ status: 403, code: 'FORBIDDEN', error: 'Only people can schedule an agent.' });
  const agent = await loadAgent(tx, person.orgId, employeeId);
  if (!agent) throw new ScheduleRefusal(409, 'AGENT_UNAVAILABLE', 'This agent cannot be started by a schedule.');
  // Managing a shared agent does not include asking it: its Access page says who may.
  if (!await canActorInvokeEmployee(person.orgId, agent, person.userId, tx)) {
    throw new ScheduleRefusal(403, 'AGENT_NOT_SHARED', 'You cannot use this agent. Its Access page says who can.');
  }
  return agent;
}

export async function createSchedule(person: Person, employeeId: string, fields: ScheduleTiming & { space_id: string; prompt: string; webhook_id?: string | null }) {
  return managed(mayGiveWork(person, employeeId), employeeId, async (tx) => {
    const agent = await requireAgent(tx, person, employeeId);
    if (!await lockSharedRoom(tx, person, agent, fields.space_id)) throw noRoom();
    await requireOwnWebhook(tx, person, employeeId, fields.webhook_id);
    // manageAgent holds the agent, so two creates count one after the other.
    const existing = await tx.select({ id: agentSchedules.id }).from(agentSchedules)
      .where(live(person.orgId, eq(agentSchedules.agent_employee_id, employeeId))).limit(MAX_SCHEDULES_PER_AGENT);
    if (existing.length === MAX_SCHEDULES_PER_AGENT) {
      throw new ScheduleRefusal(409, 'TOO_MANY_SCHEDULES', `An agent can have up to ${MAX_SCHEDULES_PER_AGENT} schedules. Delete one first.`);
    }
    const now = new Date();
    const [made] = await tx.insert(agentSchedules).values({
      ...fields, org_id: person.orgId, agent_employee_id: employeeId, owner_user_id: person.userId, agent_owner_user_id: agent.owner!,
      next_run_at: nextScheduleRun(fields, now), ends_at: new Date(now.getTime() + SCHEDULE_DAYS * DAY_MS),
    }).returning();
    return made!;
  });
}

/** A change by the person whose words the schedule posts. */
async function changeOwn(person: Person, scheduleId: string,
  change: (tx: AgentManagementTx, row: AgentScheduleRow, agent: StartableAgent) => Promise<Partial<AgentScheduleRow>>) {
  const employeeId = await agentOf(person.orgId, scheduleId);
  return managed(mayGiveWork(person, employeeId), employeeId, async (tx) => {
    const agent = await requireAgent(tx, person, employeeId);
    const row = await lockSchedule(tx, person.orgId, scheduleId);
    if (!row) throw notFound();
    if (row.owner_user_id !== person.userId) throw new ScheduleRefusal(403, 'FORBIDDEN', 'Only the person who made this schedule can change or start it.');
    const [saved] = await tx.update(agentSchedules).set({ ...await change(tx, row, agent), agent_owner_user_id: agent.owner! })
      .where(live(person.orgId, eq(agentSchedules.id, scheduleId))).returning();
    return saved!;
  });
}

export const editSchedule = (person: Person, scheduleId: string, changes: ScheduleChanges) => changeOwn(person, scheduleId, async (tx, row, agent) => {
  if (!await lockSharedRoom(tx, person, agent, changes.space_id ?? row.space_id)) throw noRoom();
  await requireOwnWebhook(tx, person, row.agent_employee_id, changes.webhook_id);
  return { ...changes, ...(row.status === 'active' ? { next_run_at: nextScheduleRun({ ...row, ...changes }, new Date()) } : {}) };
});

const refuseEnded = (row: AgentScheduleRow) => {
  if (row.status === 'ended' || row.ends_at <= new Date()) throw new ScheduleRefusal(409, 'SCHEDULE_ENDED', 'This schedule has ended. Press Keep going to use it again.');
};

export const resumeSchedule = (person: Person, scheduleId: string) => changeOwn(person, scheduleId, async (tx, row, agent) => {
  refuseEnded(row);
  if (!await lockSharedRoom(tx, person, agent, row.space_id)) throw noRoom();
  return { status: 'active', stop_reason: null, next_run_at: nextScheduleRun(row, new Date()) };
});

export const keepScheduleGoing = (person: Person, scheduleId: string) => changeOwn(person, scheduleId, async (tx, row, agent) => {
  const again = row.status === 'ended';
  if (again && !await lockSharedRoom(tx, person, agent, row.space_id)) throw noRoom();
  const now = new Date();
  return {
    ends_at: new Date(now.getTime() + SCHEDULE_DAYS * DAY_MS), end_notice_at: null,
    ...(again ? { status: 'active' as const, next_run_at: nextScheduleRun(row, now) } : {}),
  };
});

/** Anyone who may manage the agent can stop a schedule of it. */
async function stopManaged(person: Person, scheduleId: string, change: (row: AgentScheduleRow) => Partial<AgentScheduleRow>) {
  const employeeId = await agentOf(person.orgId, scheduleId);
  return managed(mayManage(person), employeeId, async (tx) => {
    const row = await lockSchedule(tx, person.orgId, scheduleId);
    if (!row) throw notFound();
    const [saved] = await tx.update(agentSchedules).set(change(row)).where(live(person.orgId, eq(agentSchedules.id, scheduleId))).returning();
    return saved!;
  });
}

export const pauseSchedule = (person: Person, scheduleId: string) =>
  stopManaged(person, scheduleId, (row) => row.status === 'active' ? { status: 'paused', next_run_at: null } : { status: row.status });
export const deleteSchedule = (person: Person, scheduleId: string) =>
  stopManaged(person, scheduleId, () => ({ deleted_at: new Date() }));

type SchedulesOf = { employeeIds: string[]; ownerId?: string };
const runningOf = (orgId: string, of: SchedulesOf) => live(orgId, inArray(agentSchedules.status, ['active', 'paused']),
  or(inArray(agentSchedules.agent_employee_id, of.employeeIds), of.ownerId ? eq(agentSchedules.owner_user_id, of.ownerId) : undefined));

/**
 * Holds these schedules, in the order of their ids. Two people who leave at the
 * same moment can each have schedules on the other's agent, so a departure
 * takes all of its rows here, before it stops them one reason after the other.
 */
export async function lockSchedulesInTx(tx: AgentManagementTx, orgId: string, of: SchedulesOf): Promise<void> {
  await tx.select({ id: agentSchedules.id }).from(agentSchedules).where(runningOf(orgId, of)).orderBy(agentSchedules.id).for('update');
}

export type StoppedSchedule = ScheduleKey & { reason: StopReason };
/**
 * Part of a departure, a takeover and the removal of an agent, in their
 * transactions: the schedules of these agents, and those the person has on
 * anybody's agent. Coming back starts none of them again. Pass what it returns
 * to tellSchedulesStopped after the commit.
 */
export async function stopSchedulesInTx(tx: AgentManagementTx, orgId: string, reason: StopReason, of: SchedulesOf): Promise<StoppedSchedule[]> {
  await lockSchedulesInTx(tx, orgId, of);
  const stopped = await tx.update(agentSchedules).set({ status: 'stopped', stop_reason: reason, next_run_at: null }).where(runningOf(orgId, of)).returning(scheduleKey);
  return stopped.map((schedule) => ({ ...schedule, reason }));
}

export async function tellSchedulesStopped(stopped: readonly StoppedSchedule[]): Promise<void> {
  for (const schedule of stopped) {
    await tellOwner(schedule, 'stopped', schedule.reason).catch(() => console.warn('[agent-schedules] an owner could not be told that a schedule stopped'));
  }
}

// ─── Runs ─────────────────────────────────────────────────────────────────

/** The schedule's own columns, named with their table: in a subquery a bare `org_id` would be that table's. */
const its = { org_id: sql.raw('agent_schedules.org_id'), agent_employee_id: sql.raw('agent_schedules.agent_employee_id'), last_message_id: sql.raw('agent_schedules.last_message_id') };

/** The delivery of the last run's message to the agent. */
const lastDelivery = (what: SQL, more: SQL = sql`true`) => sql`(select ${what} from agent_channel_events event
  where event.org_id = ${its.org_id} and event.agent_employee_id = ${its.agent_employee_id}
    and event.idempotency_key = 'message:' || ${its.last_message_id} || ':employee:' || ${its.agent_employee_id} and ${more})`;

/** Whether the last run still waits for its answer: its message is there, and the agent was not told of it yet or has not finished. */
const waitingSql = sql<boolean>`(exists (select from messages asked
    where asked.id = ${its.last_message_id} and asked.org_id = ${its.org_id} and not asked.is_deleted)
  and (exists ${lastDelivery(sql``, sql`event.status in ('pending', 'delivered', 'acknowledged', 'running', 'approval_pending')
      and ${unansweredWorkSql(sql`event`)} and not exists (select from agent_actions work where work.id = event.payload->>'pending_action_id'
        and work.org_id = event.org_id and work.approval_status <> 'pending')`)}
    or (not exists ${lastDelivery(sql``)} and exists (select from job_queue job
      where job.org_id = ${its.org_id} and job.name = 'agent-employee-message' and job.status in ('pending', 'running')
        and job.dedupe_key = 'agent-employee-message:' || ${its.last_message_id} || ':' || ${its.agent_employee_id}))))`;

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** A name inside a mention: neither the end of the mention nor its divider. */
const mentionLabel = (name: string) => escapeHtml(name).replace(/\|/g, '&#124;');

/** The prompt is text: it can format nothing and mention nobody but the agent. */
function promptMessage(agent: StartableAgent, prompt: string): string {
  const [first, ...rest] = prompt.trim().split(/\r?\n/).map(escapeHtml);
  return [`<@${agent.user_id}|${mentionLabel(agent.name)}> ${first}`, ...rest].map((line) => `<p>${line}</p>`).join('');
}

type Posted = { outcome: 'posted'; message: typeof messages.$inferSelect };
/** A run that a webhook started. `spaceId`: the schedule's room when the call was accepted, not known of an older call. Its message has one id however often the job runs, so it is posted once. */
type WebhookStart = { webhookId: string; spaceId: string | null | undefined; messageId: string; calledAt: Date; file: Buffer | null; storageKey: string };
type RunOutcome = Posted | { outcome: 'waiting' } | { outcome: 'none' } | { outcome: 'stopped'; reason: StopReason };

/** Posts the prompt, or says why not. The caller holds the schedule's row and saves what changed on it. */
async function postRun(tx: AgentManagementTx, row: AgentScheduleRow, webhook?: WebhookStart): Promise<RunOutcome> {
  const person = { userId: row.owner_user_id, orgId: row.org_id };
  const agent = await loadAgent(tx, row.org_id, row.agent_employee_id);
  if (!agent) return { outcome: 'stopped', reason: 'agent_gone' };
  if (agent.owner !== row.agent_owner_user_id) return { outcome: 'stopped', reason: 'agent_owner' };
  if (!await canActorInvokeEmployee(row.org_id, agent, row.owner_user_id, tx)) return { outcome: 'stopped', reason: 'not_allowed' };
  const room = await lockSharedRoom(tx, person, agent, row.space_id, 'update');
  if (!room) return { outcome: 'stopped', reason: 'room' };
  const [last] = await tx.select({ waiting: waitingSql }).from(agentSchedules).where(live(row.org_id, eq(agentSchedules.id, row.id)));
  if (last?.waiting) return { outcome: 'waiting' };

  const content = promptMessage(agent, row.prompt);
  const [message] = await tx.insert(messages).values({
    ...(webhook ? { id: webhook.messageId } : {}), org_id: row.org_id, space_id: room.id, user_id: row.owner_user_id, content,
    metadata: { schedule: { id: row.id, ...(webhook ? { started_by: 'webhook' } : {}) } },
  }).returning();
  if (!message) throw new Error('Schedule message insert returned no row');
  if (webhook?.file) await attachOutsideData(tx, message, webhook.file, webhook.storageKey);
  await enqueueMessageAlerts(tx, {
    orgId: row.org_id, spaceId: room.id, messageId: message.id, senderId: row.owner_user_id, mentionedUserIds: [agent.user_id], nativeRecipientIds: [], content, parentId: null, plainBroadcasts: true,
  });
  await enqueueAgentEmployeeMessageJobs({ employeeIds: [agent.id], isDirect: room.type === 'dm' },
    { messageId: message.id, spaceId: room.id, orgId: row.org_id }, tx);
  return { outcome: 'posted', message };
}

async function attachOutsideData(tx: AgentManagementTx, message: Posted['message'], bytes: Buffer, storageKey: string) {
  const processed = processAttachment({ filename: OUTSIDE_DATA_FILENAME, declaredMimeType: 'text/plain', bytes });
  await localFileStore.put(storageKey, bytes);
  const [file] = await tx.insert(files).values({
    org_id: message.org_id, uploaded_by: message.user_id, filename: OUTSIDE_DATA_FILENAME, mime_type: 'text/plain', size_bytes: bytes.byteLength,
    storage_key: storageKey, detected_mime_type: processed.detectedMimeType, attachment_kind: processed.kind, content_sha256: processed.contentSha256,
    processing_status: processed.status, processing_error: processed.error, processed_at: new Date(), staged_expires_at: null, message_id: message.id,
  }).returning({ id: files.id });
  if (processed.derivative) {
    const { kind, mimeType, content, sizeBytes, metadata } = processed.derivative;
    await tx.insert(attachmentDerivatives).values({ org_id: message.org_id, file_id: file!.id, kind, mime_type: mimeType, content, size_bytes: sizeBytes, metadata });
  }
  await tx.insert(messageAttachments).values({ org_id: message.org_id, message_id: message.id, file_id: file!.id, position: 0 });
}

/** Shows a posted run in the room. The message is saved: a viewer who misses this sees it on the next load. */
async function announce(message: Posted['message'], announced: () => void) {
  try {
    const [author] = await db.select({ user_name: users.name, user_avatar: users.avatar_url, user_kind: users.kind })
      .from(users).where(eq(users.id, message.user_id)).limit(1);
    const attached = (await getMessageAttachments([message.id], message.org_id)).get(message.id) ?? [];
    await emitCurrentMessageToSpaceViewers(getIO(), message.space_id, 'message:new', {
      ...message, ...author, reactions: [], reply_count: 0, latest_reply_at: null, file_ids: attached.map((file) => file.id), files: attached,
    });
  } catch {
    console.warn('[agent-schedules] a run could not be shown live');
  } finally {
    announced();
  }
}

export async function runScheduleNow(person: Person, scheduleId: string): Promise<AgentScheduleRow> {
  let posted: Posted | undefined;
  let announced = () => {};
  try {
    const saved = await changeOwn(person, scheduleId, async (tx, row) => {
      if (row.status !== 'active' && row.status !== 'paused') throw new ScheduleRefusal(409, 'SCHEDULE_STOPPED', 'This schedule is not on. Resume it first.');
      refuseEnded(row);
      // The person pressing the button is its owner now, whoever owned the agent when it was saved.
      const agent = await loadAgent(tx, row.org_id, row.agent_employee_id);
      const run = await postRun(tx, { ...row, agent_owner_user_id: agent?.owner ?? row.agent_owner_user_id });
      if (run.outcome === 'waiting') throw new ScheduleRefusal(409, 'STILL_WAITING', 'The last run has no answer yet.');
      if (run.outcome !== 'posted') throw noRoom();
      posted = run;
      announced = announcingMessage(run.message.id);
      return { last_run_at: new Date(), last_message_id: run.message.id };
    });
    if (posted) await announce(posted.message, announced);
    return saved;
  } finally {
    announced();
  }
}

/**
 * Starts one schedule: its time has come, or a webhook was called. The row is
 * held, and for its time moved on, in the transaction that posts, so a time
 * or a call runs once.
 */
async function runDue(due: ScheduleKey, webhook?: WebhookStart): Promise<void> {
  const person = { userId: due.owner_user_id, orgId: due.org_id };
  let announced = () => {};
  try {
    const result = await manageSchedules(mayGiveWork(person, due.agent_employee_id), due.agent_employee_id, async (tx): Promise<RunOutcome> => {
      const row = await lockSchedule(tx, due.org_id, due.id);
      const now = new Date();
      if (row?.status !== 'active' || row.owner_user_id !== due.owner_user_id) return { outcome: 'none' };
      if (webhook) {
        // The webhook may have been revoked, or taken off the schedule, since the call. Made already: the job ran again.
        const [made] = await tx.select({ id: messages.id }).from(messages).where(and(eq(messages.id, webhook.messageId), eq(messages.org_id, due.org_id))).limit(1);
        if (made || row.webhook_id !== webhook.webhookId || !await ownWebhook(tx, person, row.agent_employee_id, webhook.webhookId)) return { outcome: 'none' };
        // What was sent was meant for the room of that moment.
        if (webhook.spaceId !== undefined && row.space_id !== webhook.spaceId) return { outcome: 'none' };
      } else if (row.next_run_at! > now) return { outcome: 'none' };
      const save = (changes: Partial<AgentScheduleRow>) => tx.update(agentSchedules).set(changes).where(live(due.org_id, eq(agentSchedules.id, due.id)));
      if (row.ends_at <= now) {
        await save({ status: 'ended', next_run_at: null });
        return { outcome: 'none' };
      }
      const late = now.getTime() - (webhook?.calledAt ?? row.next_run_at!).getTime() >= LATEST_MS;
      if (late && webhook) return { outcome: 'none' };
      const run: RunOutcome = late ? { outcome: 'none' } : await postRun(tx, row, webhook);
      if (run.outcome === 'stopped') {
        await save({ status: 'stopped', stop_reason: run.reason, next_run_at: null });
        return run;
      }
      if (run.outcome === 'posted') announced = announcingMessage(run.message.id);
      await save({
        ...(webhook ? {} : { next_run_at: nextScheduleRun(row, now) }),
        ...(run.outcome === 'waiting' ? { last_skipped_at: now } : {}),
        ...(run.outcome === 'posted' ? { last_run_at: now, last_message_id: run.message.id } : {}),
      });
      return run;
    });
    if (!result.ok) {
      const reason = await whyRefused(due);
      const stopped = await db.update(agentSchedules).set({ status: 'stopped', stop_reason: reason, next_run_at: null })
        .where(live(due.org_id, eq(agentSchedules.id, due.id), eq(agentSchedules.status, 'active'))).returning({ id: agentSchedules.id });
      if (stopped.length > 0) await tellOwner(due, 'stopped', reason);
    } else if (result.value.outcome === 'stopped') {
      await tellOwner(due, 'stopped', result.value.reason);
    } else if (result.value.outcome === 'posted') {
      await announce(result.value.message, announced);
    }
  } finally {
    announced();
  }
}

/** The section of one agent's schedules on a settings page (apps/web/src/components/agent-schedules.tsx). */
const schedulesSectionId = (employeeId: string) => `schedules-${employeeId}`;

/** In the words of the schedule's list: manageAgent answers a request, not a person who is away. */
async function whyRefused(due: ScheduleKey): Promise<StopReason> {
  const [seat] = await db.select({ role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, due.org_id), eq(orgMembers.user_id, due.owner_user_id), eq(orgMembers.is_active, true))).limit(1);
  if (!seat || seat.role === 'guest') return 'owner_left';
  const [agent] = await db.select({ owner: currentEmployeeOwnerSql(due.org_id), saved: agentSchedules.agent_owner_user_id, deleted: agentEmployees.is_deleted })
    .from(agentEmployees).innerJoin(agentSchedules, and(eq(agentSchedules.id, due.id), eq(agentSchedules.org_id, due.org_id)))
    .where(and(eq(agentEmployees.org_id, due.org_id), eq(agentEmployees.id, due.agent_employee_id))).limit(1);
  if (!agent || agent.deleted) return 'agent_gone';
  if (await hasNoSchedules(due.org_id, due.agent_employee_id)) return 'personal';
  return agent.owner !== agent.saved ? 'agent_owner' : 'not_allowed';
}

/**
 * One notice each time a schedule stops, and one before it ends. A person who
 * has left gets none. It links to the schedule only where they still see it,
 * and nobody is asked to keep going what they cannot open.
 */
async function tellOwner(schedule: ScheduleKey, about: 'stopped' | 'ending', reason?: StopReason) {
  const [seat] = await db.select({
    agent: agentEmployees.name, ...kindOfAgent(), owner: currentEmployeeOwnerSql(schedule.org_id), role: orgMembers.role, ends_at: agentSchedules.ends_at,
  }).from(orgMembers)
    .innerJoin(agentEmployees, and(eq(agentEmployees.id, schedule.agent_employee_id), eq(agentEmployees.org_id, orgMembers.org_id)))
    .innerJoin(agentSchedules, and(eq(agentSchedules.id, schedule.id), eq(agentSchedules.org_id, orgMembers.org_id)))
    .where(and(eq(orgMembers.org_id, schedule.org_id), eq(orgMembers.user_id, schedule.owner_user_id), eq(orgMembers.is_active, true))).limit(1);
  if (!seat) return;
  const anchor = `#${schedulesSectionId(schedule.agent_employee_id)}`;
  const who = whoSchedules(seat);
  const link = reason === 'agent_gone' || who === 'nobody' ? null
    : who === 'its owner' ? (seat.owner === schedule.owner_user_id ? `/settings/mcp-access${anchor}` : null)
      : seat.role === 'owner' || seat.role === 'admin' ? `/settings/agent-employees/${schedule.agent_employee_id}/developer${anchor}` : null;
  if (about === 'ending' && !link) return;
  const notice = await createNotificationIfAllowed({
    ...(about === 'ending' ? { id: `agent-schedule-ending:${schedule.id}:${seat.ends_at.getTime()}` } : {}),
    org_id: schedule.org_id, user_id: schedule.owner_user_id, type: 'system',
    title: about === 'ending' ? `A schedule for ${seat.agent} ends in a week` : `A schedule for ${seat.agent} stopped`,
    body: about === 'ending' ? 'Press Keep going to use it for another 90 days.' : stopText(reason ?? null),
    link,
    metadata: { subtype: 'agent_schedule', agent_employee_id: schedule.agent_employee_id },
  }, { onConflictDoNothing: true });
  if (notice) await emitVisibleNotifications([notice]).catch(() => console.warn('[agent-schedules] a notice could not be shown live'));
}

export const SCHEDULE_RUN_JOB = 'agent-schedule-run';

/** For a list of webhooks: whether calls start a schedule ('on'), start nothing now ('off'), or no schedule uses the webhook. */
export const webhookSchedulesSql = () => sql<'on' | 'off' | null>`(SELECT CASE WHEN count(*) = 0 THEN NULL WHEN bool_or(uses.status = 'active') THEN 'on' ELSE 'off' END
  FROM agent_schedules uses WHERE uses.org_id = agent_webhooks.org_id AND uses.webhook_id = agent_webhooks.id AND uses.deleted_at IS NULL)`;

type WebhookKey = { id: string; org_id: string };
const schedulesOfWebhook = (executor: Pick<typeof db, 'select'>, hook: WebhookKey) =>
  executor.select({ id: agentSchedules.id, status: agentSchedules.status, space_id: agentSchedules.space_id }).from(agentSchedules)
    .where(live(hook.org_id, eq(agentSchedules.webhook_id, hook.id)));

export const webhookStartsSchedule = async (hook: WebhookKey) => (await schedulesOfWebhook(db, hook)).some((schedule) => schedule.status === 'active');

/**
 * On the transaction that accepts a webhook's call, which holds the webhook:
 * queues a run of each active schedule that uses it, with what `outside`
 * returns. One run of a schedule waits at a time; the newest call replaces the
 * data of the one that waits, and its room: a call runs only while the schedule
 * still has the room it had when the call was accepted. True when a schedule uses the webhook, also when
 * it is paused or stopped: such a webhook starts its schedules and nothing else.
 */
export async function queueWebhookRuns(executor: QueueExecutor & Pick<typeof db, 'select'>, hook: WebhookKey, outside: () => OutsideData | null): Promise<boolean> {
  const linked = await schedulesOfWebhook(executor, hook);
  for (const schedule of linked) {
    if (schedule.status !== 'active') continue;
    const call = { org_id: hook.org_id, schedule_id: schedule.id, webhook_id: hook.id, space_id: schedule.space_id, called_at: new Date().toISOString(), outside: outside() };
    const { rows } = await executor.execute(sql`UPDATE job_queue SET data = ${JSON.stringify(call)}::jsonb
      WHERE org_id = ${hook.org_id} AND queue = ${QUEUE_NAMES.AGENT_JOBS} AND name = ${SCHEDULE_RUN_JOB} AND status = 'pending'
        AND data->>'schedule_id' = ${schedule.id} RETURNING id`);
    if (rows.length === 0) await enqueue(QUEUE_NAMES.AGENT_JOBS, SCHEDULE_RUN_JOB, call, { orgId: hook.org_id, executor });
  }
  return linked.length > 0;
}

/** One queued call (workers/handlers/agent-schedule-run.ts). */
export async function runWebhookCall(jobId: string, call: {
  org_id: string; schedule_id: string; webhook_id: string; space_id?: string | null; called_at: string; outside: OutsideData | null;
}): Promise<void> {
  const [schedule] = await db.select(scheduleKey).from(agentSchedules).where(live(call.org_id, eq(agentSchedules.id, call.schedule_id))).limit(1);
  if (!schedule) return;
  const hex = createHash('sha256').update(`${SCHEDULE_RUN_JOB}\u0000${jobId}`).digest('hex');
  const messageId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-');
  const storageKey = `${randomUUID()}.txt`;
  try {
    await runDue(schedule, {
      webhookId: call.webhook_id, spaceId: call.space_id, messageId, calledAt: new Date(call.called_at), file: call.outside && outsideDataFile(call.outside), storageKey,
    });
  } catch (error) {
    // The file is written before the message commits. Without its row nobody can reach it.
    const kept = await db.select({ id: files.id }).from(files).where(and(eq(files.org_id, call.org_id), eq(files.storage_key, storageKey))).limit(1).catch(() => null);
    if (kept?.length === 0) await localFileStore.delete(storageKey).catch(() => undefined);
    throw error;
  }
}

/** Something for the scan to do, in this table alone (workers/upkeep-check.ts). */
export const schedulesDueSql = () => sql`EXISTS (SELECT 1 FROM agent_schedules WHERE deleted_at IS NULL AND (
  (status = 'active' AND next_run_at <= now())
  OR (status IN ('active', 'paused') AND (ends_at <= now()
    OR (end_notice_at IS NULL AND ends_at <= now() + ${sql.raw(String(END_NOTICE_DAYS))} * interval '1 day')))))`;

/**
 * Runs what is due, ends what has reached its last day and tells owners a
 * week before. Safe to run at once in two places. One schedule that fails is
 * tried again by the next scan and holds up no other.
 */
export async function runDueSchedules(): Promise<void> {
  const on = and(isNull(agentSchedules.deleted_at), inArray(agentSchedules.status, ['active', 'paused']));
  const over = and(on, lte(agentSchedules.ends_at, sql`now()`));
  // In the order of their ids, as a departure takes them.
  await db.update(agentSchedules).set({ status: 'ended', next_run_at: null })
    .where(inArray(agentSchedules.id, db.select({ id: agentSchedules.id }).from(agentSchedules).where(over).orderBy(agentSchedules.id).for('update')));
  const endsSoon = and(on, isNull(agentSchedules.end_notice_at), lte(agentSchedules.ends_at, sql`now() + ${END_NOTICE_DAYS} * interval '1 day'`));
  const ending = await db.select(scheduleKey).from(agentSchedules).where(endsSoon).limit(SCAN_BATCH);
  let failed = 0;
  const each = async (work: () => Promise<void>) => { try { await work(); } catch { failed += 1; } };
  for (const schedule of ending) {
    await each(async () => {
      // Told first: the notice has one id for this end, so a second scan tells nobody twice.
      await tellOwner(schedule, 'ending');
      await db.update(agentSchedules).set({ end_notice_at: new Date() })
        .where(live(schedule.org_id, eq(agentSchedules.id, schedule.id), endsSoon));
    });
  }
  const due = await db.select(scheduleKey).from(agentSchedules)
    .where(and(isNull(agentSchedules.deleted_at), eq(agentSchedules.status, 'active'), lte(agentSchedules.next_run_at, sql`now()`)))
    .orderBy(asc(agentSchedules.next_run_at)).limit(SCAN_BATCH);
  for (const schedule of due) await each(() => runDue(schedule));
  if (failed > 0) console.error('[agent-schedules] some schedules could not be started; the next scan tries again');
}

// ─── What a person sees ───────────────────────────────────────────────────

/** The person's agents that answer only them and can have schedules, for Personal AI connections. */
export async function ownScheduledAgents(person: Person) {
  const agents = await db.select({ id: agentEmployees.id, name: agentEmployees.name, ...kindOfAgent() }).from(agentEmployees).where(and(
    eq(agentEmployees.org_id, person.orgId), eq(agentEmployees.is_deleted, false), sql`${currentEmployeeOwnerSql(person.orgId)} = ${person.userId}`,
  )).orderBy(agentEmployees.name, agentEmployees.id);
  return agents.filter((agent) => whoSchedules(agent) === 'its owner').map(({ id, name }) => ({ id, name }));
}

const roomLabel = (room: { type: string; name: string | null }, agentName: string) =>
  room.type === 'dm' ? `Direct message with ${agentName}` : room.type === 'group_dm' ? room.name || 'Group message' : `#${room.name}`;

export async function listSchedules(person: Person, employeeId: string) {
  const { agent, canAdd } = await managed(mayManage(person), employeeId, async (tx) => {
    const found = await loadAgent(tx, person.orgId, employeeId);
    return { agent: found, canAdd: found !== null && await canActorInvokeEmployee(person.orgId, found, person.userId, tx) };
  });
  if (!agent) return { agent: null, rooms: [], webhooks: [], schedules: [], timezone: 'UTC' };
  const reads = (spaceId: SQLWrapper) => sql<boolean>`${readableSpaceSql(person.userId, spaceId, its.org_id)}`;
  const lastRoom = sql<string | null>`(select asked.space_id from messages asked
    where asked.id = ${its.last_message_id} and asked.org_id = ${its.org_id} and not asked.is_deleted)`;
  // One after the other: a page that is open asks for one connection at a time.
  const rows = await db.select({
    row: agentSchedules, owner_name: users.name, room_type: spaces.type, room_name: spaces.name, waiting: waitingSql,
    // The line under the question says why it waits (agent-delivery-line.ts).
    waiting_state: sql<string | null>`(select line.metadata->>'delivery_state' from messages line
      where line.id = 'agent-line:' || ${lastDelivery(sql`event.id`)} and line.org_id = ${its.org_id} and not line.is_deleted)`,
    // Somebody else's words and rooms, only for a person who can read them in the room itself.
    sees_room: reads(agentSchedules.space_id), last_room: lastRoom, sees_last_room: reads(lastRoom),
  }).from(agentSchedules).leftJoin(users, eq(users.id, agentSchedules.owner_user_id))
    .leftJoin(spaces, and(eq(spaces.id, agentSchedules.space_id), eq(spaces.org_id, agentSchedules.org_id)))
    .where(live(person.orgId, eq(agentSchedules.agent_employee_id, employeeId))).orderBy(desc(agentSchedules.created_at), agentSchedules.id);
  const rooms = await db.select({ id: spaces.id, type: spaces.type, name: spaces.name }).from(spaces)
    .innerJoin(spaceMembers, and(eq(spaceMembers.space_id, spaces.id), eq(spaceMembers.user_id, person.userId)))
    .where(and(eq(spaces.org_id, person.orgId), eq(spaces.is_archived, false), inArray(spaces.type, [...ROOM_TYPES]),
      sql`not ${privateDeftySpaceSql(sql.raw('spaces.org_id'), sql.raw('spaces.id'))}`,
      or(eq(spaces.type, 'public'), sql`exists (select from space_members seat where seat.space_id = ${spaces.id} and seat.user_id = ${agent.user_id})`)))
    .orderBy(spaces.name, spaces.id);
  const webhooks = await db.select({ id: agentWebhooks.id, label: agentWebhooks.label }).from(agentWebhooks).where(and(
    eq(agentWebhooks.org_id, person.orgId), eq(agentWebhooks.agent_employee_id, employeeId), eq(agentWebhooks.created_by, person.userId), eq(agentWebhooks.enabled, true),
  )).orderBy(desc(agentWebhooks.created_at));
  const [me] = await db.select({ timezone: users.timezone }).from(users).where(eq(users.id, person.userId)).limit(1);
  const schedules = rows.map(({ row, owner_name, room_type, room_name, waiting, waiting_state, sees_room: seesRoom, last_room, sees_last_room }) => {
    const mine = row.owner_user_id === person.userId;
    const { id, repeats, weekdays, month_day, time_of_day, timezone, status, next_run_at, last_skipped_at, ends_at } = row;
    return {
      id, mine, owner_name, prompt: mine || seesRoom ? row.prompt : null,
      room: row.space_id && seesRoom ? { id: row.space_id, name: roomLabel({ type: room_type!, name: room_name }, agent.name) } : null,
      repeats, weekdays, month_day, time_of_day, timezone, status, stop_text: status === 'stopped' ? stopText(row.stop_reason, mine) : null,
      next_run_at, last_skipped_at, ends_at, ends_soon: ends_at.getTime() - Date.now() <= END_NOTICE_DAYS * DAY_MS,
      webhook: mine ? webhooks.find((hook) => hook.id === row.webhook_id) ?? null : null,
      last_run: row.last_run_at && (mine || seesRoom) ? {
        at: row.last_run_at, message_id: sees_last_room ? row.last_message_id : null, space_id: sees_last_room ? last_room : null,
        waiting, waiting_state: waiting ? waiting_state : null,
      } : null,
    };
  });
  return {
    agent: { id: agent.id, name: agent.name, own_program: agent.own_program, can_add: canAdd },
    rooms: rooms.map((room) => ({ id: room.id, name: roomLabel(room, agent.name) })), webhooks, schedules, timezone: me?.timezone ?? 'UTC',
  };
}
