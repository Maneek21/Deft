import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  agentEmployees, orgMembers, projectSpaces, spaceMembers, spaces, taskWatchers, users,
  labels,
  projects,
  taskActivity,
  taskAssignees,
  taskLabels,
  tasks,
} from '@deft/db/schema';
import { db, type DbTransaction } from './db.js';
import { taskPrioritySchema, taskStatusSchema } from './task-priority.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { getProjectResolvedConfig } from './project-resolved-config.js';
import { resolveAssignableAssigneeId } from './resolve-assignee.js';
import { isValidTransition } from './task-status-machine.js';
import { visibleTaskCondition } from './task-visibility.js';
import { visibleProjectSql } from './project-visibility.js';
import { isGuestRole, type PeopleViewer } from './people-visibility.js';
import { syncNotificationToAttention } from './attention.js';
import { deliverBulkTaskEvent, emitToUser, emitOrgTaskEvent } from '../socket.js';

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

export type BulkTaskUpdateInput = z.infer<typeof bulkTaskUpdateSchema>;

export class BulkTaskUpdateError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: 400 | 403 | 404 = 400,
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

export async function bulkUpdateTasks(input: BulkTaskUpdateInput, actor: BulkTaskActor) {
  const result = await applyBulkUpdate(input, actor);
  await result.afterCommit();
  return result.summary;
}

// Reconcile with the task bundle when the writers are integrated.
async function lockHumanTaskActor(tx: DbTransaction, orgId: string, userId: string) {
  const [actor] = await tx.select({ role: orgMembers.role }).from(orgMembers).where(and(
    eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true),
  )).for('share');
  return actor && { orgId, userId, guest: isGuestRole(actor.role) };
}

// Keep a witness for a guest's shared-space access until commit. As in
// personVisibleSql, self is always visible and archived spaces count.
async function humanTaskAssigneesVisible(tx: DbTransaction, viewer: PeopleViewer, ids: string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) return true;
  const found = await tx.select({ id: users.id }).from(users).where(and(
    inArray(users.id, unique),
    viewer.guest ? sql`(${users.id} = ${viewer.userId} OR EXISTS (
      SELECT 1 FROM ${spaceMembers} viewer_membership
      JOIN ${spaces} shared_space ON shared_space.id = viewer_membership.space_id
      JOIN ${spaceMembers} shared_person ON shared_person.space_id = viewer_membership.space_id
      WHERE viewer_membership.user_id = ${viewer.userId} AND shared_space.org_id = ${viewer.orgId}
        AND shared_person.user_id = ${users.id}
      ORDER BY shared_space.id LIMIT 1 FOR SHARE OF viewer_membership, shared_space, shared_person
    ))` : undefined,
    sql`((${users.kind} <> 'agent' AND EXISTS (SELECT 1 FROM ${orgMembers}
      WHERE ${orgMembers.user_id} = ${users.id} AND ${orgMembers.org_id} = ${viewer.orgId}
        AND ${orgMembers.is_active} FOR SHARE))
      OR (${users.kind} = 'agent' AND EXISTS (SELECT 1 FROM ${agentEmployees}
        WHERE ${agentEmployees.user_id} = ${users.id} AND ${agentEmployees.org_id} = ${viewer.orgId}
          AND ${agentEmployees.is_active} AND NOT ${agentEmployees.is_deleted}
          AND NOT ${agentEmployees.unhealthy} FOR SHARE)))`,
  )).orderBy(users.id).for('share');
  return found.length === unique.length;
}

type HumanActor = Pick<BulkTaskActor, 'orgId' | 'userId'>;

function liveTargets(actor: HumanActor, ids: string[]) {
  return and(inArray(tasks.id, ids), eq(tasks.org_id, actor.orgId), eq(tasks.is_deleted, false),
    eq(projects.org_id, actor.orgId), eq(projects.is_deleted, false),
    visibleProjectSql(actor.userId), visibleTaskCondition(actor.userId));
}

