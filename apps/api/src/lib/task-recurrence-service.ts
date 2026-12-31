import { mayAssign, type AssigneeOptions } from './resolve-assignee.js';
import { and, desc, eq, getTableColumns, lt, or, sql } from 'drizzle-orm';
import { orgMembers, taskAssignees, taskLabels, tasks } from '@deft/db/schema';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db } from './db.js';
import { ProjectDeletedError } from './deleted-project.js';
import { computeNextRecurrenceDate } from './task-recurrence.js';
import { reserveNextTaskNumber } from './task-numbering.js';
import { hasValidTaskParentAncestry, normalizeTaskParentId } from './task-parent.js';
import { newTaskPlaceSql } from './task-place.js';
import { newTaskChanges, startTaskRules } from './task-rules.js';
import { taskRestrictionMetadata, visibleTaskSql } from './task-visibility.js';

export type RecurrenceTerminalStatus = 'done' | 'cancelled';

export function isRecurrenceTerminalStatus(status: unknown): status is RecurrenceTerminalStatus {
  return status === 'done' || status === 'cancelled';
}

/**
 * Keep the original creator and co-assignees as named viewers on a restricted copy.
 */
export async function restrictionForCopy(task: { id: string; created_by: string | null; metadata: unknown }, executor: Pick<typeof db, 'select'> = db) {
  if (!taskRestrictionMetadata(task.metadata)) return undefined;
  const coAssignees = await executor.select({ user_id: taskAssignees.user_id }).from(taskAssignees)
    .where(eq(taskAssignees.task_id, task.id));
  return taskRestrictionMetadata(task.metadata, [task.created_by, ...coAssignees.map((row) => row.user_id)]);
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
  /** Who finished it, when the account that did acts for someone else (an agent, Defty, an integration). */
  finishedBy?: Pick<AssigneeOptions, 'visibleTo' | 'assignedBy' | 'askedBy' | 'approvedIn'>;
};

export type SpawnNextRecurringTaskResult = {
  created: boolean;
  nextTaskId: string | null;
};

/**
 * Shared recurring-task generator used across REST, MCP (human + employee),
 * reviewed agent writes, and bulk updates so closing a recurring task creates
 * exactly one next occurrence regardless of which surface closed it.
 *
 * It keeps its assignee, except someone who has left the workspace, and
 * someone's personal agent when nobody on its owner's side finished this one:
 * then nobody has given it the next. On a restricted task that agent is still
 * named as a viewer, so the next occurrence stays open to the same people.
 *
 * An agent assigned to it is not told: told now, it would start work that is
 * due later, and one that closes its own task would run through the series.
 *
 * With `executor`, the transaction that closes the task, both happen or
 * neither. Without one it makes the next task in a transaction of its own.
 */
