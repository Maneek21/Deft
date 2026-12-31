/**
 * When someone loses access to an agent, or to what they asked it about, the
 * work it still holds for them stops: queued and running requests are
 * cancelled and proposals waiting for a decision are closed. The rule that
 * decides is `askerAuthoritySql` (lib/agent-channel-authority.ts), which also
 * refuses the agent meanwhile. Pending steps of plans given to an outside
 * agent follow `actionPlanRoomsReadableSql` (lib/plan-room-access.ts) in the
 * same pass. Giving access back does not bring any of it back. A paused agent
 * keeps its queue.
 *
 * Where it runs, as lib/lost-room-action-cancellation.ts does for Defty:
 * - inside the transaction that ends the access (an agent's access settings, a
 *   team, a room, the workspace, a person made a guest), bounded to one batch
 *   with any overflow handed immediately to the sweep job;
 * - in the attention maintenance sweep, every 15 minutes, for every other way
 *   access is lost (a task made private, a document no longer shared, a public
 *   room archived or made private);
 * - after a workspace turned personal agents off, for everything they have
 *   waiting (cancelPersonalAgentWork), in batches of their own.
 *
 * Lock order: the agent (account, membership, employee row), then its open
 * requests by id (claimed or not), then proposals by id. A claim, a reply and
 * an approval update the same rows with the status they expect in their WHERE,
 * so each of them either commits before the change or finds the row closed.
 */
