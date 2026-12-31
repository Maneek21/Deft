import crypto from 'node:crypto';
import { taskDescriptionText } from '@deft/shared/rich-text';
import { logId } from '../../lib/log-metadata.js';
// Handler: agent-employee-task — processes task assignments to agent employees.
//
// Every employee is BYOA. Task assignments publish to the durable Agent
// Channel and retain an MCP pull fallback. The task itself stays in its
// current status; the BYOA agent decides when to move it.
import type { JobData } from '../types.js';
import { deliveryStillOpen } from '../employee-delivery.js';
import { db } from '../../lib/db.js';
import {
  agentActions,
  agentChannelEvents,
  agentEmployees,
  projects,
  taskActivity,
  tasks,
} from '@deft/db/schema';
import { eq, and } from 'drizzle-orm';
import { employeeNotPostingOnlyCondition } from '../../lib/agent-posting-only.js';
import { emitTaskAgentProgress } from '../../socket.js';
import { publishAgentChannelEvent } from '../../lib/agent-channel.js';
import { programPolls } from '../../lib/agent-personal-program.js';
import { employeeCanAccessProject } from '../../lib/mcp-tools/employee-project-access.js';
import { readTaskAssignmentRevisionId } from '../../lib/task-assignment-revision.js';
import { FAILED_TASK_HANDOVER_SUFFIX, FAILED_TASK_HANDOVER_WITHOUT_NAME } from '../../lib/task-visibility.js';

interface AgentEmployeeTaskData {
  taskId: string;
  orgId: string;
  employeeId: string;
  assignedBy: string;
  assignmentRevisionId?: string;
  occurrenceId?: string;
}

