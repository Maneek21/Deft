import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  labels,
  projects,
  taskActivity,
  taskLabels,
  tasks,
} from '@deft/db/schema';
import { clearAdditionalAssigneeForPrimary } from './task-additional-assignees.js';
import { db } from './db.js';
import { PROJECT_DELETED } from './deleted-project.js';
import { startTaskRules, type TaskRuleChange } from './task-rules.js';
import { changeOrderSchema, orderedThings, taskChangeOrder, type ChangeOrder } from './task-change-order.js';
import { taskPrioritySchema, taskStatusSchema } from './task-priority.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { labelToAddSql } from './guest-names.js';
import { peopleViewer } from './people-visibility.js';
import { runWithHeldAccounts, tasksStillOpen } from './task-held.js';
import { getProjectResolvedConfig } from './project-resolved-config.js';
import { assigneeRefusal, resolveAssignableAssigneeId } from './resolve-assignee.js';
import { isRecurrenceTerminalStatus, spawnNextRecurringTaskIfNeeded } from './task-recurrence-service.js';
import { isValidTransition } from './task-status-machine.js';
import { visibleTaskCondition } from './task-visibility.js';
import { emitToUser, emitOrgTaskEvent } from '../socket.js';
import { taskDispatchNotice, type TaskDispatchNotice } from './agent-access-hint.js';
import { dispatchAgentEmployeeTask } from './dispatch-agent-task.js';
import { buildTaskAssignmentRevisionMetadataSql } from './task-assignment-revision.js';

export const bulkTaskUpdateSchema = z.object({
  task_ids: z.array(z.string().min(1)).min(1).max(50),
  updates: z.object({
    status: taskStatusSchema.optional(),
    priority: taskPrioritySchema.optional(),
    assignee_id: z.string().nullable().optional(),
    due_date: z.string().nullable().optional(),
    start_date: z.string().nullable().optional(),
    estimation: z.string().max(100).nullable().optional(),
    add_label_ids: z.array(z.string().uuid()).max(50).optional(),
    remove_label_ids: z.array(z.string().uuid()).max(50).optional(),
  }).refine((updates) => Object.values(updates).some((value) => value !== undefined), {
    message: 'At least one update is required',
  }),
});

/** The same from the web, which also says when the change was made. */
export const orderedBulkTaskUpdateSchema = bulkTaskUpdateSchema.extend({ order: changeOrderSchema.optional() });

export type BulkTaskUpdateInput = z.infer<typeof bulkTaskUpdateSchema>;

export class BulkTaskUpdateError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: 400 | 403 | 404 | 409 = 400,
    /** Set when the assignee is someone else's personal agent (resolve-assignee.ts). */
    readonly reason?: string,
  ) {
    super(message);
  }
}

type BulkTaskActor = {
  orgId: string;
  userId: string;
  agentActionId?: string | null;
  agentEmployeeId?: string | null;
};

