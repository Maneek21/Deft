/**
 * When someone loses access to an agent, or to what they asked it about, the
 * work it still holds for them stops: queued and running requests are
 * cancelled and proposals waiting for a decision are closed. The rule that
 * decides is `askerAuthoritySql` (lib/agent-channel-authority.ts), which also
 * refuses the agent meanwhile. Giving access back does not bring any of it
 * back. A paused agent keeps its queue.
 *
 * Where it runs, as lib/lost-room-action-cancellation.ts does for Defty:
 * - inside the transaction that ends the access (an agent's access settings, a
 *   team, a room, the workspace, a person made a guest), so both commit
 *   together;
 * - in the attention maintenance sweep, every 15 minutes, for every other way
 *   access is lost (a task made private, a document no longer shared).
 *
 * Lock order: the access change's own locks, then events by id, then actions by
 * id. A claim, a reply and an approval update the same rows with the status
 * they expect in their WHERE, so each of them either commits before the change
 * or finds the row closed.
 */
import { and, eq, inArray, isNotNull, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { agentActions, agentChannelEvents, jobQueue, triggers, type notifications } from '@deft/db/schema';
import { db } from './db.js';
import { APP_RUN_APPROVAL_ACTION, postgresAppRunApprovalResolver } from './app-run-approval-adapter.js';
import { getAppRunRuntime } from './app-run-runtime.js';
import { APP_RUNS_ENABLED } from './env.js';
import { actionAskerAuthoritySql, actionDeliveryIdSql, ASKER_LOST_ACCESS_REASON, askerAuthoritySql, askingRequestSql, ASKING_EVENT_KINDS } from './agent-channel-authority.js';
import { syncNotificationToAttention } from './attention.js';
import { closePendingActionsInTx, DELETED_MESSAGE_REASON, finishLostRoomCancellations, OWN_LIFECYCLE_ACTIONS } from './lost-room-action-cancellation.js';
import { canonicalDeftyActionSql } from './module-action-visibility.js';
import { emitVisibleNotifications } from './notification-delivery.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { emitTaskAgentProgress } from '../socket.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Pick<typeof db, 'select' | 'execute'>;

/** What a task or a delivery says about the work that stopped. */
export const STOPPED_WORK_DETAIL = 'Stopped because access changed';

const OPEN_EVENT_STATUSES = ['pending', 'delivered', 'acknowledged', 'running', 'approval_pending'];
/** Rows closed per statement; the sweep leaves the rest for its next pass. */
const BATCH = 500;

type Scope = { orgId?: string; employeeId?: string; askerId?: string };

/** Open requests whose asker may no longer ask. With `overrides`, as they would be under that `heartbeat_overrides`. */
const stoppedEventSql = (scope: Scope, overrides?: SQL) => and(
  scope.orgId ? eq(agentChannelEvents.org_id, scope.orgId) : undefined,
  scope.employeeId ? eq(agentChannelEvents.agent_employee_id, scope.employeeId) : undefined,
  inArray(agentChannelEvents.status, OPEN_EVENT_STATUSES),
  or(
    and(inArray(agentChannelEvents.kind, [...ASKING_EVENT_KINDS]), scope.askerId ? eq(agentChannelEvents.actor_user_id, scope.askerId) : undefined),
    // An approval's result, which may belong to anyone's request.
    eq(agentChannelEvents.kind, 'approval.resolved'),
  ),
  sql`not ${askerAuthoritySql(agentChannelEvents.id, overrides && { overrides })}`,
)!;

/** Pending rows of an outside agent. Defty's own follow lib/lost-room-action-cancellation.ts. */
const pendingEmployeeActionSql = (scope: Scope) => and(
  eq(agentActions.approval_status, 'pending'),
  scope.orgId ? eq(agentActions.org_id, scope.orgId) : undefined,
  scope.employeeId ? eq(agentActions.agent_employee_id, scope.employeeId) : undefined,
  isNotNull(agentActions.agent_employee_id),
  or(isNotNull(agentActions.channel_event_id), isNotNull(agentActions.message_id)),
  notInArray(agentActions.action, OWN_LIFECYCLE_ACTIONS),
  sql`not ${canonicalDeftyActionSql()}`,
)!;

/** Queued work and proposals that answer a request whose asker may no longer ask. */
const stoppedActionSql = (scope: Scope, overrides?: SQL) => and(
  pendingEmployeeActionSql(scope),
  sql`not ${actionAskerAuthoritySql('agent_actions', overrides && { overrides })}`,
)!;

/** Proposals that cite, or answer, a chat message that was deleted. */
const deletedMessageActionSql = (scope: Scope, messageId?: string) => and(
  pendingEmployeeActionSql(scope),
  notInArray(agentActions.action, ['chat_mention', 'task_assigned']),
  sql`exists (select 1 from messages deleted_message
    where deleted_message.org_id = ${agentActions.org_id} and deleted_message.is_deleted = true
      ${messageId ? sql`and deleted_message.id = ${messageId}` : sql``}
      and deleted_message.id in (${agentActions.message_id}, (select answered.source_id from agent_channel_events answered
        where answered.id = ${agentActions.channel_event_id} and answered.source_kind = 'message')))`,
)!;

type StoppedRequest = { id: string; asker_id: string | null; employee_id: string; employee_name: string; told: boolean; link: string | null };

/** The requests behind closed events and actions, each once, whatever number of rows it left. */
async function requestsBehind(reader: Reader, orgId: string, eventIds: string[], mentionIds: string[], jobIds: string[] = []): Promise<StoppedRequest[]> {
  if (eventIds.length === 0 && mentionIds.length === 0 && jobIds.length === 0) return [];
  const ids = (list: string[]) => sql`(select jsonb_array_elements_text(${JSON.stringify(list)}::jsonb))`;
  const { rows } = await reader.execute(sql`
    select distinct on (request.id) request.id, request.actor_user_id as asker_id, agent.id as employee_id, agent.name as employee_name,
      -- One line for a person who is still here; an agent or a system user is told nothing.
      exists (select 1 from org_members asker_membership join users asker on asker.id = asker_membership.user_id
        where asker_membership.org_id = ${orgId} and asker_membership.user_id = request.actor_user_id
          and asker_membership.is_active = true and asker.kind = 'human' and asker.is_agent = false) as told,
      (case
        when not request.source_open then null
        when request.kind = 'message.created' then '/chat?space=' || request.space_id || '&message=' || request.source_id
        when request.kind = 'document.commented' then (select '/d/' || commented.document_id from document_comments commented where commented.id = request.source_id)
        else (select '/tasks?task=' || project.prefix || '-' || task.number from tasks task join projects project on project.id = task.project_id where task.id = request.source_id)
      end) as link
    from (
      select asking.*, stopped.agent_employee_id from agent_channel_events stopped
      cross join lateral ${askingRequestSql(sql`stopped.id`)} asking
      where stopped.org_id = ${orgId} and stopped.id in ${ids(eventIds)}
      union all
      select mention.id, 'message.created', mention.message_id, null, mention.user_id, false, mention.agent_employee_id
      from agent_actions mention where mention.org_id = ${orgId} and mention.id in ${ids(mentionIds)}
      ${jobIds.length ? sql`union all
        select job.id, job.name, null, null,
          case when job.name = 'agent-employee-task' then job.data->>'assignedBy' else original.user_id end,
          false, job.data->>'employeeId'
        from job_queue job
        left join messages original on original.org_id = job.org_id and original.id = job.data->>'messageId'
        where job.org_id = ${orgId} and job.id in ${ids(jobIds)}
          and job.name in ('agent-employee-message','agent-employee-task')
          and not exists (select 1 from agent_channel_events delivered
            where delivered.org_id = job.org_id and delivered.agent_employee_id = job.data->>'employeeId'
              and delivered.source_id = coalesce(job.data->>'messageId', job.data->>'taskId')
              and delivered.created_at >= job.created_at)` : sql``}
    ) request
    join agent_employees agent on agent.id = request.agent_employee_id and agent.org_id = ${orgId}
    order by request.id`);
  return rows as StoppedRequest[];
}

const deliveryId = sql<string | null>`${actionDeliveryIdSql('agent_actions')}`;
/** A mention that was queued with no delivery is its own request. */
const requestRows = (events: ReadonlyArray<{ id: string }>, actions: ReadonlyArray<{ id: string; delivery_id: string | null }>) => ({
  eventIds: [...new Set([...events.map((event) => event.id), ...actions.flatMap((action) => action.delivery_id ?? [])])],
  mentionIds: actions.flatMap((action) => (action.delivery_id ? [] : [action.id])),
});

/** How many waiting requests would stop if this agent's settings became `overrides`. Changes nothing. */
export async function countRequestsStoppedBy(reader: Reader, orgId: string, employeeId: string, overrides: unknown): Promise<number> {
  const next = sql`${JSON.stringify(overrides)}::jsonb`;
  const scope = { orgId, employeeId };
  // What has already lost its asker stops in any case; it is not this change's doing.
  const events = await reader.select({ id: agentChannelEvents.id }).from(agentChannelEvents)
    .where(and(stoppedEventSql(scope, next), askerAuthoritySql(agentChannelEvents.id)));
  const actions = await reader.select({ id: agentActions.id, delivery_id: deliveryId }).from(agentActions)
    .where(and(stoppedActionSql(scope, next), actionAskerAuthoritySql()));
  const { eventIds, mentionIds } = requestRows(events, actions);
  return (await requestsBehind(reader, orgId, eventIds, mentionIds)).length;
}

/**
 * First in a transaction that changes an agent's row and may then stop its
 * work: an acknowledgement updates its event and then the agent's row, so the
 * events come before the row here too. Include requests that may be picked
 * up while the transaction is running.
 */
export async function lockOpenAgentWorkInTx(tx: Tx, orgId: string, employeeIds: string[]): Promise<void> {
  await tx.select({ id: agentChannelEvents.id }).from(agentChannelEvents).where(and(
    eq(agentChannelEvents.org_id, orgId), inArray(agentChannelEvents.agent_employee_id, employeeIds),
    inArray(agentChannelEvents.status, OPEN_EVENT_STATUSES),
  )).orderBy(agentChannelEvents.id).for('update');
}

/** What one access change stopped. Pass it to `finishStoppedAgentWork` after the commit. */
export type StoppedAgentWork = {
  orgId: string;
  requests: number;
  tasks: Array<{ taskId: string; employeeId: string }>;
  actionIds: string[];
  notices: Array<typeof notifications.$inferSelect>;
};

// Deliveries can still be waiting for a worker to create the channel
// event or proposal. Retire their leases too, so a later resume cannot
// revive an old webhook, mention, assignment or trigger.
async function stopQueuedDeliveries(tx: Tx, orgId: string, employeeId: string) {
  const owned = tx.select({ id: triggers.id }).from(triggers)
    .where(and(eq(triggers.org_id, orgId), eq(triggers.agent_employee_id, employeeId)));
  const jobs = await tx.update(jobQueue).set({
    status: 'completed', completed_at: new Date(), error: STOPPED_WORK_DETAIL,
    lock_token: null, locked_by: null, lock_expires_at: null,
  }).where(and(
    eq(jobQueue.org_id, orgId), eq(jobQueue.queue, 'agent-jobs'), inArray(jobQueue.status, ['pending', 'running']),
    or(
      and(eq(jobQueue.name, 'employee-trigger'), sql`${jobQueue.data}->>'employee_id' = ${employeeId}`),
      and(inArray(jobQueue.name, ['agent-employee-message', 'agent-employee-task']), sql`${jobQueue.data}->>'employeeId' = ${employeeId}`),
      and(eq(jobQueue.name, 'agent-employee-trigger'), inArray(sql`${jobQueue.data}->>'triggerId'`, owned)),
    ),
  )).returning({ id: jobQueue.id });
  return jobs.map(job => job.id);
}

type StopScope = (Scope & { orgId: string; oneBatch?: boolean; takeover?: false })
  | { orgId: string; employeeId: string; takeover: true; newOwnerId: string; oneBatch?: never };

/**
 * Stop, in the caller's transaction, the work of `scope` whose asker may no
 * longer ask. Run it after the access change, so the rule sees it. Each asker
 * who is still in the workspace gets one private line per agent.
 */
export async function closeStoppedAgentWorkInTx(tx: Tx, scope: StopScope): Promise<StoppedAgentWork> {
  // A takeover ends the old account's entire queue, even for sources the
  // new account can also see. This includes deliveries without an asker.
  const jobs = scope.takeover ? await stopQueuedDeliveries(tx, scope.orgId, scope.employeeId) : [];
  const eventFilter = scope.takeover ? and(
    eq(agentChannelEvents.org_id, scope.orgId), eq(agentChannelEvents.agent_employee_id, scope.employeeId),
    inArray(agentChannelEvents.status, OPEN_EVENT_STATUSES),
  ) : stoppedEventSql(scope);
  const actionFilter = scope.takeover ? and(
    eq(agentActions.org_id, scope.orgId), eq(agentActions.agent_employee_id, scope.employeeId),
    eq(agentActions.approval_status, 'pending'),
  ) : stoppedActionSql(scope);
  const events: Array<{ id: string; agent_employee_id: string; source_kind: string | null; source_id: string | null }> = [];
  for (;;) {
    const waiting = await tx.select({ id: agentChannelEvents.id }).from(agentChannelEvents)
      .where(eventFilter).orderBy(agentChannelEvents.id).limit(BATCH).for('update');
    if (waiting.length > 0) {
      events.push(...await tx.update(agentChannelEvents).set({
        status: 'cancelled',
        work_outcome: 'cancelled',
        outcome_detail: STOPPED_WORK_DETAIL,
        outcome_at: sql`now()`,
        completed_at: sql`coalesce(${agentChannelEvents.completed_at}, now())`,
        error: ASKER_LOST_ACCESS_REASON,
        updated_at: sql`now()`,
        // A running claim stays on the row: it is how a late call is still
        // known and refused (getActiveAgentChannelRuntimeCorrelation).
      }).where(inArray(agentChannelEvents.id, waiting.map((row) => row.id))).returning({
        id: agentChannelEvents.id, agent_employee_id: agentChannelEvents.agent_employee_id,
        source_kind: agentChannelEvents.source_kind, source_id: agentChannelEvents.source_id,
      }));
    }
    if (scope.oneBatch || waiting.length < BATCH) break;
  }
  const actions: Array<{ id: string; delivery_id: string | null; requested: boolean }> = [];
  for (;;) {
    const waiting = await tx.select({ action: agentActions, delivery_id: deliveryId }).from(agentActions)
      .where(actionFilter).orderBy(agentActions.id).limit(BATCH).for('update');
    const ordinary = waiting.map(row => row.action).filter(action => action.action !== APP_RUN_APPROVAL_ACTION);
    const closed = new Set(await closePendingActionsInTx(tx, scope.orgId, ordinary, ASKER_LOST_ACCESS_REASON));
    if (scope.takeover) {
      for (const { action } of waiting) {
        if (action.action !== APP_RUN_APPROVAL_ACTION) continue;
        // Even with App Runs switched off, a pending run must expire with
        // its approval. A live service records the receipt in this transaction.
        const resolver = APP_RUNS_ENABLED ? (await getAppRunRuntime()).approvalResolver : postgresAppRunApprovalResolver;
        await resolver.expireOnTakeoverInTx(tx, action, scope.newOwnerId);
        closed.add(action.id);
      }
    }
    actions.push(...waiting.flatMap((row) => (closed.has(row.action.id) ? [{ id: row.action.id, delivery_id: row.delivery_id, requested: Boolean(row.delivery_id || row.action.message_id) }] : [])));
    if (scope.oneBatch || waiting.length < BATCH) break;
  }
  const { eventIds, mentionIds } = requestRows(events, actions.filter(row => row.requested));
  const requests = await requestsBehind(tx, scope.orgId, eventIds, mentionIds, jobs);
  return {
    orgId: scope.orgId,
    requests: requests.length,
    tasks: events.flatMap((event) => (event.source_kind === 'task' && event.source_id ? [{ taskId: event.source_id, employeeId: event.agent_employee_id }] : [])),
    actionIds: actions.map((action) => action.id),
    notices: await tellAskersInTx(tx, scope.orgId, requests),
  };
}

/** One line per asker and agent, stored with the change, so it is told once. */
async function tellAskersInTx(tx: Tx, orgId: string, requests: readonly StoppedRequest[]): Promise<StoppedAgentWork['notices']> {
  const byAsker = new Map<string, StoppedRequest[]>();
  for (const request of requests) {
    if (!request.told || !request.asker_id) continue;
    const key = `${request.asker_id}:${request.employee_id}`;
    byAsker.set(key, [...(byAsker.get(key) ?? []), request]);
  }
  const notices: StoppedAgentWork['notices'] = [];
  for (const [first, ...more] of byAsker.values()) {
    const what = more.length > 0 ? `Your ${more.length + 1} requests` : 'Your request';
    const notice = await createNotificationIfAllowed({
      org_id: orgId,
      user_id: first!.asker_id!,
      type: 'system',
      title: `${what} to ${first!.employee_name} stopped because access changed.`,
      link: more.length > 0 ? null : first!.link,
      metadata: { subtype: 'agent_request_stopped', agent_employee_id: first!.employee_id },
    }, {}, tx);
    if (notice) notices.push(notice);
  }
  return notices;
}

/** After the commit: approval items, the askers' lines, and open task pages. A failure is logged; the sweep repairs approval items. */
export async function finishStoppedAgentWork(work: StoppedAgentWork): Promise<void> {
  try {
    await finishLostRoomCancellations(work.orgId, work.actionIds);
    for (const notice of work.notices) await syncNotificationToAttention(notice);
    await emitVisibleNotifications(work.notices.map(({ id, org_id, user_id }) => ({ id, org_id, user_id })));
    for (const { taskId, employeeId } of work.tasks) {
      emitTaskAgentProgress(work.orgId, {
        task_id: taskId, agent_employee_id: employeeId, step_index: 0, total_steps: 1, step_description: 'Agent employee activity updated', status: 'cancelled',
      });
    }
  } catch {
    console.error('[agent-stopped-work] finishing stopped work failed');
  }
}

/** Close, in the caller's transaction, the proposals that hang on a deleted chat message: nobody can see or decide them. */
export async function closeDeletedMessageProposalsInTx(tx: Tx, orgId: string, messageId?: string): Promise<string[]> {
  const rows = await tx.select().from(agentActions)
    .where(deletedMessageActionSql({ orgId }, messageId)).orderBy(agentActions.id).limit(BATCH).for('update');
  return closePendingActionsInTx(tx, orgId, rows, DELETED_MESSAGE_REASON);
}

/** The sweep: what no access change closed at once, one batch per workspace and pass. Returns the number of requests and proposals closed. */
export async function sweepStoppedAgentWork(): Promise<number> {
  const orgIds = new Set<string>();
  for (const rows of [
    await db.selectDistinct({ org_id: agentChannelEvents.org_id }).from(agentChannelEvents).where(stoppedEventSql({})).limit(100),
    await db.selectDistinct({ org_id: agentActions.org_id }).from(agentActions).where(or(stoppedActionSql({}), deletedMessageActionSql({}))).limit(100),
  ]) for (const row of rows) orgIds.add(row.org_id);
  let count = 0;
  for (const orgId of orgIds) {
    const work = await db.transaction((tx) => closeStoppedAgentWorkInTx(tx, { orgId, oneBatch: true }));
    await finishStoppedAgentWork(work);
    const proposals = await db.transaction((tx) => closeDeletedMessageProposalsInTx(tx, orgId));
    await finishLostRoomCancellations(orgId, proposals);
    count += work.requests + proposals.length;
  }
  return count;
}