import { and, eq, inArray, isNotNull, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { agentActions, agentChannelEvents, agentEmployees, jobQueue, orgMembers, users, type notifications } from '@deft/db/schema';
import { db } from './db.js';
import { APP_RUN_APPROVAL_ACTION, type PostgresAppRunApprovalResolver } from './app-run-approval-adapter.js';
import {
  actionAskerAuthoritySql,
  actionDeliveryIdSql,
  agentPolicyCteSql,
  ASKER_LOST_ACCESS_REASON,
  askerAuthorityRowSql,
  askerKeepsSourceSql,
  askingRequestSql,
  ASKING_EVENT_KINDS,
} from './agent-channel-authority.js';
import { DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { personalAgentRowSql, personalAgentsOnSql } from './personal-agent-rule.js';
import { closePendingActionsInTx, DELETED_MESSAGE_REASON, finishLostRoomCancellations, OWN_LIFECYCLE_ACTIONS, UNKNOWN_ASKER_REASON } from './lost-room-action-cancellation.js';
import { actionRequesterIdSql, bindRequesterSql, boundRequester } from './agent-action-requester.js';
import { reviewsActionSql } from './agent-action-review-gate.js';
import { canonicalDeftyActionSql } from './module-action-visibility.js';
import { actionPlanRoomsReadableSql } from './plan-room-access.js';
import { emitVisibleNotifications } from './notification-delivery.js';
import { createNotificationsIfAllowed } from './notification-policy.js';
import { enqueue, QUEUE_NAMES } from './queues.js';
import { emitTaskAgentProgress } from '../socket.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Pick<typeof db, 'select' | 'execute'>;

/** What a task or a delivery says about the work that stopped. */
export const STOPPED_WORK_DETAIL = 'Stopped because access changed';
/** Background job enqueued immediately when a single access change exceeds one batch. */
export const STOPPED_AGENT_WORK_SWEEP_JOB = 'stopped-agent-work-sweep';

const OPEN_EVENT_STATUSES = ['pending', 'delivered', 'acknowledged', 'running', 'approval_pending'];
/** Rows closed per statement; anything past one batch hands off immediately to the sweep job. */
const BATCH = 500;
/** Personal agents whose work one batch stops, after the workspace turned them off. */
const AGENT_BATCH = 100;
/** Batches one call runs; the sweep goes on from there. */
const MAX_PASSES = 20;

type Scope = { orgId?: string; employeeId?: string; askerId?: string; removedFromSpaceId?: string; commentId?: string };

/** Open requests whose asker may no longer ask. With `overrides`, as they would be under that `heartbeat_overrides`. */
const stoppedEventSql = (scope: Scope, overrides?: SQL, precomputedCteAlias?: string) => and(
  scope.orgId ? eq(agentChannelEvents.org_id, scope.orgId) : undefined,
  scope.employeeId ? eq(agentChannelEvents.agent_employee_id, scope.employeeId) : undefined,
  inArray(agentChannelEvents.status, OPEN_EVENT_STATUSES),
  scope.commentId ? or(eq(agentChannelEvents.source_id, scope.commentId), eq(agentChannelEvents.kind, 'approval.resolved')) : undefined,
  or(
    // A removed seat can belong to the agent answering someone else's request.
    and(inArray(agentChannelEvents.kind, [...ASKING_EVENT_KINDS]), scope.askerId ? or(
      eq(agentChannelEvents.actor_user_id, scope.askerId),
      scope.removedFromSpaceId ? and(
        eq(agentChannelEvents.space_id, scope.removedFromSpaceId),
        sql`exists (select 1 from agent_employees removed
          where removed.org_id = ${agentChannelEvents.org_id} and removed.id = ${agentChannelEvents.agent_employee_id}
            and removed.user_id = ${scope.askerId})`,
      ) : undefined,
    ) : undefined),
    // An approval's result, which may belong to anyone's request.
    eq(agentChannelEvents.kind, 'approval.resolved'),
  ),
  sql`not ${askerAuthorityRowSql('agent_channel_events', overrides && { overrides }, precomputedCteAlias)}`,
)!;

/** Pending message and delivery rows of an outside agent. Defty's own follow lib/lost-room-action-cancellation.ts; outside agents' plan steps follow stoppedPlanStepSql. */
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
  scope.commentId ? sql`exists (select 1 from agent_channel_events origin
    where origin.org_id = ${agentActions.org_id} and origin.agent_employee_id = ${agentActions.agent_employee_id}
      and origin.id = ${agentActions.channel_event_id}
      and (origin.source_id = ${scope.commentId} or origin.kind = 'approval.resolved'))` : undefined,
  sql`not ${actionAskerAuthoritySql('agent_actions', overrides && { overrides })}`,
)!;

/** Pending plan steps of an outside agent, when the plan's creator lost access to it or its rooms. */
const stoppedPlanStepSql = (scope: Scope) => and(
  eq(agentActions.approval_status, 'pending'),
  scope.orgId ? eq(agentActions.org_id, scope.orgId) : undefined,
  scope.employeeId ? eq(agentActions.agent_employee_id, scope.employeeId) : undefined,
  isNotNull(agentActions.agent_employee_id),
  isNotNull(agentActions.plan_id),
  notInArray(agentActions.action, OWN_LIFECYCLE_ACTIONS),
  sql`(case when not ${canonicalDeftyActionSql()} then not ${actionPlanRoomsReadableSql()} else false end)`,
)!;

/**
 * A pending proposal with no eligible reader. The only possible reviewers
 * are its requester and the workspace's owners and admins. Check their
 * actual access, including assignments, once we know who asked. Queue
 * entries, app-owned approvals and paused employees keep their lifecycle.
 */
const withoutReviewerSql = (orgId?: string) => and(
  orgId ? eq(agentActions.org_id, orgId) : undefined,
  eq(agentActions.approval_status, 'pending'),
  inArray(agentActions.approval_tier, ['quick', 'full']),
  notInArray(agentActions.action, OWN_LIFECYCLE_ACTIONS),
  sql`NOT EXISTS (SELECT 1 FROM agent_employees paused
    WHERE paused.id = ${agentActions.agent_employee_id} AND paused.org_id = ${agentActions.org_id}
      AND paused.is_active = false AND paused.is_deleted = false)`,
  sql`(SELECT NOT EXISTS (
      SELECT 1 FROM org_members candidate
      WHERE candidate.org_id = ${agentActions.org_id} AND candidate.is_active = true
        AND (candidate.role IN ('owner', 'admin') OR (candidate.role = 'member' AND candidate.user_id = original.id))
        AND ${reviewsActionSql(sql`candidate.user_id`, undefined, boundRequester('original'))}
      OFFSET 0
    ) FROM ${bindRequesterSql('original')})`,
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

type StoppedRequest = {
  id: string;
  kind: string;
  source_id: string | null;
  space_id: string | null;
  asker_id: string | null;
  employee_id: string | null;
  employee_name: string;
  told: boolean;
};

/** The requests behind closed events and actions, each once, whatever number of rows it left. */
async function requestsBehind(reader: Reader, orgId: string, eventIds: string[], mentionIds: string[], jobIds: string[] = []): Promise<StoppedRequest[]> {
  if (eventIds.length === 0 && mentionIds.length === 0 && jobIds.length === 0) return [];
  const ids = (list: string[]) => sql`(select jsonb_array_elements_text(${JSON.stringify(list)}::jsonb))`;
  const { rows } = await reader.execute(sql`
    with raw_requests as (
      select
        case when stopped.kind = 'approval.resolved' then asking.id else stopped.id end as id,
        case when stopped.kind = 'approval.resolved' then asking.kind else stopped.kind end as kind,
        case when stopped.kind = 'approval.resolved' then asking.source_id else stopped.source_id end as source_id,
        case when stopped.kind = 'approval.resolved' then asking.space_id else stopped.space_id end as space_id,
        case when stopped.kind = 'approval.resolved' then asking.actor_user_id else stopped.actor_user_id end as asker_id,
        stopped.agent_employee_id as employee_id
      from agent_channel_events stopped
      left join lateral (
        select r.id, r.kind, r.source_id, r.space_id, r.actor_user_id
        from (select 1 where stopped.kind = 'approval.resolved') gate
        cross join lateral ${askingRequestSql(sql`stopped.id`)} r
      ) asking on true
      where stopped.org_id = ${orgId}
        and stopped.id in ${ids(eventIds)}
        and (stopped.kind in (${sql.join(ASKING_EVENT_KINDS.map((k) => sql.raw(`'${k}'`)), sql`, `)}) or asking.id is not null)
      union all
      select mention.id, 'message.created', mention.message_id, null::text, ${actionRequesterIdSql('mention', 'defty')}, mention.agent_employee_id
      from agent_actions mention
      where mention.org_id = ${orgId} and mention.id in ${ids(mentionIds)}
      ${jobIds.length ? sql`union all
        select job.id, job.name, null, null,
          case when job.name = 'agent-employee-task' then job.data->>'assignedBy' else original.user_id end,
          job.data->>'employeeId'
        from job_queue job
        left join messages original on original.org_id = job.org_id and original.id = job.data->>'messageId'
        where job.org_id = ${orgId} and job.id in ${ids(jobIds)}
          and job.name in ('agent-employee-message','agent-employee-task')
          and not exists (select 1 from agent_channel_events delivered
            where delivered.org_id = job.org_id and delivered.agent_employee_id = job.data->>'employeeId'
              and delivered.source_id = coalesce(job.data->>'messageId', job.data->>'taskId')
              and delivered.created_at >= job.created_at)` : sql``}
    ),
    distinct_requests as (
      select distinct on (id) id, kind, source_id, space_id, asker_id, employee_id
      from raw_requests
      where id is not null
      order by id
    ),
    told_askers as (
      select distinct asker_membership.user_id
      from org_members asker_membership
      join users asker on asker.id = asker_membership.user_id
      where asker_membership.org_id = ${orgId}
        and asker_membership.is_active = true
        and asker.kind = 'human'
        and asker.is_agent = false
        and asker_membership.user_id in (select distinct asker_id from distinct_requests where asker_id is not null)
    )
    select
      request.id,
      request.kind,
      request.source_id,
      request.space_id,
      request.asker_id,
      agent.id as employee_id,
      coalesce(agent.name, 'Defty') as employee_name,
      (told_askers.user_id is not null) as told
    from distinct_requests request
    left join agent_employees agent on agent.id = request.employee_id and agent.org_id = ${orgId}
    left join told_askers on told_askers.user_id = request.asker_id
    order by request.id`);
  return rows as StoppedRequest[];
}

/** Resolve links only for single-request notices (multi-request notices always use a null link). */
async function loadSingleRequestLinks(
  reader: Reader,
  orgId: string,
  requests: readonly StoppedRequest[],
): Promise<Map<string, string | null>> {
  const links = new Map<string, string | null>();
  const eventRequests = requests.filter((request) => request.asker_id && request.source_id && (request.kind !== 'message.created' || request.space_id));
  if (eventRequests.length === 0) return links;
  const payload = JSON.stringify(eventRequests.map((r) => ({
    id: r.id,
    kind: r.kind,
    source_id: r.source_id,
    space_id: r.space_id,
    asker_id: r.asker_id,
    employee_id: r.employee_id,
  })));
  const { rows } = await reader.execute(sql`
    select
      req.id,
      (case
        when not ${askerKeepsSourceSql({
          orgId: sql`${orgId}::text`,
          employeeId: sql`req.employee_id`,
          kind: sql`req.kind`,
          sourceId: sql`req.source_id`,
          spaceId: sql`req.space_id`,
          actorId: sql`req.asker_id`,
        })} then null
        when req.kind = 'message.created' then '/chat?space=' || req.space_id || '&message=' || req.source_id
        when req.kind = 'document.commented' then (select '/d/' || commented.document_id from document_comments commented where commented.id = req.source_id)
        else (select '/tasks?task=' || project.prefix || '-' || task.number from tasks task join projects project on project.id = task.project_id where task.id = req.source_id)
      end) as link
    from jsonb_to_recordset(${payload}::jsonb) as req(
      id text,
      kind text,
      source_id text,
      space_id text,
      asker_id text,
      employee_id text
    )`);
  for (const row of rows as Array<{ id: string; link: string | null }>) {
    links.set(row.id, row.link ?? null);
  }
  return links;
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
  const eventResult = await reader.execute(sql`
    with
      current_ctx as materialized (${agentPolicyCteSql(sql`${orgId}`, sql`${employeeId}`)}),
      next_ctx as materialized (${agentPolicyCteSql(sql`${orgId}`, sql`${employeeId}`, { overrides: next })})
    select agent_channel_events.id
    from agent_channel_events
    join current_ctx on current_ctx.id = agent_channel_events.agent_employee_id and current_ctx.org_id = agent_channel_events.org_id
    join next_ctx on next_ctx.id = agent_channel_events.agent_employee_id and next_ctx.org_id = agent_channel_events.org_id
    where ${stoppedEventSql(scope, next, 'next_ctx')}
      and ${askerAuthorityRowSql('agent_channel_events', undefined, 'current_ctx')}
  `);
  const events = (eventResult.rows ?? []) as Array<{ id: string }>;
  const actions = await reader.select({ id: agentActions.id, delivery_id: deliveryId }).from(agentActions)
    .where(and(stoppedActionSql(scope, next), actionAskerAuthoritySql()));
  const { eventIds, mentionIds } = requestRows(events, actions);
  if (eventIds.length === 0 && mentionIds.length === 0) return 0;
  const ids = (list: string[]) => sql`(select jsonb_array_elements_text(${JSON.stringify(list)}::jsonb))`;
  const countRes = await reader.execute(sql`
    with raw_ids as (
      select
        case when stopped.kind = 'approval.resolved' then asking.id else stopped.id end as id
      from agent_channel_events stopped
      left join lateral (
        select r.id
        from (select 1 where stopped.kind = 'approval.resolved') gate
        cross join lateral ${askingRequestSql(sql`stopped.id`)} r
      ) asking on true
      where stopped.org_id = ${orgId}
        and stopped.id in ${ids(eventIds)}
        and (stopped.kind in (${sql.join(ASKING_EVENT_KINDS.map((k) => sql.raw(`'${k}'`)), sql`, `)}) or asking.id is not null)
      union all
      select mention.id
      from agent_actions mention
      where mention.org_id = ${orgId} and mention.id in ${ids(mentionIds)}
    )
    select count(distinct id)::int as total from raw_ids where id is not null
  `);
  return Number(((countRes.rows ?? [])[0] as { total?: number } | undefined)?.total ?? 0);
}

/**
 * Lock affected agents in canonical order (account -> membership -> employee
 * row) before locking any open requests or proposals, matching `manageAgent`
 * and `endAgentsOfDepartedInTx` so member removal, access settings and `/ack`
 * never wait on each other in opposite orders. `alsoEmployeeIds` adds agents
 * to the ones the rest of the scope finds.
 */
export async function lockAffectedAgentsInTx(tx: Tx, scope: Scope & { orgId: string; employeeIds?: string[]; alsoEmployeeIds?: string[] }, beforeWait: () => Promise<void> = async () => {}): Promise<void> {
  const agents = scope.employeeIds
    ? scope.employeeIds.length === 0 ? [] : await tx.select({ id: agentEmployees.id, user_id: agentEmployees.user_id })
        .from(agentEmployees)
        .where(and(eq(agentEmployees.org_id, scope.orgId), inArray(agentEmployees.id, scope.employeeIds)))
    : scope.employeeId
    ? await tx.select({ id: agentEmployees.id, user_id: agentEmployees.user_id })
        .from(agentEmployees)
        .where(and(eq(agentEmployees.org_id, scope.orgId), eq(agentEmployees.id, scope.employeeId)))
    : await tx.select({ id: agentEmployees.id, user_id: agentEmployees.user_id })
        .from(agentEmployees)
        .where(and(
          eq(agentEmployees.org_id, scope.orgId),
          or(
            scope.alsoEmployeeIds?.length ? inArray(agentEmployees.id, scope.alsoEmployeeIds) : undefined,
            scope.askerId ? eq(agentEmployees.user_id, scope.askerId) : undefined,
            scope.askerId ? and(eq(agentEmployees.created_by, scope.askerId), ne(agentEmployees.runtime_kind, DEFTY_SYSTEM_RUNTIME_KIND)) : undefined,
            sql`EXISTS (SELECT 1 FROM agent_channel_events open_ev
              WHERE open_ev.org_id = ${agentEmployees.org_id}
                AND open_ev.agent_employee_id = ${agentEmployees.id}
                AND open_ev.status IN (${sql.join(OPEN_EVENT_STATUSES.map((s) => sql`${s}`), sql`, `)})
                AND (open_ev.kind = 'approval.resolved'
                  OR (open_ev.kind IN (${sql.join(ASKING_EVENT_KINDS.map((k) => sql`${k}`), sql`, `)})
                    ${scope.askerId ? sql`AND open_ev.actor_user_id = ${scope.askerId}` : sql``})))`,
            sql`EXISTS (SELECT 1 FROM agent_actions open_act
              WHERE open_act.org_id = ${agentEmployees.org_id}
                AND open_act.agent_employee_id = ${agentEmployees.id}
                AND open_act.approval_status = 'pending'
                AND (open_act.channel_event_id IS NOT NULL OR open_act.message_id IS NOT NULL OR open_act.plan_id IS NOT NULL OR open_act.action = 'document_edit'))`,
          ),
        ));
  if (agents.length === 0) return;

  const accountIds = [...new Set(
    agents.map((agent) => agent.user_id).filter((uid): uid is string => Boolean(uid) && uid !== scope.askerId),
  )].sort();
  if (accountIds.length > 0) {
    await beforeWait();
    await tx.select({ id: users.id }).from(users).where(inArray(users.id, accountIds)).orderBy(users.id).for('no key update');
    await beforeWait();
    await tx.select({ id: orgMembers.id }).from(orgMembers)
      .where(and(eq(orgMembers.org_id, scope.orgId), inArray(orgMembers.user_id, accountIds)))
      .orderBy(orgMembers.user_id).for('no key update');
  }
  const employeeIds = [...new Set(agents.map((agent) => agent.id))].sort();
  await beforeWait();
  await tx.select({ id: agentEmployees.id }).from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, scope.orgId), inArray(agentEmployees.id, employeeIds)))
    .orderBy(agentEmployees.id).for('no key update');
}

