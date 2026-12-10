import { logId } from '../../lib/log-metadata.js';
// Handler: agent-employee-task — processes task assignments to agent employees.
//
// Every employee is BYOA. Task assignments publish to the durable Agent
// Channel and retain an MCP pull fallback. The task itself stays in its
// current status; the BYOA agent decides when to move it.
import type { JobData } from '../types.js';
import { db } from '../../lib/db.js';
import {
  agentActions,
  agentEmployees,
  projects,
  taskActivity,
  tasks,
} from '@deft/db/schema';
import { eq, and } from 'drizzle-orm';
import { employeeNotPostingOnlyCondition } from '../../lib/agent-posting-only.js';
import { emitTaskAgentProgress } from '../../socket.js';
import { publishAgentChannelEvent } from '../../lib/agent-channel.js';
import { employeeCanAccessProject } from '../../lib/mcp-tools/employee-project-access.js';

interface AgentEmployeeTaskData {
  taskId: string;
  orgId: string;
  employeeId: string;
  assignedBy: string;
}

export async function handleAgentEmployeeTask(job: JobData): Promise<void> {
  const { taskId, orgId, employeeId, assignedBy } = job.data as AgentEmployeeTaskData;

  console.log(`[agent-employee-task] Queueing task ${logId(taskId)} for employee ${logId(employeeId)}`);

  // 1. Load employee and verify it's active
  const [employee] = await db.select()
    .from(agentEmployees)
    .where(and(
      eq(agentEmployees.id, employeeId),
      eq(agentEmployees.org_id, orgId),
      eq(agentEmployees.is_active, true),
      eq(agentEmployees.is_deleted, false),
      employeeNotPostingOnlyCondition(),
    ))
    .limit(1);

  if (!employee) {
    console.warn(`[agent-employee-task] Employee ${logId(employeeId)} not found or inactive, skipping`);
    return;
  }

  // 2. Load task
  const [task] = await db.select({
    id: tasks.id,
    project_id: tasks.project_id,
    title: tasks.title,
    description: tasks.description,
    priority: tasks.priority,
    status: tasks.status,
  })
    .from(tasks)
    .innerJoin(projects, and(
      eq(projects.id, tasks.project_id),
      eq(projects.org_id, tasks.org_id),
    ))
    .where(and(
      eq(tasks.id, taskId),
      eq(tasks.org_id, orgId),
      eq(tasks.is_deleted, false),
      eq(projects.is_deleted, false),
    ))
    .limit(1);

  if (!task) {
    console.warn(`[agent-employee-task] Task ${logId(taskId)} not found, skipping`);
    return;
  }

  // Re-check the live employee boundary at execution time. A queued handoff
  // must not survive an operator narrowing project scope before the worker runs.
  if (!(await employeeCanAccessProject({ org_id: orgId, employee_id: employeeId }, task.project_id))) {
    console.warn(`[agent-employee-task] Task ${logId(taskId)} is outside employee ${logId(employeeId)}'s project scope, skipping`);
    return;
  }

  // 3. Queue an agent_actions fallback and publish a live Agent Channel
  // event. The assigning user is recorded for the handoff audit trail.
  try {
    const [actionRow] = await db.insert(agentActions).values({
      org_id: orgId,
      user_id: assignedBy,
      agent_employee_id: employeeId,
      source: 'task_assignment',
      action: 'task_assigned',
      params: {
        task_id: task.id,
        title: task.title,
        description: task.description ?? null,
        priority: task.priority,
        status: task.status,
      },
      approval_tier: 'auto',
      approval_status: 'pending',
    }).returning({ id: agentActions.id });

    await db.insert(taskActivity).values({
      org_id: orgId,
      task_id: task.id,
      user_id: assignedBy,
      action: 'agent_handoff_queued',
      field: 'assignee_id',
      old_value: null,
      new_value: employee.user_id,
      agent_action_id: actionRow?.id ?? null,
      acting_agent_employee_id: employeeId,
    });

    const published = await publishAgentChannelEvent({
      orgId,
      employeeId,
      kind: 'task.assigned',
      sourceKind: 'task',
      sourceId: task.id,
      actorUserId: assignedBy,
      idempotencyKey: `task:${task.id}:assigned:${employeeId}`,
      payload: {
        task_id: task.id,
        title: task.title,
        description: task.description ?? null,
        priority: task.priority,
        status: task.status,
        assigned_by: assignedBy,
        assignee_user_id: employee.user_id,
        pending_action_id: actionRow?.id ?? null,
      },
    });
    // Pull clients must resolve task authority through a canonical event,
    // including an idempotent publication replay. An unbound intermediate or
    // legacy task_assigned row stays hidden; params are never authorization.
    if (actionRow?.id && published.event?.id
      && published.event.org_id === orgId
      && published.event.agent_employee_id === employeeId
      && published.event.source_kind === 'task'
      && published.event.source_id === task.id
      && published.event.kind === 'task.assigned') {
      await db.update(agentActions).set({ channel_event_id: published.event.id }).where(and(
        eq(agentActions.id, actionRow.id),
        eq(agentActions.org_id, orgId),
        eq(agentActions.agent_employee_id, employeeId),
        eq(agentActions.action, 'task_assigned'),
      ));
    }
  } catch (err) {
    console.error(`[agent-employee-task] failed to queue task ${logId(taskId)} for ${logId(employeeId)}:`
    );
  }

  // 4. Best-effort progress signal so the task-detail strip shows the
  // hand-off; the BYOA agent will emit its own progress events when it
  // wakes up and acts on the queued row.
  emitTaskAgentProgress(orgId, {
    task_id: taskId,
    agent_employee_id: employeeId,
    step_index: 0,
    step_description: `Task queued for ${employee.name}`,
    status: 'queued',
    total_steps: 1,
  });
}