function nonEmptyId(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function buildTaskAssignmentIdempotencyKey(params: {
  taskId: string;
  employeeId: string;
  assignmentRevisionId: string | null;
}): string {
  const key = `task:${params.taskId}:assigned:${params.employeeId}`;
  return params.assignmentRevisionId ? `${key}:rev:${params.assignmentRevisionId}` : key;
}

export async function handleAgentEmployeeTask(job: JobData): Promise<void> {
  const {
    taskId,
    orgId,
    employeeId,
    assignedBy,
    assignmentRevisionId: rawRevisionId,
    occurrenceId: rawOccurrenceId,
  } = job.data as AgentEmployeeTaskData;
  const occurrenceId = nonEmptyId(rawOccurrenceId) ?? taskId;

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

  // 2. Load task (including current assignee_id and status to prevent stale dispatch)
  const [task] = await db.select({
    id: tasks.id,
    project_id: tasks.project_id,
    title: tasks.title,
    description: tasks.description,
    priority: tasks.priority,
    status: tasks.status,
    assignee_id: tasks.assignee_id,
    recurrence_source_id: tasks.recurrence_source_id,
    metadata: tasks.metadata,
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

  // Prevent stale delayed assignments from firing after reassignment or completion.
  if (task.assignee_id !== employee.user_id) {
    console.warn(`[agent-employee-task] Task ${logId(taskId)} is no longer assigned to ${logId(employeeId)}, skipping stale job`);
    return;
  }
  if (task.status === 'done' || task.status === 'cancelled') {
    console.warn(`[agent-employee-task] Task ${logId(taskId)} is already closed, skipping stale assignment`);
    return;
  }
  const currentAssignmentRevisionId = readTaskAssignmentRevisionId(task.metadata);
  const assignmentRevisionId = nonEmptyId(rawRevisionId) ?? currentAssignmentRevisionId;
  if (currentAssignmentRevisionId && currentAssignmentRevisionId !== assignmentRevisionId) {
    console.warn(
      `[agent-employee-task] Task ${logId(taskId)} assignment revision ${logId(assignmentRevisionId)} superseded by ${logId(currentAssignmentRevisionId)}, skipping stale job`,
    );
    return;
  }

  // Re-check the live employee boundary at execution time. A queued handoff
  // must not survive an operator narrowing project scope before the worker runs.
  if (!(await employeeCanAccessProject({ org_id: orgId, employee_id: employeeId }, task.project_id))) {
    console.warn(`[agent-employee-task] Task ${logId(taskId)} is outside employee ${logId(employeeId)}'s project scope, skipping`);
    return;
  }

  // 3. Publish the durable Agent Channel event keyed by assignment revision so
  // a new assignment to the same employee always delivers while a retry of the
  // same job deduplicates cleanly without creating duplicate actions/activity.
  try {
    const candidateActionId = crypto.randomUUID();
    const idempotencyKey = buildTaskAssignmentIdempotencyKey({
      taskId: task.id,
      employeeId,
      assignmentRevisionId,
    });
    const queued = await db.transaction(async tx => {
      if (!await deliveryStillOpen(tx, job, orgId, employee.user_id)) return false;
      const published = await publishAgentChannelEvent({
        executor: tx,
        orgId,
        employeeId,
        kind: 'task.assigned',
        sourceKind: 'task',
        sourceId: task.id,
        actorUserId: assignedBy,
        idempotencyKey,
        payload: {
          task_id: task.id,
          title: task.title,
          description: task.description == null ? null : taskDescriptionText(task.description),
          priority: task.priority,
          status: task.status,
          assigned_by: assignedBy,
          assignee_user_id: employee.user_id,
          pending_action_id: candidateActionId,
          assignment_revision_id: assignmentRevisionId,
          occurrence_id: occurrenceId,
          recurrence_source_id: task.recurrence_source_id ?? null,
        },
      });
      const validChannelEvent = Boolean(
        published.event?.id
        && published.event.org_id === orgId
        && published.event.agent_employee_id === employeeId
        && published.event.source_kind === 'task'
        && published.event.source_id === task.id
        && published.event.kind === 'task.assigned',
      );
      if (!validChannelEvent || !published.event) {
        return false;
      }

      let existingAction: { id: string } | undefined;
      if (!published.created) {
        [existingAction] = await tx.select({ id: agentActions.id })
          .from(agentActions)
          .where(and(
            eq(agentActions.org_id, orgId),
            eq(agentActions.agent_employee_id, employeeId),
            eq(agentActions.channel_event_id, published.event.id),
            eq(agentActions.action, 'task_assigned'),
          ))
          .limit(1);
      }

      if (!existingAction) {
        const eventPayload = published.event.payload && typeof published.event.payload === 'object'
          ? published.event.payload as Record<string, unknown>
          : {};
        const actionId = nonEmptyId(eventPayload.pending_action_id) ?? candidateActionId;
        const [actionRow] = await tx.insert(agentActions).values({
          id: actionId,
          org_id: orgId,
          user_id: assignedBy,
          agent_employee_id: employeeId,
          channel_event_id: published.event.id,
          source: 'task_assignment',
          action: 'task_assigned',
          params: {
            task_id: task.id,
            title: task.title,
            description: task.description == null ? null : taskDescriptionText(task.description),
            priority: task.priority,
            status: task.status,
            assignment_revision_id: assignmentRevisionId,
            occurrence_id: occurrenceId,
            recurrence_source_id: task.recurrence_source_id ?? null,
          },
          approval_tier: 'auto',
          approval_status: 'pending',
        }).returning({ id: agentActions.id });

        await tx.insert(taskActivity).values({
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
      }
      return true;
    });
    if (!queued) return;
    programPolls.notify(orgId, employeeId);
  } catch (err) {
    console.error(`[agent-employee-task] failed to queue task ${logId(taskId)} for ${logId(employeeId)}:`);
    throw err;
  }

  // 4. Progress signal is emitted ONLY after the durable channel event and
  // fallback action have been written cleanly.
  emitTaskAgentProgress(orgId, {
    task_id: taskId,
    agent_employee_id: employeeId,
    step_index: 0,
    step_description: `Task queued for ${employee.name}`,
    status: 'queued',
    total_steps: 1,
  }, {
    agentNamed: { userId: employee.user_id, withoutName: 'Task queued for an agent' },
  });
}

/**
 * A hand-over that ran out of tries is shown where the task's progress is
 * shown: a line in its activity, and the strip of whoever has it open. Only
 * while the task is still this agent's and nothing of this assignment reached it.
 */
export async function showFailedTaskHandOver(data: AgentEmployeeTaskData): Promise<void> {
  const { taskId, orgId, employeeId } = data;
  const [task] = await db.select({ name: agentEmployees.name, userId: agentEmployees.user_id, status: tasks.status, metadata: tasks.metadata })
    .from(tasks)
    .innerJoin(agentEmployees, and(eq(agentEmployees.user_id, tasks.assignee_id), eq(agentEmployees.org_id, tasks.org_id)))
    .where(and(
      eq(tasks.id, taskId),
      eq(tasks.org_id, orgId),
      eq(tasks.is_deleted, false),
      eq(agentEmployees.id, employeeId),
      eq(agentEmployees.is_deleted, false),
    ))
    .limit(1);
  if (!task || task.status === 'done' || task.status === 'cancelled') return;
  const currentRevisionId = readTaskAssignmentRevisionId(task.metadata);
  const assignmentRevisionId = nonEmptyId(data.assignmentRevisionId) ?? currentRevisionId;
  if (currentRevisionId && currentRevisionId !== assignmentRevisionId) return;
  const [arrived] = await db.select({ id: agentChannelEvents.id }).from(agentChannelEvents).where(and(
    eq(agentChannelEvents.org_id, orgId),
    eq(agentChannelEvents.agent_employee_id, employeeId),
    eq(agentChannelEvents.idempotency_key, buildTaskAssignmentIdempotencyKey({ taskId, employeeId, assignmentRevisionId })),
  )).limit(1);
  if (arrived) return;
  const line = `${task.name}${FAILED_TASK_HANDOVER_SUFFIX}`;
  await db.insert(taskActivity).values({
    org_id: orgId,
    task_id: taskId,
    user_id: null,
    action: 'agent_progress',
    field: 'progress',
    old_value: 'failed',
    new_value: line,
    acting_agent_employee_id: employeeId,
  });
  emitTaskAgentProgress(orgId, {
    task_id: taskId,
    agent_employee_id: employeeId,
    step_index: 0,
    step_description: line,
    status: 'failed',
    total_steps: 1,
  }, {
    agentNamed: { userId: task.userId, withoutName: FAILED_TASK_HANDOVER_WITHOUT_NAME },
  });
}