export type StoppedWorkNoticeDraft = typeof notifications.$inferInsert;

/** What one access change stopped. Pass it to `finishStoppedAgentWork` after the commit. */
export type StoppedAgentWork = {
  orgId: string;
  requests: number;
  messageEventIds: string[];
  tasks: Array<{ taskId: string; employeeId: string }>;
  actionIds: string[];
  notices: StoppedWorkNoticeDraft[];
  hasMore: boolean;
};

// Deliveries can still be waiting for a worker to create the channel
// event or proposal. Retire their leases too, so a later resume cannot
// revive an old webhook, mention, assignment or trigger.
async function stopQueuedDeliveries(tx: Tx, orgId: string, employeeIds: string[], limit?: number) {
  const waiting = tx.select({ id: jobQueue.id }).from(jobQueue).where(queuedDeliverySql(orgId, employeeIds)).orderBy(jobQueue.id);
  const jobs = await tx.update(jobQueue).set({
    status: 'completed', completed_at: new Date(), error: STOPPED_WORK_DETAIL,
    lock_token: null, locked_by: null, lock_expires_at: null,
  }).where(limit ? inArray(jobQueue.id, waiting.limit(limit).for('update')) : queuedDeliverySql(orgId, employeeIds)).returning({ id: jobQueue.id });
  return jobs.map(job => job.id);
}

