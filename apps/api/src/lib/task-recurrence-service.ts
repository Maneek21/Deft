import { randomUUID } from 'node:crypto';
import { and, desc, eq, lt, or, sql } from 'drizzle-orm';
import { taskAssignees, taskLabels, taskWatchers, tasks } from '@deft/db/schema';
import { db } from './db.js';
import { dispatchAgentEmployeeTask } from './dispatch-agent-task.js';
import { withTaskAssignmentRevision } from './task-assignment-revision.js';
import { computeNextRecurrenceDate } from './task-recurrence.js';
import { reserveNextTaskNumber } from './task-numbering.js';
import { taskRestrictionMetadata, visibleTaskSql } from './task-visibility.js';

export type RecurrenceTerminalStatus = 'done' | 'cancelled';

export function isRecurrenceTerminalStatus(status: unknown): status is RecurrenceTerminalStatus {
  return status === 'done' || status === 'cancelled';
}

/**
 * Copy a restricted task's audience, keeping its creator, co-assignees and the
 * watchers who may see it (whom the copy does not carry over), so the copy
 * reaches the same people and no one else. Undefined for unrestricted tasks.
 */
export async function restrictionForCopy(task: { id: string; created_by: string | null; metadata: unknown }) {
  if (!taskRestrictionMetadata(task.metadata)) return undefined;
  const [coAssignees, watchers] = await Promise.all([
    db.select({ user_id: taskAssignees.user_id }).from(taskAssignees).where(eq(taskAssignees.task_id, task.id)),
    db.select({ user_id: taskWatchers.user_id }).from(taskWatchers).where(eq(taskWatchers.task_id, task.id)),
  ]);
  const seeingWatchers: string[] = [];
  for (const { user_id: watcher } of watchers) {
    const [seen] = await db.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.id, task.id), visibleTaskSql(watcher))).limit(1);
    if (seen) seeingWatchers.push(watcher);
  }
  return taskRestrictionMetadata(task.metadata, [task.created_by, ...coAssignees.map((row) => row.user_id), ...seeingWatchers]);
}

export type SpawnNextRecurringTaskParams = {
  task: {
    id: string;
    created_by: string | null;
    metadata: unknown;
    recurrence: string | null | undefined;
    is_deleted?: boolean | null;
  };
  nextStatus: unknown;
  actorUserId: string;
};

export type SpawnNextRecurringTaskResult = {
  created: boolean;
  nextTaskId: string | null;
};

/**
 * Shared recurring-task generator used across REST, MCP (human + employee),
 * reviewed agent writes, and bulk updates so closing a recurring task creates
 * exactly one next occurrence regardless of which surface closed it.
 */
export async function spawnNextRecurringTaskIfNeeded(
  params: SpawnNextRecurringTaskParams,
): Promise<SpawnNextRecurringTaskResult> {
  if (!isRecurrenceTerminalStatus(params.nextStatus) || !params.task.recurrence || params.task.is_deleted) {
    return { created: false, nextTaskId: null };
  }

  const taskId = params.task.id;
  // A restricted task's next occurrence is hidden from the same people.
  const restriction = await restrictionForCopy(params.task);
  const assignmentRevisionId = randomUUID();

  const next = await db.transaction(async (tx) => {
    // The updated task, locked: closing it twice at once, or closing it,
    // reopening it and closing it again, makes one next occurrence. Never
    // generate a next occurrence from a soft-deleted source task.
    const [recurringTask] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.is_deleted, false)))
      .for('no key update');
    if (!recurringTask || recurringTask.is_deleted || !recurringTask.recurrence) return null;

    const seriesId = recurringTask.recurrence_source_id || recurringTask.id;
    const series = and(
      eq(tasks.org_id, recurringTask.org_id),
      or(eq(tasks.id, seriesId), eq(tasks.recurrence_source_id, seriesId)),
    );

    // Read in SQL: a JavaScript date drops the stored microseconds.
    const madeAt = sql`(SELECT made.created_at FROM tasks made WHERE made.id = ${taskId})`;
    const [later] = await tx.select({ id: tasks.id }).from(tasks)
      .where(and(series, sql`${tasks.created_at} > ${madeAt}`, eq(tasks.is_deleted, false)))
      .limit(1);
    if (later) return null;

    const baseDue = recurringTask.due_date || new Date();
    const [previous] = await tx.select({ due_date: tasks.due_date }).from(tasks)
      .where(and(series, sql`${tasks.created_at} < ${madeAt}`, lt(tasks.due_date, baseDue)))
      .orderBy(desc(tasks.created_at)).limit(1);
    const nextDue = computeNextRecurrenceDate(new Date(baseDue), recurringTask.recurrence, previous?.due_date);

    const nextNumber = await reserveNextTaskNumber({
      projectId: recurringTask.project_id,
      orgId: recurringTask.org_id,
      executor: tx,
    });

    const [clone] = await tx.insert(tasks).values({
      org_id: recurringTask.org_id,
      project_id: recurringTask.project_id,
      number: nextNumber,
      title: recurringTask.title,
      description: recurringTask.description,
      status: 'todo',
      priority: recurringTask.priority,
      assignee_id: recurringTask.assignee_id,
      due_date: nextDue,
      estimation: recurringTask.estimation,
      parent_task_id: recurringTask.parent_task_id,
      recurrence: recurringTask.recurrence,
      recurrence_source_id: seriesId,
      created_by: params.actorUserId,
      metadata: recurringTask.assignee_id ? withTaskAssignmentRevision(restriction, assignmentRevisionId) : restriction,
    }).returning({ id: tasks.id });

    if (clone) {
      const sourceLabels = await tx.select({ label_id: taskLabels.label_id })
        .from(taskLabels)
        .where(eq(taskLabels.task_id, recurringTask.id));
      if (sourceLabels.length > 0) {
        await tx.insert(taskLabels)
          .values(sourceLabels.map((l) => ({ task_id: clone.id, label_id: l.label_id })))
          .onConflictDoNothing();
      }
      return { id: clone.id, orgId: recurringTask.org_id, assigneeId: recurringTask.assignee_id };
    }

    return null;
  });
  if (!next) return { created: false, nextTaskId: null };

  // The next task is a new assignment, so its agent hears about it as about any
  // other. Not when the agent closed this one itself: it would start the next at
  // once, close it, and run through the whole series.
  if (next.assigneeId && next.assigneeId !== params.actorUserId) {
    await dispatchAgentEmployeeTask({
      taskId: next.id,
      orgId: next.orgId,
      assigneeUserId: next.assigneeId,
      assignedBy: params.actorUserId,
      assignmentRevisionId,
      persistedRevision: true,
    });
  }
  return { created: true, nextTaskId: next.id };
}