function parseDate(value: string | null | undefined): Date | null | undefined {
  if (value === undefined || value === null || value === '') return value === undefined ? undefined : null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export async function bulkUpdateTasks(input: BulkTaskUpdateInput, actor: BulkTaskActor, order?: ChangeOrder) {
  const parsed = bulkTaskUpdateSchema.safeParse(input);
  if (!parsed.success) {
    throw new BulkTaskUpdateError(parsed.error.issues[0]?.message ?? 'Invalid bulk update', 'VALIDATION_ERROR');
  }
  const taskIds = [...new Set(parsed.data.task_ids)];
  const updates = parsed.data.updates;
  let targetTasks = await db.select({
    id: tasks.id,
    project_id: tasks.project_id,
    status: tasks.status,
    priority: tasks.priority,
    assignee_id: tasks.assignee_id,
    due_date: tasks.due_date,
    start_date: tasks.start_date,
    estimation: tasks.estimation,
    recurrence: tasks.recurrence,
    created_by: tasks.created_by,
    metadata: tasks.metadata,
    project_deleted: projects.is_deleted,
  })
    .from(tasks)
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .where(and(
      inArray(tasks.id, taskIds),
      eq(tasks.org_id, actor.orgId),
      eq(tasks.is_deleted, false),
      visibleTaskCondition(actor.userId),
    ));
  if (targetTasks.length !== taskIds.length) {
    throw new BulkTaskUpdateError('One or more tasks were not found or are not accessible', 'TASK_NOT_FOUND', 404);
  }
  if (targetTasks.some((task) => task.project_deleted)) throw new BulkTaskUpdateError(PROJECT_DELETED.error, PROJECT_DELETED.code, 409);

  const things = order ? orderedThings(updates) : [];
  const changesLabels = Boolean(updates.add_label_ids?.length || updates.remove_label_ids?.length);
  /** The fields of a task of which this person made something later: they are left out there. */
  const laterOf = (id: string): ReadonlySet<string> => (order ? taskChangeOrder.later(actor, order, id, things) : new Set());
  const nothingLeft = (left: ReadonlySet<string>) => things.length > 0 && !changesLabels && left.size === things.length;
  let leftOut = new Map(targetTasks.map((task) => [task.id, laterOf(task.id)]));
  targetTasks = targetTasks.filter((task) => !nothingLeft(leftOut.get(task.id)!));
  /** Whether a field is changed in this task. */
  const changes = (id: string, field: keyof typeof updates) => updates[field] !== undefined && !leftOut.get(id)?.has(field);

  const by = { visibleTo: actor.userId, approvedIn: actor.agentActionId };
  const refuseAssignee = async (id: string): Promise<never> => {
    const { status, body } = await assigneeRefusal(id, actor.orgId, by);
    throw new BulkTaskUpdateError(body.error, body.code, status, 'reason' in body ? body.reason : undefined);
  };
  let nextAssigneeId: string | null | undefined;
  if (updates.assignee_id !== undefined) {
    if (updates.assignee_id === null || updates.assignee_id === '') nextAssigneeId = null;
    else {
      nextAssigneeId = (await resolveAssignableAssigneeId(updates.assignee_id, actor.orgId, by))?.id;
      if (nextAssigneeId === undefined) await refuseAssignee(updates.assignee_id);
    }
  }

  const nextDueDate = parseDate(updates.due_date);
  const nextStartDate = parseDate(updates.start_date);
  if ((updates.due_date && nextDueDate === undefined) || (updates.start_date && nextStartDate === undefined)) {
    throw new BulkTaskUpdateError('Dates must be valid ISO dates', 'VALIDATION_ERROR');
  }

  const statusConfigs = new Map<string, Awaited<ReturnType<typeof getProjectResolvedConfig>>>();
  if (updates.status) {
    for (const task of targetTasks) {
      if (!statusConfigs.has(task.project_id)) statusConfigs.set(task.project_id, await getProjectResolvedConfig(task.project_id));
      if (changes(task.id, 'status') && !isValidTransition(task.status, updates.status, statusConfigs.get(task.project_id)!)) {
        throw new BulkTaskUpdateError(
          `Cannot move every selected task to ${updates.status}`,
          'INVALID_STATUS_TRANSITION',
        );
      }
    }
  }

  const addLabelIds = [...new Set(updates.add_label_ids ?? [])];
  const removeLabelIds = [...new Set(updates.remove_label_ids ?? [])];
  if (addLabelIds.some((id) => removeLabelIds.includes(id))) {
    throw new BulkTaskUpdateError('A label cannot be added and removed in the same operation', 'VALIDATION_ERROR');
  }
  const requestedLabelIds = [...new Set([...addLabelIds, ...removeLabelIds])];
  if (requestedLabelIds.length) {
    const validLabels = await db.select({ id: labels.id }).from(labels)
      .where(and(eq(labels.org_id, actor.orgId), inArray(labels.id, requestedLabelIds),
        labelToAddSql(await peopleViewer(actor.orgId, actor.userId))));
    if (validLabels.length !== requestedLabelIds.length) {
      throw new BulkTaskUpdateError('One or more labels are invalid', 'INVALID_LABEL');
    }
  }
  const currentLabelRows = requestedLabelIds.length
    ? await db.select({ task_id: taskLabels.task_id, label_id: taskLabels.label_id }).from(taskLabels)
      .where(and(inArray(taskLabels.task_id, taskIds), inArray(taskLabels.label_id, requestedLabelIds)))
    : [];
  const currentLabelKeys = new Set(currentLabelRows.map((row) => `${row.task_id}:${row.label_id}`));
  const sameDate = (left: Date | null, right: Date | null | undefined) => right === undefined || left?.getTime() === right?.getTime();
  const activityRows: Array<typeof taskActivity.$inferInsert> = [];
  const changedIds = new Set<string>();
  const canonicalChangedIds = new Set<string>();
  const labelAdds: Array<{ task_id: string; label_id: string }> = [];
  const labelRemoves: Array<{ task_id: string; label_id: string }> = [];

  for (const task of targetTasks) {
    const record = (action: string, field: string, oldValue: string | null, newValue: string | null) => {
      changedIds.add(task.id);
      canonicalChangedIds.add(task.id);
      activityRows.push({
        org_id: actor.orgId,
        task_id: task.id,
        user_id: actor.userId,
        action,
        field,
        old_value: oldValue,
        new_value: newValue,
        agent_action_id: actor.agentActionId ?? null,
        acting_agent_employee_id: actor.agentEmployeeId ?? null,
      });
    };
    if (updates.status !== undefined && updates.status !== task.status) record('status_changed', 'status', task.status, updates.status);
    if (updates.priority !== undefined && updates.priority !== task.priority) record('priority_changed', 'priority', task.priority, updates.priority);
    if (updates.assignee_id !== undefined && nextAssigneeId !== task.assignee_id) record('assigned', 'assignee_id', task.assignee_id, nextAssigneeId ?? null);
    if (updates.due_date !== undefined && !sameDate(task.due_date, nextDueDate)) record('due_date_changed', 'due_date', task.due_date?.toISOString() ?? null, nextDueDate?.toISOString() ?? null);
    if (updates.start_date !== undefined && !sameDate(task.start_date, nextStartDate)) record('start_date_changed', 'start_date', task.start_date?.toISOString() ?? null, nextStartDate?.toISOString() ?? null);
    if (updates.estimation !== undefined && updates.estimation !== task.estimation) record('estimation_changed', 'estimation', task.estimation, updates.estimation);
    for (const labelId of addLabelIds) {
      if (!currentLabelKeys.has(`${task.id}:${labelId}`)) {
        labelAdds.push({ task_id: task.id, label_id: labelId });
        changedIds.add(task.id);
        activityRows.push({ org_id: actor.orgId, task_id: task.id, user_id: actor.userId, action: 'label_added', field: 'labels', new_value: labelId, agent_action_id: actor.agentActionId ?? null, acting_agent_employee_id: actor.agentEmployeeId ?? null });
      }
    }
    for (const labelId of removeLabelIds) {
      if (currentLabelKeys.has(`${task.id}:${labelId}`)) {
        labelRemoves.push({ task_id: task.id, label_id: labelId });
        changedIds.add(task.id);
        activityRows.push({ org_id: actor.orgId, task_id: task.id, user_id: actor.userId, action: 'label_removed', field: 'labels', old_value: labelId, agent_action_id: actor.agentActionId ?? null, acting_agent_employee_id: actor.agentEmployeeId ?? null });
      }
    }
  }

  const updatedIds = [...changedIds];
  // With its place in the order, what the tasks hold is asked with their rows locked.
  if (!updatedIds.length && (!order || !targetTasks.length)) return { success: true, requested: taskIds.length, updated: 0, updated_ids: [], fields: [] };

  const updateData: Partial<typeof tasks.$inferInsert> = { updated_at: new Date() };
  if (updates.status !== undefined) updateData.status = updates.status;
  if (updates.priority !== undefined) updateData.priority = updates.priority;
  if (updates.assignee_id !== undefined) updateData.assignee_id = nextAssigneeId ?? null;
  if (updates.due_date !== undefined) updateData.due_date = nextDueDate ?? null;
  if (updates.start_date !== undefined) updateData.start_date = nextStartDate ?? null;
  if (updates.estimation !== undefined) updateData.estimation = updates.estimation;
  const updateDataFor = (left: Iterable<string>) => {
    const data: Record<string, unknown> = { ...updateData };
    for (const field of left) delete data[field];
    return data as typeof updateData;
  };

  const assignmentRevisionByTaskId = new Map<string, string>();
  type LockedBulkTaskRow = {
    id: string;
    assignee_id: string | null;
    status?: string;
    priority?: string;
    due_date?: Date | null;
    start_date?: Date | null;
    estimation?: string | null;
    recurrence?: string | null;
  };
  let liveById = new Map<string, LockedBulkTaskRow>();
  let actualAssigneeChangedTasks: typeof targetTasks = [];
  let actualAssigneeChangedIds = new Set<string>();
  let finalActivityRows: Array<typeof taskActivity.$inferInsert> = [];
  /** The next ones of repeating tasks this finished. */
  const nextTasks: Array<{ id: string; project_id: string }> = [];
  let finalUpdatedIds: string[] = [];
  const committedUpdatedIds = new Set<string>();
  const committedAssigneeChangedIds = new Set<string>();

  let endTurn: (() => void) | undefined;
  let assigneeRefused = false;
  const recurrenceAssignees = isRecurrenceTerminalStatus(updates.status)
    ? targetTasks.filter((task) => task.recurrence).map((task) => task.assignee_id)
    : [];
  await runWithHeldAccounts(
    (fn) => db.transaction(fn),
    [actor.userId, updates.assignee_id !== undefined ? nextAssigneeId : null, ...recurrenceAssignees],
    async (tx, held, needAccounts) => {
      // Lock and re-read all live batch rows inside the transaction so:
      // 1) concurrently deleted tasks are excluded before any write or side effect,
      // 2) status transitions are revalidated against live statuses (rejecting
      //    stale completions when a competing edit cancelled a task),
      // 3) overlapping same-owner edits never advance the revision or queue duplicate work,
      // 4) activity old_value history reflects the live locked row rather than stale reads.
      // In id order: two edits that share tasks wait for each other instead of deadlocking.
      const lockQuery = tx
        .select({
          id: tasks.id,
          assignee_id: tasks.assignee_id,
          status: tasks.status,
          priority: tasks.priority,
          due_date: tasks.due_date,
          start_date: tasks.start_date,
          estimation: tasks.estimation,
          recurrence: tasks.recurrence,
        })
        .from(tasks)
        .where(and(
          inArray(tasks.id, targetTasks.map((task) => task.id)),
          eq(tasks.org_id, actor.orgId),
          eq(tasks.is_deleted, false),
        ))
        .orderBy(tasks.id);
      const lockedRows = typeof (lockQuery as { for?: unknown }).for === 'function'
        // The next repeating tasks wait for their project below, and whoever holds that may be adding a subtask here.
        ? await (lockQuery as { for: (mode: 'update' | 'no key update') => Promise<LockedBulkTaskRow[]> })
          .for(isRecurrenceTerminalStatus(updates.status) ? 'no key update' : 'update')
        : await lockQuery;
      if (isRecurrenceTerminalStatus(updates.status) && updates.assignee_id === undefined) {
        const missing = lockedRows
          .filter((row) => row.recurrence && row.assignee_id && !held.has(row.assignee_id))
          .map((row) => row.assignee_id);
        if (missing.length > 0) needAccounts(missing);
      }
    if (order) endTurn = await taskChangeOrder.turn(lockedRows.map((row) => row.id));
    // One that was closed to this person meanwhile, or all of them once they are removed, is as one that is not there.
    const open = await tasksStillOpen(tx, actor.orgId, actor.userId, lockedRows.map((row) => row.id));
    if ([...open.values()].some((task) => task.project_deleted)) throw new BulkTaskUpdateError(PROJECT_DELETED.error, PROJECT_DELETED.code, 409);
    // Asked again: something later may have been saved while this one waited.
    leftOut = new Map(lockedRows.map((row) => [row.id, laterOf(row.id)]));
    liveById = new Map(lockedRows.filter((row) => open.has(row.id) && !nothingLeft(leftOut.get(row.id)!)).map((row) => [row.id, row]));

    if (updates.status !== undefined) {
      for (const task of targetTasks) {
        const live = liveById.get(task.id);
        if (!live || !changes(task.id, 'status')) continue;
        const liveStatus = live.status ?? task.status;
        if (liveStatus !== updates.status && !isValidTransition(liveStatus, updates.status, statusConfigs.get(task.project_id)!)) {
          throw new BulkTaskUpdateError(
            `Cannot move every selected task to ${updates.status}`,
            'INVALID_STATUS_TRANSITION',
          );
        }
      }
    }

    actualAssigneeChangedTasks = updates.assignee_id !== undefined
      ? targetTasks.filter((task) => {
        const live = liveById.get(task.id);
        if (!live || !changes(task.id, 'assignee_id')) return false;
        const liveAssignee = 'assignee_id' in live ? live.assignee_id : task.assignee_id;
        return liveAssignee !== nextAssigneeId;
      })
      : [];
    // Asked again: they may have left, or be closed to this person, while this one waited.
    if (nextAssigneeId && actualAssigneeChangedTasks.length && !(await resolveAssignableAssigneeId(nextAssigneeId, actor.orgId, by, tx))) {
      assigneeRefused = true;
      throw new Error('The assignee can no longer be given these tasks');
    }
    actualAssigneeChangedIds = new Set(actualAssigneeChangedTasks.map((task) => task.id));
    for (const task of actualAssigneeChangedTasks) {
      assignmentRevisionByTaskId.set(task.id, globalThis.crypto.randomUUID());
    }

    const liveActivityRows: Array<typeof taskActivity.$inferInsert> = [];
    for (const task of targetTasks) {
      const live = liveById.get(task.id);
      if (!live) continue;
      const liveStatus = live.status ?? task.status;
      const livePriority = live.priority ?? task.priority;
      const liveAssigneeId = 'assignee_id' in live ? live.assignee_id : task.assignee_id;
      const liveDueDate = 'due_date' in live ? live.due_date : task.due_date;
      const liveStartDate = 'start_date' in live ? live.start_date : task.start_date;
      const liveEstimation = 'estimation' in live ? live.estimation : task.estimation;
      const pushLive = (action: string, field: string, oldValue: string | null, newValue: string | null) => {
        liveActivityRows.push({
          org_id: actor.orgId,
          task_id: task.id,
          user_id: actor.userId,
          action,
          field,
          old_value: oldValue,
          new_value: newValue,
          agent_action_id: actor.agentActionId ?? null,
          acting_agent_employee_id: actor.agentEmployeeId ?? null,
        });
      };
      if (changes(task.id, 'status') && updates.status !== liveStatus) {
        pushLive('status_changed', 'status', liveStatus, updates.status!);
      }
      if (changes(task.id, 'priority') && updates.priority !== livePriority) {
        pushLive('priority_changed', 'priority', livePriority, updates.priority!);
      }
      if (changes(task.id, 'assignee_id') && nextAssigneeId !== liveAssigneeId) {
        pushLive('assigned', 'assignee_id', liveAssigneeId, nextAssigneeId ?? null);
      }
      if (changes(task.id, 'due_date') && !sameDate(liveDueDate ?? null, nextDueDate)) {
        pushLive('due_date_changed', 'due_date', liveDueDate?.toISOString() ?? null, nextDueDate?.toISOString() ?? null);
      }
      if (changes(task.id, 'start_date') && !sameDate(liveStartDate ?? null, nextStartDate)) {
        pushLive('start_date_changed', 'start_date', liveStartDate?.toISOString() ?? null, nextStartDate?.toISOString() ?? null);
      }
      if (changes(task.id, 'estimation') && updates.estimation !== liveEstimation) {
        pushLive('estimation_changed', 'estimation', liveEstimation ?? null, updates.estimation ?? null);
      }
    }
    for (const row of activityRows) {
      if (row.field === 'labels' && liveById.has(row.task_id)) {
        liveActivityRows.push(row);
      }
    }

    const liveLabelAdds = labelAdds.filter((row) => liveById.has(row.task_id));
    const liveLabelRemoves = labelRemoves.filter((row) => liveById.has(row.task_id));

    const nonAssigneeCanonicalIds = [...new Set(
      liveActivityRows
        .filter((row) => row.field !== 'labels' && !actualAssigneeChangedIds.has(row.task_id))
        .map((row) => row.task_id),
    )];
    // Those that leave out the same fields are written together.
    const alike = new Map<string, string[]>();
    for (const id of nonAssigneeCanonicalIds) {
      const left = JSON.stringify([...leftOut.get(id) ?? []]);
      alike.set(left, [...alike.get(left) ?? [], id]);
    }
    for (const [left, ids] of alike) {
      const nonAssigneeUpdate = updateDataFor(JSON.parse(left) as string[]);
      delete nonAssigneeUpdate.assignee_id;
      const updatedRows = await tx.update(tasks)
        .set(nonAssigneeUpdate)
        .where(and(
          inArray(tasks.id, ids),
          eq(tasks.org_id, actor.orgId),
          eq(tasks.is_deleted, false),
        ))
        .returning({ id: tasks.id });
      for (const row of updatedRows) committedUpdatedIds.add(row.id);
    }

    for (const task of actualAssigneeChangedTasks) {
      const revisionId = assignmentRevisionByTaskId.get(task.id)!;
      // Update ONLY the internal assignment revision keys against the live DB
      // row so concurrent custom-field edits saved after the initial read are
      // never reverted, and guard against concurrent deletion.
      const [updatedRow] = await tx.update(tasks)
        .set({
          ...updateDataFor(leftOut.get(task.id) ?? []),
          metadata: buildTaskAssignmentRevisionMetadataSql(revisionId),
        })
        .where(and(
          eq(tasks.id, task.id),
          eq(tasks.org_id, actor.orgId),
          eq(tasks.is_deleted, false),
        ))
        .returning({ id: tasks.id });
      if (updatedRow) {
        committedUpdatedIds.add(updatedRow.id);
        committedAssigneeChangedIds.add(updatedRow.id);
      }
    }

    const labelOnlyIds = [...new Set([
      ...liveLabelAdds.map((row) => row.task_id),
      ...liveLabelRemoves.map((row) => row.task_id),
    ])].filter((id) => !nonAssigneeCanonicalIds.includes(id) && !actualAssigneeChangedIds.has(id));
    if (labelOnlyIds.length) {
      const updatedLabelOnly = await tx.update(tasks)
        .set({ updated_at: new Date() })
        .where(and(
          inArray(tasks.id, labelOnlyIds),
          eq(tasks.org_id, actor.orgId),
          eq(tasks.is_deleted, false),
        ))
        .returning({ id: tasks.id });
      for (const row of updatedLabelOnly) committedUpdatedIds.add(row.id);
    }

    const committedLabelAdds = liveLabelAdds.filter((row) => committedUpdatedIds.has(row.task_id));
    const committedLabelRemoves = liveLabelRemoves.filter((row) => committedUpdatedIds.has(row.task_id));
    finalActivityRows = liveActivityRows.filter((row) => committedUpdatedIds.has(row.task_id));
    actualAssigneeChangedTasks = actualAssigneeChangedTasks.filter((task) => committedAssigneeChangedIds.has(task.id));
    actualAssigneeChangedIds = committedAssigneeChangedIds;
    finalUpdatedIds = [...committedUpdatedIds];

    if (committedLabelAdds.length) await tx.insert(taskLabels).values(committedLabelAdds).onConflictDoNothing();
    for (const row of committedLabelRemoves) {
      await tx.delete(taskLabels).where(and(eq(taskLabels.task_id, row.task_id), eq(taskLabels.label_id, row.label_id)));
    }
    if (updates.assignee_id !== undefined && nextAssigneeId && actualAssigneeChangedIds.size) {
      await clearAdditionalAssigneeForPrimary(tx, actor.orgId, [...actualAssigneeChangedIds], nextAssigneeId);
    }
    if (finalActivityRows.length) await tx.insert(taskActivity).values(finalActivityRows);
    // The live rows decided what really changed.
    await startTaskRules(tx, {
      orgId: actor.orgId, actorUserId: actor.userId,
      changes: finalActivityRows.flatMap((row): TaskRuleChange[] =>
        row.action === 'status_changed' ? [{ taskId: row.task_id, start: 'task.status_changed', status: updates.status }]
          : row.action === 'assigned' && row.new_value ? [{ taskId: row.task_id, start: 'task.assigned' }] : []),
    });
    // Finishing repeating tasks and making the next ones: all, or none. Project by project, so that two of these never
    // wait for each other.
    if (isRecurrenceTerminalStatus(updates.status)) {
      for (const task of [...targetTasks].sort((a, b) => (a.project_id < b.project_id ? -1 : a.project_id > b.project_id ? 1 : 0))) {
        if (!committedUpdatedIds.has(task.id)) continue;
        const liveRow = liveById.get(task.id);
        const liveStatusBeforeUpdate = liveRow?.status ?? task.status;
        const liveRecurrence = liveRow?.recurrence ?? task.recurrence;
        if (liveRecurrence && changes(task.id, 'status') && liveStatusBeforeUpdate !== updates.status) {
          const next = await spawnNextRecurringTaskIfNeeded({
            task: { ...task, recurrence: liveRecurrence },
            nextStatus: updates.status,
            actorUserId: actor.userId,
            finishedBy: by,
          }, tx);
          if (next?.nextTaskId) nextTasks.push({ id: next.nextTaskId, project_id: task.project_id });
        }
      }
    }
    },
  ).then(() => {
    if (order) for (const id of liveById.keys()) taskChangeOrder.note(actor, order, id, things);
  }).finally(() => endTurn?.()).catch(async (error) => {
    // Said once the transaction and its connection are free again.
    if (assigneeRefused && nextAssigneeId) await refuseAssignee(nextAssigneeId);
    throw error;
  });

  for (const task of nextTasks) emitOrgTaskEvent(actor.orgId, 'task:created', task);

  if (!finalUpdatedIds.length) {
    return { success: true, requested: taskIds.length, updated: 0, updated_ids: [], fields: [] };
  }

  const agentDispatchNotices: Array<TaskDispatchNotice & { task_id: string }> = [];
  if (nextAssigneeId && actualAssigneeChangedTasks.length) {
    for (const task of actualAssigneeChangedTasks) {
      const dispatch = await dispatchAgentEmployeeTask({
        taskId: task.id,
        orgId: actor.orgId,
        assigneeUserId: nextAssigneeId,
        assignedBy: actor.userId,
        assignmentRevisionId: assignmentRevisionByTaskId.get(task.id)!,
        persistedRevision: true,
      });
      const notice = await taskDispatchNotice(dispatch, { orgId: actor.orgId, assignedBy: actor.userId, assigneeUserId: nextAssigneeId });
      if (notice) agentDispatchNotices.push({ task_id: task.id, ...notice });
    }
  }

  const assignedIds = [...actualAssigneeChangedIds];
  if (nextAssigneeId && nextAssigneeId !== actor.userId && assignedIds.length >= 3) {
    try {
      const notification = await createNotificationIfAllowed({
        org_id: actor.orgId,
        user_id: nextAssigneeId,
        type: 'task_assigned',
        title: `You were assigned ${assignedIds.length} tasks`,
        body: null,
        link: '/tasks?mine=1',
        metadata: { task_ids: assignedIds, grouped: true, kind: 'bulk_assign' },
      }, { channel: 'tasks' });
      if (notification) emitToUser(notification.org_id, nextAssigneeId, 'notification:new', notification);
    } catch (err) {
      console.error('Failed to write grouped bulk-assign notification:');
    }
  }

  // Tasks of one project: its name lets the lists of the others leave the event alone.
  const projectIds = [...new Set(targetTasks.filter((task) => finalUpdatedIds.includes(task.id)).map((task) => task.project_id))];
  emitOrgTaskEvent(actor.orgId, 'task:bulk_updated', { task_ids: finalUpdatedIds, ...(projectIds.length === 1 ? { project_id: projectIds[0] } : {}), changed_fields: Object.entries(updates).filter(([, value]) => value !== undefined).map(([field]) => field) });
  return {
    success: true,
    requested: taskIds.length,
    updated: finalUpdatedIds.length,
    updated_ids: finalUpdatedIds,
    fields: [...new Set(finalActivityRows.map((row) => row.field).filter(Boolean))],
    ...(agentDispatchNotices.length ? { agent_dispatch_notices: agentDispatchNotices } : {}),
  };
}
