import { and, eq, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { db } from './db.js';
import { agentActions, agentEmployees } from '@deft/db/schema';
import { currentEmployeeOwnerSql } from './agent-owner-rule.js';
import { personalEmployeeSql } from './agent-personal-program.js';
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
  'module_record_create', 'module_record_bulk_create', 'module_record_update', 'module_record_archive', 'document_send')`;
const mcpActions = sql`('task_create', 'task_update', 'add_task_comment', 'message_post', 'send_message',
  'memory_update', 'wiki_create', 'wiki_update', 'workspace_plan_import', 'email_send', 'app_record_mirror_nominate')`;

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

function actionProof(row: SQLWrapper, owner: SQLWrapper, release?: SQL) {
  const linked = sql`exists (select from agent_channel_events original
    where original.org_id = ${row}.org_id and original.agent_employee_id = ${row}.agent_employee_id
      and original.id = ${row}.channel_event_id and ${directEvent(sql`original`, owner)})`;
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
    when ${row}.source = 'plan' and ${row}.action in ${nativeActions} then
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
      ${row}.user_id = ${owner} or (${row}.user_id = ${agentEmployees.user_id} and (${row}.channel_event_id is not null
        ${release ? sql`or ${release}` : sql``}))
    when ${row}.source = 'app_run' and ${row}.action = 'app_run_invoke' then
      ${release ?? sql`false`}
    else false end and (${row}.channel_event_id is null or ${linked}))`;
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
      const target = work.kind === 'seat' ? sql`${agentEmployees.user_id} = ${work.userId}`
        : sql`${agentEmployees.id} = ${work.employeeId}`;
      const live = currentEmployeeOwnerSql(sql`agent_employees.org_id`);
      return sql<boolean>`not exists (select from ${agentEmployees} where ${agentEmployees.org_id} = ${work.orgId}
        and ${target} and ${personalEmployeeSql()}
        ${work.kind === 'operator' && work.review ? sql`and ${live} is not null` : sql``}
        and (${live} = ${work.actor}) is not true)`;
    }
    case 'attention':
      return allowed(work.orgId, work.employeeId, sql`exists (select from native_mention_deliveries nd
        where nd.org_id = ${agentEmployees.org_id} and nd.id = ${work.delivery}
          and nd.recipient_user_id = ${agentEmployees.user_id} and nd.actor_user_id = ${owner})`);
    case 'assignment':
      return allowed(work.orgId, work.employeeId, sql`exists (select from agent_channel_events assignment
        where assignment.org_id = ${agentEmployees.org_id} and assignment.agent_employee_id = ${agentEmployees.id}
          and assignment.kind = 'task.assigned' and assignment.source_kind = 'task'
          and assignment.source_id = ${work.task} and assignment.actor_user_id = ${owner}
          and assignment.status <> 'cancelled' and ${currentTaskAssignmentEventSql('assignment')})`);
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
      const proof = actionProof(sql`agent_actions`, owner, release);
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
    case 'event': {
      const proof = sql`(case when delivery.kind = 'approval.resolved' then
        delivery.actor_user_id = ${owner} and delivery.source_kind in ('approval', 'external_decision', 'task', 'message', 'document_comment') and exists (
          select from agent_actions decided where decided.org_id = delivery.org_id
            and decided.agent_employee_id = delivery.agent_employee_id
            and decided.id = split_part(delivery.idempotency_key, ':', 2)
            and delivery.idempotency_key = 'approval.resolved:' || decided.id || ':' || decided.approval_status
            and ${actionProof(sql`decided`, owner, sql`(decided.approval_status = 'rejected'
              or (decided.approval_status = 'approved' and decided.approved_by_user_id = ${owner}))`)})
        else ${directEvent(sql`delivery`, owner)} end)`;
      return sql<boolean>`exists (select from agent_channel_events delivery where delivery.id = ${work.id}
        and ${allowed(sql`delivery.org_id`, sql`delivery.agent_employee_id`, proof)})`;
    }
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