/** Deliveries to these agents that a worker has not turned into a request yet. */
function queuedDeliverySql(orgId: string, employeeIds: string[]) {
  const theirs = (column: SQL) => inArray(column, employeeIds);
  return and(
    eq(jobQueue.org_id, orgId), eq(jobQueue.queue, 'agent-jobs'), inArray(jobQueue.status, ['pending', 'running']),
    or(
      and(eq(jobQueue.name, 'employee-trigger'), theirs(sql`${jobQueue.data}->>'employee_id'`)),
      and(inArray(jobQueue.name, ['agent-employee-message', 'agent-employee-task']), theirs(sql`${jobQueue.data}->>'employeeId'`)),
      and(eq(jobQueue.name, 'agent-employee-trigger'), sql`${jobQueue.data}->>'triggerId' in (select owned.id from triggers owned
        where owned.org_id = ${orgId} and ${theirs(sql`owned.agent_employee_id`)})`),
    ),
  )!;
}

const openWorkOf = (orgId: string, employeeIds: string[]) => ({
  events: and(eq(agentChannelEvents.org_id, orgId), inArray(agentChannelEvents.agent_employee_id, employeeIds), inArray(agentChannelEvents.status, OPEN_EVENT_STATUSES)),
  actions: and(eq(agentActions.org_id, orgId), inArray(agentActions.agent_employee_id, employeeIds), eq(agentActions.approval_status, 'pending')),
});