// Keep the canonical access checks and also lock one qualifying path per
// task. The outer FOR SHARE protects direct names, metadata and project lead.
// A guest-visible live task itself proves visibility of its project.
function lockedTargetAccess(viewer: PeopleViewer) {
  const id = viewer.userId;
  const unrestricted = sql`coalesce(${tasks.metadata}->>'visibility','org') <> 'restricted'`;
  const indirect = viewer.guest
    ? sql`(${unrestricted} AND EXISTS (
        SELECT 1 FROM ${projectSpaces} link
        JOIN ${spaceMembers} membership ON membership.space_id = link.space_id
        JOIN ${spaces} room ON room.id = link.space_id
        WHERE link.project_id = ${projects.id} AND membership.user_id = ${id}
          AND room.org_id = ${viewer.orgId}
        ORDER BY link.space_id LIMIT 1 FOR SHARE OF link, membership, room))`
    : sql`(${unrestricted} OR EXISTS (
        SELECT 1 FROM ${taskWatchers} watcher
        WHERE watcher.task_id = ${tasks.id} AND watcher.user_id = ${id} FOR SHARE))`;
  return sql`(${tasks.assignee_id} = ${id} OR ${tasks.created_by} = ${id}
    OR ${projects.lead_id} = ${id} OR coalesce(${tasks.metadata}->'visible_user_ids','[]'::jsonb) ? ${id}
    OR EXISTS (SELECT 1 FROM ${taskAssignees} co_assignee
      WHERE co_assignee.task_id = ${tasks.id} AND co_assignee.user_id = ${id} FOR SHARE)
    OR ${indirect})`;
}

async function checkBulkTargets(tx: DbTransaction, unique: string[], viewer: PeopleViewer) {
  if (!unique.length || unique.length > 50 || new Set(unique).size !== unique.length) return false;
  const rows = await tx.select({ id: tasks.id }).from(tasks).innerJoin(projects, eq(tasks.project_id, projects.id))
    .where(and(liveTargets(viewer, unique), lockedTargetAccess(viewer))).orderBy(tasks.id).for('share');
  return rows.length === unique.length;
}

// Only this transaction can consume its own locked membership. Do not pass
// a caller-supplied guest flag to the writer or cache it across requests.
export async function lockHumanBulkActor(tx: DbTransaction, actor: HumanActor) {
  const viewer = await lockHumanTaskActor(tx, actor.orgId, actor.userId);
  if (!viewer) return undefined;
  return {
    guest: viewer.guest,
    visible: (ids: string[]) => checkBulkTargets(tx, ids, viewer),
    bulkUpdateHumanTasks: (input: BulkTaskUpdateInput, beforeWrite?: () => Promise<void>) =>
      applyBulkUpdate(input, viewer, tx, undefined, viewer, beforeWrite),
  };
}

/** Standalone callers must obtain the same active actor and visibility locks. */
export async function visibleHumanBulkTargets(tx: DbTransaction, ids: string[], actor: HumanActor) {
  if (!ids.length || ids.length > 50) return false;
  const locked = await lockHumanBulkActor(tx, actor);
  return locked ? locked.visible([...new Set(ids)]) : false;
}

/** Store grouped notifications in the same transaction. Call afterCommit only
 * after a successful outer commit and never when replaying a receipt. */
export async function bulkUpdateHumanTasks(tx: DbTransaction, input: BulkTaskUpdateInput, actor: HumanActor) {
  return applyBulkUpdate(input, {orgId: actor.orgId, userId: actor.userId}, tx);
}

// Use one random UUID prefix per batch. Index only the first activity for
// each changed target or new field. At most 50 + 7 - 1 rows reconstruct
// both ordered sets. Extra label changes keep their normal independent IDs.
function activityId(batch: string, index: number) {
  return batch.slice(0, -2) + index.toString(16).padStart(2, '0');
}

export async function readHumanBulkActivity(tx: DbTransaction, actor: HumanActor, reference: string, ids: string[]) {
  const match = /^bulk1\.([rw])\.([0-9a-f-]{36})\.([0-9]{1,2})$/.exec(reference);
  if (!match || !z.string().uuid().safeParse(match[2]).success) return undefined;
  const count = Number(match[3]);
  if (count > ids.length + 6 || count > 56) return undefined;
  const keys = Array.from({length: count}, (_, i) => activityId(match[2]!, i));
  const rows = count ? await tx.select({id: taskActivity.id, task_id: taskActivity.task_id, field: taskActivity.field})
    .from(taskActivity).where(and(eq(taskActivity.org_id, actor.orgId), eq(taskActivity.user_id, actor.userId),
      inArray(taskActivity.id, keys))).orderBy(taskActivity.id) : [];
  if (rows.length !== count || rows.some((row, i) => row.id !== keys[i] || !ids.includes(row.task_id) || !row.field)) {
    return undefined;
  }
  return {writeOnly: match[1] === 'w', requested: ids.length,
    updated_ids: [...new Set(rows.map(row => row.task_id))], fields: [...new Set(rows.map(row => row.field))]};
}

export async function writeHumanBulkActivity(
  tx: DbTransaction, input: BulkTaskUpdateInput, actor: HumanActor, writeOnly: boolean,
) {
  const batch = crypto.randomUUID();
  let count = 0;
  const result = await applyBulkUpdate(input, {orgId: actor.orgId, userId: actor.userId}, tx, rows => {
    const seenTasks = new Set<string>();
    const seenFields = new Set<string>();
    for (const row of rows) {
      if (!row.field || (seenTasks.has(row.task_id) && seenFields.has(row.field))) continue;
      row.id = activityId(batch, count++);
      seenTasks.add(row.task_id);
      seenFields.add(row.field);
    }
  });
  return {...result, reference: ['bulk1', writeOnly ? 'w' : 'r', batch, count].join('.')};
}

