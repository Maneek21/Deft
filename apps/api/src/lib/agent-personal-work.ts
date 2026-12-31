import { and, eq, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { db } from './db.js';
import { agentActions, agentEmployees, taskActivity, taskAssignees } from '@deft/db/schema';
import { currentEmployeeOwnerSql } from './agent-owner-rule.js';
import { agentOwnership, personalEmployeeSql } from './agent-personal-program.js';
import { currentTaskAssignmentEventSql } from './task-assignment-revision.js';
import { acceptsHeartbeatSql, acceptsTriggerSql } from './agent-trigger-authority.js';

type Work =
  | { kind: 'action'; approver?: string; immediate?: boolean }
  | { kind: 'assignment'; orgId: string; employeeId: string; task: SQLWrapper }
  | { kind: 'operator'; orgId: string | SQLWrapper; employeeId: string | SQLWrapper; actor: string | SQLWrapper | null; review?: boolean }
  | { kind: 'seat'; orgId: string; userId: SQLWrapper | string; actor: string | null }
  | { kind: 'record'; orgId: string; employeeId: string; holder: 'employee' | 'human'; holderId: string; assignedBy?: string }
  | { kind: 'attention'; orgId: string; employeeId: string; delivery: SQLWrapper }
  | { kind: 'event'; id: SQLWrapper }
  | { kind: 'eventRow'; eventAlias: string; policyAlias: string }
  | { kind: 'message'; orgId: string; employeeId: string; author: SQLWrapper }
  | { kind: 'plan'; orgId: SQLWrapper; employeeId: SQLWrapper; planUser: SQLWrapper; steps: SQLWrapper };

// Deliberately separate from the tool registry. Registering a tool does not
// grant it delivery on somebody's personal program.
const nativeActions = sql`('create_task', 'update_task_status', 'bulk_update_tasks', 'assign_task', 'post_message',
  'create_reminder', 'add_knowledge', 'wiki_write', 'comment_on_task', 'set_due_date', 'set_priority',
  'add_label', 'close_task', 'reopen_task', 'add_dependency', 'remove_dependency', 'create_note', 'note_to_wiki',
  'create_document', 'edit_document', 'write_sheet_cells', 'comment_on_document', 'post_thread_reply',
  'link_decision_to_tasks', 'mark_decision_implemented', 'module_record_task_link', 'module_record_task_unlink',
  'module_record_create', 'module_record_bulk_create', 'module_record_update', 'module_record_archive', 'document_send', 'app_reminder_propose')`;
const mcpActions = sql`('task_create', 'task_update', 'add_task_comment', 'message_post', 'send_message',
  'memory_update', 'wiki_create', 'wiki_update', 'workspace_plan_import', 'email_send', 'app_record_mirror_nominate')`;

/** Additional assignees are recorded by account in the new value on addition and the old value on removal. */
export const ADDED_AN_ASSIGNEE = 'added_an_assignee';
export const REMOVED_AN_ASSIGNEE = 'removed_an_assignee';

function directEvent(event: SQLWrapper, owner: SQLWrapper) {
  return sql`(${event}.actor_user_id = ${owner} and (
    (${event}.kind = 'message.created' and ${event}.source_kind = 'message')
    or (${event}.kind in ('task.assigned', 'task.commented', 'task.status_changed') and ${event}.source_kind = 'task')
    or (${event}.kind = 'document.commented' and ${event}.source_kind = 'document_comment')
    or (${event}.kind in ('certification.challenge', 'certification.restart_proof') and ${event}.source_kind = 'certification')
  ))`;
}

function approvedSteps(steps: SQLWrapper, owner: SQLWrapper) {
  return sql`(case when jsonb_typeof(${steps}) = 'array' then jsonb_array_length(${steps}) > 0
    and not exists (select from jsonb_array_elements(${steps}) step
      where step->>'approved_by_user_id' is distinct from ${owner}) else false end)`;
}

/**
 * What an action itself says about whose work it is; `provenWorkSql` follows
 * the delivery it answers. `released`: the owner decided it, or it runs at
 * once on the agent's own authenticated call.
 */
function actionProof(row: SQLWrapper, owner: SQLWrapper, released: SQL) {
  return sql`(case
    when ${row}.source = 'heartbeat' and ${row}.action = 'heartbeat_tick' then
      ${row}.user_id = ${agentEmployees.user_id} and ${acceptsHeartbeatSql(sql`${row}.params->>'heartbeat_revision'`)}
    when ${row}.source = 'trigger' and ${row}.action = 'trigger_dispatch' then
      ${row}.user_id = ${agentEmployees.user_id} and ${acceptsTriggerSql({
        kind: sql`${row}.params->>'trigger_kind'`,
        context: sql`(${row}.params->'trigger_payload')`,
        webhookSlug: sql`${row}.params->'trigger_payload'->>'webhook_slug'`,
        triggerId: sql`${row}.params->>'trigger_id'`,
      })}
    when ${row}.source = 'plan' and (${row}.action in ${nativeActions} or starts_with(${row}.action, 'mcp__')) then
      ${row}.user_id = ${owner} and exists (select from agent_plans bound
        where bound.id = ${row}.plan_id and bound.org_id = ${row}.org_id
          and bound.agent_employee_id = ${row}.agent_employee_id and bound.user_id = ${owner}
          and bound.status in ('approved', 'executing', 'paused') and ${approvedSteps(sql`bound.steps`, owner)}
          and exists (select from jsonb_array_elements(bound.steps) step
            where step->>'id' = ${row}.plan_step_id and step->>'tool' = ${row}.action))
    when ${row}.source = 'mention' and ${row}.action = 'chat_mention' then
      ${row}.user_id = ${owner} and exists (select from messages mention where mention.org_id = ${row}.org_id
        and mention.id = ${row}.message_id and mention.user_id = ${owner})
    when ${row}.source = 'task_assignment' and ${row}.action = 'task_assigned' then
      ${row}.user_id = ${owner} and exists (select from agent_channel_events assigned
        where assigned.org_id = ${row}.org_id and assigned.agent_employee_id = ${row}.agent_employee_id
          and assigned.id = ${row}.channel_event_id and assigned.kind = 'task.assigned'
          and assigned.source_id = ${row}.params->>'task_id' and ${currentTaskAssignmentEventSql('assigned')})
    when (${row}.source in ('native', 'runtime', 'background', 'mcp_api', 'mcp') and ${row}.action in ${nativeActions})
      or (${row}.source = 'mcp' and ${row}.action in ${mcpActions})
      or (${row}.source = 'external_decision' and ${row}.action = 'external_decision') then
      ${row}.user_id = ${owner} or (${row}.user_id = ${agentEmployees.user_id} and (${row}.channel_event_id is not null or ${released}))
    when ${row}.source = 'app_run' and ${row}.action = 'app_run_invoke' then
      ${released}
    else false end)`;
}

/** Approvals followed back to the first request, as the source and requester rules follow them. */
const MAX_APPROVAL_STEPS = 16;

/**
 * The way back from a delivery, or from an action (which must prove itself
 * too), is the owner's work at every step: the owner's own decision on a
 * step, and so back to a request they made or to a proposal the agent made by
 * itself. Every link names the current owner, so one that names an earlier
 * owner, someone else, no stored decision or an unknown step ends the walk
 * with nothing to show for it, as a circle or a longer way back does.
 */
function provenWorkSql(from: { orgId: SQLWrapper; employeeId: SQLWrapper; event: SQLWrapper; action?: SQLWrapper }, owner: SQLWrapper, released?: SQL) {
  const ofAgent = (alias: string) => sql`${sql.raw(alias)}.org_id = ${from.orgId} and ${sql.raw(alias)}.agent_employee_id = ${from.employeeId}`;
  return sql`(
    with recursive way as (
      select ${from.action ?? sql`null`}::text as action_id, ${from.event}::text as event_id, 0 as hops, array[${from.event}]::text[] as path
      union all
      select decided.id, decided.channel_event_id, way.hops + 1, way.path || decided.channel_event_id
      from way
      join agent_channel_events told on told.id = way.event_id and ${ofAgent('told')}
        and told.kind = 'approval.resolved' and told.actor_user_id = ${owner}
        and told.source_kind in ('approval', 'external_decision', 'task', 'message', 'document_comment')
      join agent_actions decided on decided.id = split_part(told.idempotency_key, ':', 2) and ${ofAgent('decided')}
        and told.idempotency_key = 'approval.resolved:' || decided.id || ':' || decided.approval_status
        -- Only some rejections keep who made them. The delivery always names them.
        and ((decided.approval_status = 'approved' and decided.approved_by_user_id = ${owner})
          or (decided.approval_status = 'rejected' and coalesce(decided.approved_by_user_id = ${owner}, true)))
      where way.hops < ${MAX_APPROVAL_STEPS} and (decided.channel_event_id = any(way.path)) is not true
    )
    select bool_and(way.action_id is null
        or coalesce(${actionProof(sql`done`, owner, sql`(way.hops > 0 or ${released ?? sql`false`})`)}, false))
      and bool_or(case when way.event_id is null then way.action_id is not null
        else exists (select from agent_channel_events asked where asked.id = way.event_id and ${ofAgent('asked')}
          and ${directEvent(sql`asked`, owner)}) end)
    from way left join agent_actions done on done.id = way.action_id and ${ofAgent('done')}
  )`;
}

/**
 * The delivery boundary, in addition to live room, source and lease checks.
 * A personal program needs positive evidence from the stored request. A
 * decision continues the original request, not one made by the approver.
 * All other work remains available to shared agents under their usual rules.
 */
export function personalWorkAllowedSql(work: Work): SQL<boolean> {
  if (work.kind === 'eventRow') {
    // The bulk reader sends approval continuations through the single-event path.
    const policy = sql.identifier(work.policyAlias);
    return sql<boolean>`(not ${policy}.personal_program or ${directEvent(sql.identifier(work.eventAlias), sql`${policy}.owner_trimmed`)} is true)`;
  }
  const owner = sql`work_owner.owner_user_id`;
  function allowed(orgId: SQLWrapper | string, employeeId: SQLWrapper | string, proof: SQL) {
    return sql<boolean>`exists (select from ${agentEmployees}
      cross join lateral (select ${currentEmployeeOwnerSql(sql`agent_employees.org_id`)} as owner_user_id offset 0) work_owner
      where ${agentEmployees.org_id} = ${orgId} and ${agentEmployees.id} = ${employeeId}
        and (not ${personalEmployeeSql()} or (${owner} is not null and ${proof})))`;
  }
  switch (work.kind) {
    case 'operator':
    case 'seat': {
      // A human or a shared employee keeps the ordinary authorization rules.
      // Ownerless proposals can still be read and declined, never run.
      const target = work.kind === 'seat' ? sql`operated.user_id = ${work.userId}` : sql`operated.id = ${work.employeeId}`;
      const agent = agentOwnership('operated');
      return sql<boolean>`not exists (select from agent_employees operated where operated.org_id = ${work.orgId}
        and ${target} and ${agent.personal}
        and ${work.kind === 'operator' && work.review
          // Null, so not refused, when nobody owns it.
          ? sql`${agent.reviewer} <> coalesce(${work.actor}, '')`
          : sql`(${agent.liveOwner} = ${work.actor}) is not true`})`;
    }
    case 'attention':
      return allowed(work.orgId, work.employeeId, sql`exists (select from native_mention_deliveries nd
        where nd.org_id = ${agentEmployees.org_id} and nd.id = ${work.delivery}
          and nd.recipient_user_id = ${agentEmployees.user_id} and nd.actor_user_id = ${owner})`);
    case 'assignment':
      return allowed(work.orgId, work.employeeId, sql`(exists (select from agent_channel_events assignment
        where assignment.org_id = ${agentEmployees.org_id} and assignment.agent_employee_id = ${agentEmployees.id}
          and assignment.kind = 'task.assigned' and assignment.source_kind = 'task'
          and assignment.source_id = ${work.task} and assignment.actor_user_id = ${owner}
          and assignment.status <> 'cancelled' and ${currentTaskAssignmentEventSql('assignment')})
        or exists (select from ${taskAssignees} added
          join ${taskActivity} given on given.org_id = ${agentEmployees.org_id} and given.task_id = added.task_id
            and given.action = ${ADDED_AN_ASSIGNEE} and given.new_value = added.user_id and given.user_id = ${owner}
          where added.task_id = ${work.task} and added.user_id = ${agentEmployees.user_id}))`);
    case 'record':
      return allowed(work.orgId, work.employeeId, work.holder === 'employee'
        // Without a handoff the employee itself created the record. A
        // transfer to it must have been made by today's owner.
        ? sql`${agentEmployees.id} = ${work.holderId}
          ${work.assignedBy === undefined ? sql`` : sql`and ${owner} = ${work.assignedBy}`}` : sql`${owner} = ${work.holderId}`);
    case 'message':
      return allowed(work.orgId, work.employeeId, sql`${work.author} = ${owner}`);
    case 'plan':
      return allowed(work.orgId, work.employeeId,
        sql`(${work.planUser} = ${owner} and ${approvedSteps(work.steps, owner)})`);
    case 'action': {
      // A live owner may approve the employee's own proposal. A direct
      // authenticated MCP call is already running on that employee, but any
      // request it is answering must also have come from the owner.
      const decision = work.approver === undefined ? undefined : sql`${owner} = ${work.approver}`;
      const self = sql`(agent_actions.source = 'mcp' and agent_actions.user_id = ${agentEmployees.user_id}
        and agent_actions.user_id = ${work.approver ?? null})`;
      const release = work.immediate ? self : decision;
      const proof = provenWorkSql({ orgId: sql`agent_actions.org_id`, employeeId: sql`agent_actions.agent_employee_id`,
        event: sql`agent_actions.channel_event_id`, action: sql`agent_actions.id` }, owner, release);
      const authorization = !decision ? proof
        : sql`((${decision}${work.immediate ? sql` or ${self}` : sql``}) and ${proof})`;
      const authorized = allowed(sql`agent_actions.org_id`, sql`agent_actions.agent_employee_id`, authorization);
      // A revision-bearing private tick stays private even if a custom
      // adapter has since disconnected and been reset to a shared employee.
      return sql<boolean>`(${authorized} and (agent_actions.action <> 'heartbeat_tick'
        or not (agent_actions.params ? 'heartbeat_revision') or exists (select from ${agentEmployees}
          where ${agentEmployees.org_id} = agent_actions.org_id and ${agentEmployees.id} = agent_actions.agent_employee_id
            and ${agentEmployees.heartbeat_enabled} and ${agentEmployees.heartbeat_overrides}->>'heartbeat_revision'
              = agent_actions.params->>'heartbeat_revision')))`;
    }
    case 'event':
      return sql<boolean>`exists (select from agent_channel_events delivery where delivery.id = ${work.id}
        and ${allowed(sql`delivery.org_id`, sql`delivery.agent_employee_id`,
          provenWorkSql({ orgId: sql`delivery.org_id`, employeeId: sql`delivery.agent_employee_id`, event: sql`delivery.id` }, owner))})`;
  }
}

/** Recheck a durable decision at execution, including a resumed claim. */
export async function mayRunApprovedAction(
  row: { id: string; org_id: string; agent_employee_id?: string | null }, actor: string | null,
  immediate = false,
) {
  if (!row.agent_employee_id) return true;
  const [allowed] = await db.select({ id: agentActions.id }).from(agentActions).where(and(
    eq(agentActions.id, row.id), eq(agentActions.org_id, row.org_id),
    eq(agentActions.agent_employee_id, row.agent_employee_id),
    personalWorkAllowedSql({ kind: 'action', approver: actor ?? '', immediate }),
  ));
  return Boolean(allowed);
}