/** On agent_employees: personal agents of a workspace that has them off, read at that moment, that still have something waiting. */
const switchedOffWithWorkSql = () => and(
  personalAgentRowSql, sql`not ${personalAgentsOnSql(agentEmployees.org_id)}`,
  sql`(exists (select 1 from agent_channel_events open_event where open_event.org_id = ${agentEmployees.org_id} and open_event.agent_employee_id = ${agentEmployees.id}
      and open_event.status in (${sql.join(OPEN_EVENT_STATUSES.map((status) => sql`${status}`), sql`, `)}))
    or exists (select 1 from agent_actions open_action where open_action.org_id = ${agentEmployees.org_id} and open_action.agent_employee_id = ${agentEmployees.id}
      and open_action.approval_status = 'pending' and open_action.action not in (${sql.join(OWN_LIFECYCLE_ACTIONS.map((action) => sql`${action}`), sql`, `)}))
    or exists (select 1 from job_queue open_job where open_job.org_id = ${agentEmployees.org_id} and open_job.queue = 'agent-jobs' and open_job.status in ('pending', 'running')
      and open_job.name in ('agent-employee-message', 'agent-employee-task') and open_job.data->>'employeeId' = ${agentEmployees.id}))`,
)!;

/**
 * Held by each batch that cancels the work of personal agents (shared), before
 * any row, and by the switch when it turns them on (alone). So no batch that
 * read them as off is still cancelling once they are on.
 */
export async function lockPersonalAgentWork(tx: Tx, orgId: string, hold: 'batch' | 'switch'): Promise<void> {
  const key = sql`hashtextextended(${`personal-agent-work:${orgId}`}, 0)`;
  await tx.execute(hold === 'switch' ? sql`SELECT pg_advisory_xact_lock(${key})` : sql`SELECT pg_advisory_xact_lock_shared(${key})`);
}

/** From here in this transaction, a wait for a lock fails once `until` has come. Each wait counts anew, so this is said again before the next one. */
export async function waitForLocksUntil(tx: Tx, until: number): Promise<void> {
  await tx.execute(sql`SELECT set_config('lock_timeout', ${String(Math.max(1, Math.ceil(until - Date.now())))}, true)`);
}

/** Whether personal agents of this workspace, which has them off, still have something waiting. */
export async function personalAgentWorkWaits(reader: Reader, orgId: string): Promise<boolean> {
  const [waiting] = await reader.select({ id: agentEmployees.id }).from(agentEmployees).where(and(eq(agentEmployees.org_id, orgId), switchedOffWithWorkSql())).limit(1);
  return Boolean(waiting);
}

type StopScope = (Scope & { orgId: string; oneBatch?: boolean; takeover?: false; personalOff?: false })
  | { orgId: string; personalOff: true; until?: number; takeover?: false; employeeId?: never; askerId?: never; commentId?: never; oneBatch?: never }
  | {
    orgId: string; employeeId: string; takeover: true; newOwnerId: string; oneBatch?: never; personalOff?: false;
    approvalResolver: Pick<PostgresAppRunApprovalResolver, 'expireOnTakeoverInTx'>;
  };