async function applyBulkUpdate(input: BulkTaskUpdateInput, actor: BulkTaskActor, transaction?: DbTransaction,
  indexActivity?: (rows: Array<typeof taskActivity.$inferInsert>) => void, lockedViewer?: PeopleViewer,
  beforeWrite?: () => Promise<void>) {
  const executor = transaction ?? db;
  const parsed = bulkTaskUpdateSchema.safeParse(input);
  if (!parsed.success) {
    throw new BulkTaskUpdateError(parsed.error.issues[0]?.message ?? 'Invalid bulk update', 'VALIDATION_ERROR');
  }
  const taskIds = [...new Set(parsed.data.task_ids)];
  const updates = parsed.data.updates;
  const viewer = lockedViewer ?? (transaction && await lockHumanTaskActor(transaction, actor.orgId, actor.userId));
  if (transaction && !viewer) throw new BulkTaskUpdateError('Workspace membership required', 'FORBIDDEN', 403);
  const query = executor.select({
    id: tasks.id,
    project_id: tasks.project_id,
    status: tasks.status,
    priority: tasks.priority,
    assignee_id: tasks.assignee_id,
    due_date: tasks.due_date,
    start_date: tasks.start_date,
    estimation: tasks.estimation,
  })
    .from(tasks)
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .where(transaction ? liveTargets(actor, taskIds) : and(
      inArray(tasks.id, taskIds),
      eq(tasks.org_id, actor.orgId),
      eq(tasks.is_deleted, false),
      visibleTaskCondition(actor.userId),
    ));
  const targetTasks = await (transaction
    ? query.orderBy(tasks.id).for('update', {of: tasks})
    : query);
  if (targetTasks.length !== taskIds.length) {
    throw new BulkTaskUpdateError(transaction ? 'Choose accessible tasks in a live project.'
      : 'One or more tasks were not found or are not accessible', 'TASK_NOT_FOUND', 404);
  }

  let nextAssigneeId: string | null | undefined;
  if (updates.assignee_id !== undefined) {
    if (updates.assignee_id === null || updates.assignee_id === '') nextAssigneeId = null;
    else if (transaction && viewer) {
      if (await humanTaskAssigneesVisible(transaction, viewer, [updates.assignee_id])) nextAssigneeId = updates.assignee_id;
    } else nextAssigneeId = (await resolveAssignableAssigneeId(updates.assignee_id, actor.orgId, { visibleTo: actor.userId }))?.id;
    if (nextAssigneeId === undefined) {
      throw new BulkTaskUpdateError(
        transaction ? 'Choose an active workspace member or an active, healthy, nondeleted agent.'
          : 'Assignee must be an active user or healthy agent in this organization',
        'INVALID_ASSIGNEE',
      );
    }
  }

  const nextDueDate = parseDate(updates.due_date);
  const nextStartDate = parseDate(updates.start_date);
  if ((updates.due_date && nextDueDate === undefined) || (updates.start_date && nextStartDate === undefined)) {
    throw new BulkTaskUpdateError('Dates must be valid ISO dates', 'VALIDATION_ERROR');
  }

  if (updates.status) {
    const configs = new Map<string, Awaited<ReturnType<typeof getProjectResolvedConfig>>>();
    for (const task of targetTasks) {
      if (!configs.has(task.project_id)) configs.set(task.project_id, await getProjectResolvedConfig(task.project_id));
      if (!isValidTransition(task.status, updates.status, configs.get(task.project_id)!)) {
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
    const labelQuery = executor.select({ id: labels.id }).from(labels)
      .where(and(eq(labels.org_id, actor.orgId), inArray(labels.id, requestedLabelIds)));
    const validLabels = await (transaction ? labelQuery.orderBy(labels.id).for('share') : labelQuery);
    if (validLabels.length !== requestedLabelIds.length) {
      throw new BulkTaskUpdateError('One or more labels are invalid', 'INVALID_LABEL');
    }
  }
  const labelRows = executor.select({ task_id: taskLabels.task_id, label_id: taskLabels.label_id }).from(taskLabels)
    .where(and(inArray(taskLabels.task_id, taskIds), inArray(taskLabels.label_id, requestedLabelIds)));
  const currentLabelRows = requestedLabelIds.length
    ? await (transaction ? labelRows.orderBy(taskLabels.task_id, taskLabels.label_id).for('update') : labelRows)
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
  if (transaction && (!viewer || !await checkBulkTargets(transaction, taskIds, viewer))) {
    throw new BulkTaskUpdateError(transaction ? 'Choose accessible tasks in a live project.'
      : 'One or more tasks were not found or are not accessible', 'TASK_NOT_FOUND', 404);
  }
  if (!updatedIds.length) return {
    summary: { success: true, requested: taskIds.length, updated: 0, updated_ids: [], fields: [] },
    afterCommit: async () => {},
  };

  const updateData: Partial<typeof tasks.$inferInsert> = { updated_at: new Date() };
  if (updates.status !== undefined) updateData.status = updates.status;
  if (updates.priority !== undefined) updateData.priority = updates.priority;
  if (updates.assignee_id !== undefined) updateData.assignee_id = nextAssigneeId ?? null;
  if (updates.due_date !== undefined) updateData.due_date = nextDueDate ?? null;
  if (updates.start_date !== undefined) updateData.start_date = nextStartDate ?? null;
  if (updates.estimation !== undefined) updateData.estimation = updates.estimation;

  const write = async (tx: DbTransaction) => {
    const ids = canonicalChangedIds.size ? [...canonicalChangedIds] : updatedIds;
    await tx.update(tasks).set(canonicalChangedIds.size ? updateData : { updated_at: new Date() })
      .where(and(eq(tasks.org_id, actor.orgId), inArray(tasks.id, ids)));
    if (labelAdds.length) await tx.insert(taskLabels).values(labelAdds).onConflictDoNothing();
    if (transaction && labelRemoves.length) {
      // Every requested removal applies to every target. Existing pairs are
      // locked above, and the task locks serialize new foreign-key references.
      const removed = await tx.delete(taskLabels).where(and(inArray(taskLabels.task_id, taskIds),
        inArray(taskLabels.label_id, removeLabelIds))).returning({ id: taskLabels.task_id });
      if (removed.length !== labelRemoves.length) throw new BulkTaskUpdateError('Labels changed', 'CONFLICT');
    } else {
      for (const row of labelRemoves) {
        await tx.delete(taskLabels).where(and(eq(taskLabels.task_id, row.task_id), eq(taskLabels.label_id, row.label_id)));
      }
    }
    if (updates.assignee_id !== undefined && nextAssigneeId) {
      await tx.delete(taskAssignees).where(and(inArray(taskAssignees.task_id, updatedIds), eq(taskAssignees.user_id, nextAssigneeId)));
    }
    indexActivity?.(activityRows);
    if (activityRows.length) await tx.insert(taskActivity).values(activityRows);
  };
  if (transaction) {
    await beforeWrite?.();
    await write(transaction);
  }
  else await db.transaction(write);

  const assignedIds = targetTasks
    .filter((task) => updates.assignee_id !== undefined && task.assignee_id !== nextAssigneeId)
    .map((task) => task.id);
  let notification: Awaited<ReturnType<typeof createNotificationIfAllowed>> = null;
  if (nextAssigneeId && nextAssigneeId !== actor.userId && assignedIds.length >= 3) {
    try {
      notification = await createNotificationIfAllowed({
        org_id: actor.orgId,
        user_id: nextAssigneeId,
        type: 'task_assigned',
        title: `You were assigned ${assignedIds.length} tasks`,
        body: null,
        link: '/tasks?mine=1',
        metadata: { task_ids: assignedIds, grouped: true, kind: 'bulk_assign' },
      }, { channel: 'tasks' }, transaction);
    } catch (err) {
      if (transaction) throw err;
      console.error('Failed to write grouped bulk-assign notification:');
    }
  }

  let delivered = false;
  const afterCommit = async () => {
    if (delivered) return;
    delivered = true;
    if (notification) {
      if (transaction) {
        try { await syncNotificationToAttention(notification); }
        catch { console.warn('Bulk task attention sync failed'); }
      }
      try { emitToUser(notification.org_id, notification.user_id, 'notification:new', notification); }
      catch { console.error('Failed to deliver grouped bulk-assign notification'); }
    }
    const payload = { task_ids: updatedIds, changed_fields: Object.entries(updates).filter(([, value]) => value !== undefined).map(([field]) => field) };
    if (transaction) await deliverBulkTaskEvent(actor.orgId,payload);
    else emitOrgTaskEvent(actor.orgId, 'task:bulk_updated', payload);
  };
  const summary = {
    success: true,
    requested: taskIds.length,
    updated: updatedIds.length,
    updated_ids: updatedIds,
    fields: [...new Set(activityRows.map((row) => row.field).filter(Boolean))],
  };
  return { summary, afterCommit, needsDelivery: true };
}