export async function spawnNextRecurringTaskIfNeeded(
  params: SpawnNextRecurringTaskParams,
  executor?: CoreDatabaseTransaction,
): Promise<SpawnNextRecurringTaskResult> {
  if (!isRecurrenceTerminalStatus(params.nextStatus) || !params.task.recurrence || params.task.is_deleted) {
    return { created: false, nextTaskId: null };
  }

  const taskId = params.task.id;

  const makeNext = async (tx: CoreDatabaseTransaction): Promise<SpawnNextRecurringTaskResult> => {
    // The updated task, locked: closing it twice at once, or closing it,
    // reopening it and closing it again, makes one next occurrence. Never
    // generate a next occurrence from a soft-deleted source task.
    const [recurringTask] = await tx
      .select({
        ...getTableColumns(tasks),
        assignee_left: sql<boolean>`EXISTS (SELECT 1 FROM ${orgMembers} seat WHERE seat.org_id = tasks.org_id AND seat.user_id = tasks.assignee_id AND NOT seat.is_active)`,
      })
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.is_deleted, false)))
      .for('no key update');
    if (!recurringTask || recurringTask.is_deleted || !recurringTask.recurrence) {
      return { created: false, nextTaskId: null };
    }
    // A restricted task's next occurrence is hidden from the same people. Asked of the locked task, not of what the caller read.
    const restriction = await restrictionForCopy(recurringTask, tx);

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
    if (later) return { created: false, nextTaskId: null };

    const baseDue = recurringTask.due_date || new Date();
    const [previous] = await tx.select({ due_date: tasks.due_date }).from(tasks)
      .where(and(series, sql`${tasks.created_at} < ${madeAt}`, lt(tasks.due_date, baseDue)))
      .orderBy(desc(tasks.created_at)).limit(1);
    const nextDue = computeNextRecurrenceDate(new Date(baseDue), recurringTask.recurrence, previous?.due_date);

    const nextNumber = await reserveNextTaskNumber({
      projectId: recurringTask.project_id,
      orgId: recurringTask.org_id,
      executor: tx,
    }).catch((err: unknown) => {
      // The project was deleted while its task was being closed: the series ends with it.
      if (err instanceof ProjectDeletedError) return null;
      throw err;
    });
    if (nextNumber === null) return { created: false, nextTaskId: null };

    const assigneeId = recurringTask.assignee_id;
    const stays = assigneeId && !recurringTask.assignee_left && await mayAssign(assigneeId, recurringTask.org_id, params.finishedBy ?? { visibleTo: params.actorUserId }, tx);
    // A personal agent left out as assignee is still named as a viewer on a restricted copy.
    const metadata = restriction && assigneeId && !recurringTask.assignee_left && !stays
      ? taskRestrictionMetadata(restriction, [assigneeId])
      : restriction;
    // The maker of a restricted task is one of its people. An account that only signs the change (a merged pull request) is not.
    const [opens] = restriction ? await tx.select({ id: tasks.id }).from(tasks)
      .where(and(eq(tasks.id, taskId), visibleTaskSql(params.actorUserId))).limit(1) : [recurringTask];
    // Validate inherited parent ancestry on the existing tx without taking the hierarchy lock after locking source.
    const inheritedParentId = normalizeTaskParentId(recurringTask.parent_task_id);
    const parentTaskId = inheritedParentId && await hasValidTaskParentAncestry(tx, {
      orgId: recurringTask.org_id,
      parentTaskId: inheritedParentId,
    })
      ? inheritedParentId
      : null;
    const [clone] = await tx.insert(tasks).values({
      org_id: recurringTask.org_id,
      project_id: recurringTask.project_id,
      number: nextNumber,
      title: recurringTask.title,
      description: recurringTask.description,
      status: 'todo',
      sort_order: newTaskPlaceSql(recurringTask.org_id, recurringTask.project_id),
      priority: recurringTask.priority,
      assignee_id: stays ? assigneeId : null,
      due_date: nextDue,
      estimation: recurringTask.estimation,
      parent_task_id: parentTaskId,
      recurrence: recurringTask.recurrence,
      recurrence_source_id: seriesId,
      created_by: opens ? params.actorUserId : recurringTask.created_by,
      metadata,
    }).returning({ id: tasks.id, assignee_id: tasks.assignee_id });

    if (clone) {
      const sourceLabels = await tx.select({ label_id: taskLabels.label_id })
        .from(taskLabels)
        .where(eq(taskLabels.task_id, recurringTask.id));
      if (sourceLabels.length > 0) {
        await tx.insert(taskLabels)
          .values(sourceLabels.map((l) => ({ task_id: clone.id, label_id: l.label_id })))
          .onConflictDoNothing();
      }
      await startTaskRules(tx, { orgId: recurringTask.org_id, actorUserId: params.actorUserId, changes: newTaskChanges([clone]) });
      return { created: true, nextTaskId: clone.id };
    }

    return { created: false, nextTaskId: null };
  };
  return executor ? makeNext(executor) : db.transaction(makeNext);
}