/**
 * Stop, in the caller's transaction, at most one batch of work in `scope`
 * whose asker may no longer ask. Run it after the access change, so the rule
 * sees it. If more rows remain, an immediate sweep job is enqueued in the same
 * transaction. Notices are returned as drafts and written after commit in
 * `finishStoppedAgentWork`.
 */
export async function closeStoppedAgentWorkInTx(tx: Tx, scope: StopScope): Promise<StoppedAgentWork> {
  const waitNoLonger = async () => { if (scope.personalOff && scope.until !== undefined) await waitForLocksUntil(tx, scope.until); };
  await waitNoLonger();
  if (scope.personalOff) await lockPersonalAgentWork(tx, scope.orgId, 'batch');
  const switchedOff = scope.personalOff ? (await tx.select({ id: agentEmployees.id }).from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, scope.orgId), switchedOffWithWorkSql())).orderBy(agentEmployees.id).limit(AGENT_BATCH)).map((row) => row.id) : null;
  if (switchedOff?.length === 0) return { orgId: scope.orgId, requests: 0, messageEventIds: [], tasks: [], actionIds: [], notices: [], hasMore: false };
  await lockAffectedAgentsInTx(tx, switchedOff ? { orgId: scope.orgId, employeeIds: switchedOff } : scope, waitNoLonger);
  await waitNoLonger();

  // A takeover ends the old account's entire queue, even for sources the
  // new account can also see. This includes deliveries without an asker.
  // Turning personal agents off ends all of theirs.
  const ended = switchedOff ?? (scope.takeover ? [scope.employeeId] : null);
  const jobs = ended ? await stopQueuedDeliveries(tx, scope.orgId, ended, switchedOff ? BATCH : undefined) : [];
  const eventFilter = ended ? openWorkOf(scope.orgId, ended).events : stoppedEventSql(scope);
  // A guest can still open the original room or document while losing
  // the right to decide. Keep the proposal if a manager can take it.
  // Read the changed membership in this transaction. A workspace-wide
  // pass also picks up proposals from before this check was added.
  const checkReviewers = !scope.takeover && !ended && (scope.askerId
    ? (await tx.select({ id: orgMembers.id }).from(orgMembers).where(and(
        eq(orgMembers.org_id, scope.orgId), eq(orgMembers.user_id, scope.askerId),
        eq(orgMembers.role, 'guest'), eq(orgMembers.is_active, true),
      )).limit(1)).length > 0
    : !scope.employeeId && !scope.commentId);
  const actionFilter = ended ? and(openWorkOf(scope.orgId, ended).actions, switchedOff ? notInArray(agentActions.action, OWN_LIFECYCLE_ACTIONS) : undefined)
    : or(
        stoppedActionSql(scope),
        'commentId' in scope && scope.commentId ? undefined : stoppedPlanStepSql(scope),
        checkReviewers ? withoutReviewerSql(scope.orgId) : undefined,
      );

  await waitNoLonger();
  const waitingEventsRes = scope.employeeId && !scope.takeover
    ? await tx.execute(sql`
        with agent_ctx as materialized (${agentPolicyCteSql(sql`${scope.orgId}`, sql`${scope.employeeId}`)})
        select agent_channel_events.id, agent_channel_events.kind, agent_channel_events.actor_user_id
        from agent_channel_events
        join agent_ctx
          on agent_ctx.id = agent_channel_events.agent_employee_id
         and agent_ctx.org_id = agent_channel_events.org_id
        where ${stoppedEventSql(scope, undefined, 'agent_ctx')}
        order by agent_channel_events.id
        limit ${BATCH + 1}
        for update of agent_channel_events
      `)
    : null;
  const selectEvents = tx.select({ id: agentChannelEvents.id, kind: agentChannelEvents.kind, actor_user_id: agentChannelEvents.actor_user_id }).from(agentChannelEvents)
    .where(eventFilter).orderBy(agentChannelEvents.id).for('update');
  const waitingEvents = waitingEventsRes
    ? (waitingEventsRes.rows as Array<{ id: string; kind: string; actor_user_id: string | null }>)
    : await (scope.takeover ? selectEvents : selectEvents.limit(BATCH + 1));

  const moreEvents = !scope.takeover && waitingEvents.length > BATCH;
  const eventBatch = moreEvents ? waitingEvents.slice(0, BATCH) : waitingEvents;
  // Only a human request can be missing its asker. System work such as a
  // webhook needs the stop reason to prevent retry after takeover.
  const missingAsker = (kind: string, actorId: string | null) =>
    actorId === null && ASKING_EVENT_KINDS.some(askingKind => askingKind === kind);
  const unknownAskerEventIds = new Set<string>(
    eventBatch.filter(row => missingAsker(row.kind, row.actor_user_id)).map(row => row.id),
  );
  const approvalEventIds = eventBatch.filter((row) => row.kind === 'approval.resolved').map((row) => row.id);
  if (approvalEventIds.length > 0) {
    const approvalRoots = await tx.execute(sql`
      select stopped.id, asking.actor_user_id
      from agent_channel_events stopped
      join lateral ${askingRequestSql(sql`stopped.id`)} asking on true
      where stopped.org_id = ${scope.orgId}
        and stopped.id = ANY(${sql.param(approvalEventIds)}::text[])
    `);
    for (const row of (approvalRoots.rows ?? []) as Array<{ id: string; actor_user_id: string | null }>) {
      if (row.actor_user_id === null) unknownAskerEventIds.add(row.id);
    }
  }
  const unknownEventArray = [...unknownAskerEventIds];
  const isUnknownEventSql = unknownEventArray.length > 0
    ? sql`(${agentChannelEvents.id} = ANY(${sql.param(unknownEventArray)}::text[]))`
    : sql`false`;

  const events: Array<{ id: string; agent_employee_id: string; source_kind: string | null; source_id: string | null }> = eventBatch.length > 0
    ? await tx.update(agentChannelEvents).set({
        status: 'cancelled',
        work_outcome: 'cancelled',
        outcome_detail: sql`case when ${isUnknownEventSql} then null else ${STOPPED_WORK_DETAIL} end`,
        outcome_at: sql`now()`,
        completed_at: sql`coalesce(${agentChannelEvents.completed_at}, now())`,
        error: sql`case when ${isUnknownEventSql} then null else ${ASKER_LOST_ACCESS_REASON} end`,
        claim_token: sql`case when ${isUnknownEventSql} then null else ${agentChannelEvents.claim_token} end`,
        claim_owner: sql`case when ${isUnknownEventSql} then null else ${agentChannelEvents.claim_owner} end`,
        claimed_at: sql`case when ${isUnknownEventSql} then null else ${agentChannelEvents.claimed_at} end`,
        lease_expires_at: sql`case when ${isUnknownEventSql} then null else ${agentChannelEvents.lease_expires_at} end`,
        updated_at: sql`now()`,
      }).where(inArray(agentChannelEvents.id, eventBatch.map((row) => row.id))).returning({
        id: agentChannelEvents.id,
        agent_employee_id: agentChannelEvents.agent_employee_id,
        source_kind: agentChannelEvents.source_kind,
        source_id: agentChannelEvents.source_id,
      })
    : [];

  const selectActions = tx.select({
    action: agentActions,
    delivery_id: deliveryId,
    delivery_actor_id: sql<string | null>`(
      select ev.actor_user_id from agent_channel_events ev
      where ev.id = ${deliveryId} and ev.org_id = ${agentActions.org_id}
    )`,
    delivery_kind: sql<string | null>`(
      select ev.kind from agent_channel_events ev
      where ev.id = ${deliveryId} and ev.org_id = ${agentActions.org_id}
    )`,
  }).from(agentActions)
    .where(actionFilter).orderBy(agentActions.id).for('update');
  await waitNoLonger();
  const waitingActions = await (scope.takeover ? selectActions : selectActions.limit(BATCH + 1));
  const moreActions = !scope.takeover && waitingActions.length > BATCH;
  const actionBatch = moreActions ? waitingActions.slice(0, BATCH) : waitingActions;
  const knownActionRows: Array<typeof agentActions.$inferSelect> = [];
  const unknownActionRows: Array<typeof agentActions.$inferSelect> = [];
  const expiredRuns: string[] = [];
  for (const row of actionBatch) {
    if (scope.takeover && row.action.action === APP_RUN_APPROVAL_ACTION) {
      await scope.approvalResolver.expireOnTakeoverInTx(tx, row.action, scope.newOwnerId, ASKER_LOST_ACCESS_REASON);
      expiredRuns.push(row.action.id);
      continue;
    }
    const isUnknown = Boolean(
      row.delivery_id && (
        unknownAskerEventIds.has(row.delivery_id)
        || row.delivery_kind === null || missingAsker(row.delivery_kind, row.delivery_actor_id)
      ),
    );
    if (isUnknown) unknownActionRows.push(row.action);
    else knownActionRows.push(row.action);
  }
  await waitNoLonger();
  const closedKnown = await closePendingActionsInTx(tx, scope.orgId, knownActionRows, ASKER_LOST_ACCESS_REASON);
  await waitNoLonger();
  const closedUnknown = await closePendingActionsInTx(tx, scope.orgId, unknownActionRows, UNKNOWN_ASKER_REASON);
  const closed = new Set<string>([...expiredRuns, ...closedKnown, ...closedUnknown]);
  const actions = actionBatch.flatMap((row) => (closed.has(row.action.id) ? [{ id: row.action.id, delivery_id: row.delivery_id, requested: !ended || Boolean(row.delivery_id || row.action.message_id) }] : []));

  const hasMore = moreEvents || moreActions || (switchedOff !== null && (switchedOff.length === AGENT_BATCH || jobs.length === BATCH));
  if (hasMore && !switchedOff) {
    await enqueue(
      QUEUE_NAMES.SCHEDULED_JOBS,
      STOPPED_AGENT_WORK_SWEEP_JOB,
      { orgId: scope.orgId },
      { orgId: scope.orgId, executor: tx },
    );
  }

  const knownEvents = events.filter((event) => !unknownAskerEventIds.has(event.id));
  const { eventIds, mentionIds } = requestRows(knownEvents, actions.filter((row) => row.requested));
  const requests = (await requestsBehind(tx, scope.orgId, eventIds, mentionIds, jobs))
    .filter((request) => request.asker_id !== null);
  const notices = await buildNoticeDrafts(tx, scope.orgId, requests);
  return {
    orgId: scope.orgId,
    requests: requests.length,
    messageEventIds: eventBatch.filter(event => event.kind === 'message.created').map(event => event.id),
    tasks: knownEvents.flatMap((event) => (event.source_kind === 'task' && event.source_id ? [{ taskId: event.source_id, employeeId: event.agent_employee_id }] : [])),
    actionIds: actions.map((action) => action.id),
    notices,
    hasMore,
  };
}

/** One line per asker and agent, built as plain drafts to be inserted after commit. */
async function buildNoticeDrafts(reader: Reader, orgId: string, requests: readonly StoppedRequest[]): Promise<StoppedWorkNoticeDraft[]> {
  const byAsker = new Map<string, StoppedRequest[]>();
  for (const request of requests) {
    if (!request.told || !request.asker_id) continue;
    const key = `${request.asker_id}:${request.employee_id}`;
    const existing = byAsker.get(key);
    if (existing) existing.push(request);
    else byAsker.set(key, [request]);
  }
  const singles: StoppedRequest[] = [];
  for (const group of byAsker.values()) {
    if (group.length === 1) singles.push(group[0]!);
  }
  const singleLinks = singles.length > 0 ? await loadSingleRequestLinks(reader, orgId, singles) : new Map<string, string | null>();
  const notices: StoppedWorkNoticeDraft[] = [];
  for (const [first, ...more] of byAsker.values()) {
    const what = more.length > 0 ? `Your ${more.length + 1} requests` : 'Your request';
    notices.push({
      org_id: orgId,
      user_id: first!.asker_id!,
      type: 'system',
      title: `${what} to ${first!.employee_name} stopped because access changed.`,
      link: more.length > 0 ? null : (singleLinks.get(first!.id) ?? null),
      metadata: { subtype: 'agent_request_stopped', agent_employee_id: first!.employee_id },
    });
  }
  return notices;
}

/** After the commit: approval items, the askers' lines, and open task pages. A failure is logged; the sweep repairs approval items. */
export async function finishStoppedAgentWork(work: StoppedAgentWork): Promise<void> {
  try {
    if (work.messageEventIds.length) {
      const { refreshDeliveryLines } = await import('./agent-delivery-line.js');
      await refreshDeliveryLines(work.orgId, { eventIds: work.messageEventIds });
    }
    await finishLostRoomCancellations(work.orgId, work.actionIds);
    if (work.notices.length > 0) {
      const created = await createNotificationsIfAllowed(work.notices);
      if (created.length > 0) {
        await emitVisibleNotifications(created.map(({ id, org_id, user_id }) => ({ id, org_id, user_id })));
      }
    }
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

/**
 * After a workspace turned personal agents off: cancel what waits for them,
 * each batch in a transaction of its own. The switch is read again in every
 * batch, so nothing is cancelled once they are on again. What a stopped or
 * failed call leaves over, the sweep cancels in the same way. With `until`, no
 * batch begins after that time (but one always runs), and none waits longer for a lock.
 */
export async function cancelPersonalAgentWork(orgId: string, until?: number): Promise<number> {
  let count = 0;
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const work = await db.transaction((tx) => closeStoppedAgentWorkInTx(tx, { orgId, personalOff: true, until }));
    await finishStoppedAgentWork(work);
    count += work.requests;
    if (!work.hasMore || (until !== undefined && Date.now() >= until)) break;
  }
  return count;
}

/** The sweep: what no access change closed at once, one batch per workspace and pass. Returns the number of requests and proposals closed. */
export async function sweepStoppedAgentWork(scope?: { orgId?: string }): Promise<number> {
  const orgIds = new Set<string>();
  if (scope?.orgId) {
    orgIds.add(scope.orgId);
  } else {
    for (const rows of [
      await db.selectDistinct({ org_id: agentChannelEvents.org_id }).from(agentChannelEvents).where(stoppedEventSql({})).limit(100),
      await db.selectDistinct({ org_id: agentActions.org_id }).from(agentActions).where(or(stoppedActionSql({}), deletedMessageActionSql({}))).limit(100),
      await db.selectDistinct({ org_id: agentActions.org_id }).from(agentActions).where(stoppedPlanStepSql({})).limit(100),
      await db.selectDistinct({ org_id: agentActions.org_id }).from(agentActions).where(withoutReviewerSql()).limit(100),
      await db.selectDistinct({ org_id: agentEmployees.org_id }).from(agentEmployees).where(switchedOffWithWorkSql()).limit(100),
    ]) for (const row of rows) orgIds.add(row.org_id);
  }
  let count = 0;
  for (const orgId of orgIds) {
    count += await cancelPersonalAgentWork(orgId);
    const work = await db.transaction((tx) => closeStoppedAgentWorkInTx(tx, { orgId, oneBatch: true }));
    await finishStoppedAgentWork(work);
    const proposals = await db.transaction((tx) => closeDeletedMessageProposalsInTx(tx, orgId));
    await finishLostRoomCancellations(orgId, proposals);
    count += work.requests + proposals.length;
  }
  return count;
}
