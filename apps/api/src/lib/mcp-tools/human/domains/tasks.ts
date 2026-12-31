import { personalWorkAllowedSql } from '../../../agent-personal-work.js';
import { assigneeRefusal, AssigneeRefusedError, resolveAssignableAssigneeId } from '../../../resolve-assignee.js';
import { writableTaskCondition } from '../../../deleted-project.js';
import { taskDescriptionText } from '@deft/shared/rich-text';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../../../db.js';
import { projectNameSchema } from '../../../input-text.js';
import { enqueueNativeMentionPublication } from '../../../native-mentions.js';
import { orgMembers, projects, taskActivity, taskComments, tasks, savedViews, users } from '@deft/db/schema';
import { clearAdditionalAssigneeForPrimary } from '../../../task-additional-assignees.js';
import { isTaskCommentTooLong, TASK_COMMENT_TOO_LONG_ERROR } from '@deft/shared';
import { taskAliasColumns, toldTaskActivitySql, toldTaskActivityValueSql, visibleTaskSql } from '../../../task-visibility.js';
import { fullWorkspaceViewSql } from '../../../people-visibility-sql.js';
import { projectAliasColumns, toldProjectDescriptionSql, visibleListedProjectSql, visibleProjectSql } from '../../../project-visibility.js';
import { latestProjectUpdateText, latestProjectUpdateTexts } from '../../../project-updates.js';
import { canShareSavedViews, savedViewWriteError, visibleSavedViewSql } from '../../../saved-view-visibility.js';
import { withoutHiddenParent, withoutHiddenParents } from '../../../task-parent-projection.js';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { startTaskRules } from '../../../task-rules.js';
import { createTaskBundle, type CreatedTaskSummary, type TaskBundleSubtaskInput } from '../../../task-bundle.js';
import { taskDispatchNotice } from '../../../agent-access-hint.js';
import { inDeletedProject, PROJECT_DELETED } from '../../../deleted-project.js';
import { bulkUpdateTasks, BulkTaskUpdateError, bulkTaskUpdateSchema } from '../../../task-bulk-update.js';
import { isTaskStatus, TASK_STATUSES, TASK_STATUS_MESSAGE, taskPriorityError, type TaskStatus } from '../../../task-priority.js';
import { queryCompactTasks, type CompactTaskQuery } from '../../../task-compact-query.js';
import { readableSpaceSql } from '../../../space-membership.js';
import { exactlyNamed, resolveProjectTargetFromRows, taskAddRefusal } from '../../../resolve-project-target.js';
import {
  dispatchAgentEmployeeTask,
  extractMentionedAgentUserIds,
  publishTaskChannelEventForAssignee,
  publishTaskCommentMentionsForEmployees,
} from '../../../dispatch-agent-task.js';
import { buildTaskAssignmentRevisionMetadataSql, withoutTaskAssignmentMetadata } from '../../../task-assignment-revision.js';
import { getProjectResolvedConfig } from '../../../project-resolved-config.js';
import { isRecurrenceTerminalStatus, spawnNextRecurringTaskIfNeeded, type SpawnNextRecurringTaskResult } from '../../../task-recurrence-service.js';
import { runWithHeldAccounts, tasksStillOpen } from '../../../task-held.js';
import { allowedNextStatuses, isValidTransition } from '../../../task-status-machine.js';
import { emailFor, noticeSenderName, peopleViewer, personVisibleSql } from '../../../people-visibility.js';
import { emitVisibleNotification } from '../../../notification-delivery.js';
import { createNotificationIfAllowed } from '../../../notification-policy.js';
import { holdNamedPeopleInTx, leadChangeWriteCondition, projectLeadChangeRefusal } from '../../../project-lead.js';
import { personalAccountRefusal } from '../../../agent-management.js';
import { GUEST_PROJECT_EDIT_REFUSAL, projectLifecycleRefusal, projectLifecycleWriteCondition } from '../../../project-lifecycle.js';
import {
  type HumanToolContext,
  requireScope,
  userCanSeeTask,
  userCanSeeProject,
  taskReference,
  parseOptionalDate,
  resolveActiveMember,
  resolveProjectForHumanTask,
  verifyReadableSourceMessage,
  type HumanToolDescriptor,
} from '../shared.js';
import { withIdempotency } from '../idempotency.js';
import { personalRetryKey, read, write, id, limit } from '../schema-helpers.js';
import { compactAdditionalAssigneesByTask, withCompactAdditionalAssignees } from '../../../task-additional-assignees.js';

function validTaskStatus(value: unknown): value is TaskStatus {
  return isTaskStatus(value);
}

const LISTED_DESCRIPTION_CHARS = 240;
const DESCRIPTION_CUT = '… [shortened here; task_get returns the whole description]';

/** A description in a list of tasks: a long one is cut, and says so in the text too, so it is not taken for the whole. */
export function listedDescription(description: string | null): { description: string | null; description_truncated?: true } {
  if (description === null || description.length <= LISTED_DESCRIPTION_CHARS + DESCRIPTION_CUT.length) return { description };
  // Never half of a character that takes two units.
  const start = description.slice(0, LISTED_DESCRIPTION_CHARS).replace(/[\uD800-\uDBFF]$/, '');
  return { description: start + DESCRIPTION_CUT, description_truncated: true };
}

export async function humanListMyTasks(args: { status?: string; include_completed?: boolean; filter?: { status?: string; project_id?: string }; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:tasks');
  if (scopeError) return scopeError;
  const status = args.status ?? args.filter?.status;
  if (status != null && !validTaskStatus(status)) return errorResult(TASK_STATUS_MESSAGE);
  const conditions = [
    eq(tasks.org_id, ctx.org_id),
    writableTaskCondition(),
    eq(tasks.assignee_id, ctx.user_id),
  ];
  if (status) {
    conditions.push(eq(tasks.status, status));
  } else if (!args.include_completed) {
    conditions.push(sql`${tasks.status} NOT IN ('done', 'cancelled')` as any);
  }
  if (args.filter?.project_id) conditions.push(eq(tasks.project_id, args.filter.project_id));
  const rows = await db
    .select()
    .from(tasks)
    .where(and(...conditions))
    .orderBy(desc(tasks.updated_at))
    .limit(Math.min(Math.max(1, args.limit ?? 20), 50));
  // A parent hidden from a guest is not named, not even by id (task-parent-projection.ts).
  const visible = await withoutHiddenParents(rows, ctx.org_id, ctx.user_id);
  const additionalMap = await compactAdditionalAssigneesByTask(
    visible.map((task) => task.id),
    { orgId: ctx.org_id, userId: ctx.user_id },
  );
  return textResult(visible.map((task) => {
    const extra = additionalMap.get(task.id) ?? [];
    return {
      ...task,
      ...listedDescription(task.description == null ? null : taskDescriptionText(task.description)),
      ...(extra.length > 0 ? { additional_assignees: extra } : {}),
    };
  }));
}

export async function humanTaskGet(args: { task_id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:tasks');
  if (scopeError) return scopeError;
  if (!args.task_id) return errorResult('task_get requires task_id');
  if (!(await userCanSeeTask(ctx, args.task_id))) return errorResult('task_get: task not found');
  const taskRows = await db.execute(sql`
    SELECT
      t.*,
      p.name AS project_name,
      p.prefix AS project_prefix,
      (p.prefix || '-' || t.number) AS task_key,
      assignee.name AS assignee_name,
      assignee.email AS assignee_email,
      creator.name AS created_by_name,
      creator.email AS created_by_email
    FROM tasks t
    JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id
    LEFT JOIN users assignee ON assignee.id = t.assignee_id
    LEFT JOIN users creator ON creator.id = t.created_by
    WHERE t.org_id = ${ctx.org_id}
      AND t.id = ${args.task_id}
      AND t.is_deleted = false
    LIMIT 1
  `);
  const task = ((taskRows as any).rows ?? [])[0];
  if (!task) return errorResult('task_get: task not found');
  const comments = await db.execute(sql`
    SELECT c.id, c.user_id, u.name AS user_name, u.email AS user_email, c.content, c.created_at
    FROM task_comments c
    LEFT JOIN users u ON u.id = c.user_id
    WHERE c.org_id = ${ctx.org_id}
      AND c.task_id = ${args.task_id}
      AND c.is_deleted = false
    ORDER BY c.created_at DESC
    LIMIT 10
  `);
  const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
  const activityEntry = {
    action: sql`a.action`,
    field: sql`a.field`,
    oldValue: sql`a.old_value`,
    actingAgentEmployeeId: sql`a.acting_agent_employee_id`,
  };
  const activity = await db.execute(sql`
    SELECT a.id, a.user_id, u.name AS user_name, u.email AS user_email, a.action, a.field,
      ${toldTaskActivityValueSql(sql`a.old_value`, activityEntry, viewer)} AS old_value,
      ${toldTaskActivityValueSql(sql`a.new_value`, activityEntry, viewer)} AS new_value,
      a.created_at
    FROM task_activity a
    LEFT JOIN users u ON u.id = a.user_id
    WHERE a.org_id = ${ctx.org_id}
      AND a.task_id = ${args.task_id}
      AND ${toldTaskActivitySql([fullWorkspaceViewSql(ctx.user_id, sql`${ctx.org_id}`)], sql`a.action`)}
    ORDER BY a.created_at DESC
    LIMIT 10
  `);
  // A guest sees no email address but their own (lib/people-visibility.ts).
  const withUserEmail = (row: Record<string, unknown>) => ({
    ...row,
    user_email: emailFor(viewer, row.user_id as string | null, (row.user_email as string | null) ?? null),
  });
  // A parent hidden from a guest is not named, not even by id (lib/task-visibility.ts).
  const parentHidden = viewer.guest && typeof task.parent_task_id === 'string'
    && !(await userCanSeeTask(ctx, task.parent_task_id));
  const additionalMap = await compactAdditionalAssigneesByTask(
    [String(task.id)],
    { orgId: ctx.org_id, userId: ctx.user_id },
  );
  return textResult({
    task: {
      ...withoutTaskAssignmentMetadata(task),
      description: task.description == null ? null : taskDescriptionText(task.description),
      ...(parentHidden ? { parent_task_id: null } : {}),
      assignee_email: emailFor(viewer, task.assignee_id, task.assignee_email ?? null),
      created_by_email: emailFor(viewer, task.created_by, task.created_by_email ?? null),
      additional_assignees: additionalMap.get(String(task.id)) ?? [],
    },
    recent_comments: (((comments as any).rows ?? []) as Array<Record<string, unknown>>).reverse().map(withUserEmail),
    recent_activity: (((activity as any).rows ?? []) as Array<Record<string, unknown>>).reverse().map(withUserEmail),
  });
}

export async function humanTaskQuery(args: CompactTaskQuery & { filter?: { status?: string; assignee_id?: string; project_id?: string } }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:tasks');
  if (scopeError) return scopeError;
  const legacy = args.filter ?? {};
  try {
    const rows = await queryCompactTasks({
      ...args,
      project_id: args.project_id ?? legacy.project_id,
      statuses: args.statuses ?? (legacy.status ? [legacy.status] : undefined),
      assignee_ids: args.assignee_ids ?? (legacy.assignee_id ? [legacy.assignee_id] : undefined),
    }, { orgId: ctx.org_id, userId: ctx.user_id });
    return textResult(
      await withCompactAdditionalAssignees(rows, { orgId: ctx.org_id, userId: ctx.user_id }),
    );
  } catch (err) {
    return errorResult(`task_query failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function humanTaskSavedViewGet(args: { saved_view_id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:tasks');
  if (scopeError) return scopeError;
  if (!args.saved_view_id) return errorResult('task_saved_view_get requires saved_view_id');
  const [view] = await db.select().from(savedViews).where(and(
    eq(savedViews.id, args.saved_view_id),
    visibleSavedViewSql(ctx.user_id, ctx.org_id),
  )).limit(1);
  if (!view) return errorResult('task_saved_view_get: saved view not found');
  return textResult({
    id: view.id,
    name: view.name,
    project_id: view.project_id,
    is_shared: view.is_shared,
    query_config: view.config,
    read_only: true,
  });
}

export async function humanTaskBulkUpdate(
  args: { task_ids?: string[]; updates?: Record<string, unknown>; idempotency_key?: string },
  ctx: HumanToolContext,
): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:tasks');
  if (scopeError) return scopeError;
  const parsed = bulkTaskUpdateSchema.safeParse({ task_ids: args.task_ids, updates: args.updates });
  if (!parsed.success) return errorResult(parsed.error.issues[0]?.message ?? 'Invalid bulk task update');
  return withIdempotency('task_bulk_update', args, ctx, async () => {
    try {
      return textResult(await bulkUpdateTasks(parsed.data, { orgId: ctx.org_id, userId: ctx.user_id }));
    } catch (err) {
      if (err instanceof BulkTaskUpdateError && err.reason) return textResult({ error: err.message, code: err.code, reason: err.reason }, true);
      if (err instanceof BulkTaskUpdateError) return errorResult(`${err.code}: ${err.message}`);
      throw err;
    }
  });
}

export async function humanProjectList(args: { query?: string; include_archived?: boolean; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  const query = (args.query ?? '').trim().toLowerCase();
  const limit = Math.min(Math.max(1, args.limit ?? 50), 100);
  const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
  const rows = await db.execute(sql`
    SELECT p.id, p.name, p.prefix, lead.id AS lead_id, lead.name AS lead_name, p.is_archived, p.created_at, p.updated_at,
           count(t.id) FILTER (WHERE t.is_deleted = false AND t.status NOT IN ('done', 'cancelled'))::int AS open_tasks
    FROM projects p
    LEFT JOIN users lead ON lead.id = p.lead_id AND ${personVisibleSql(viewer, sql`p.lead_id`)}
    LEFT JOIN tasks t ON t.project_id = p.id AND t.org_id = p.org_id
      AND ${visibleTaskSql(ctx.user_id, taskAliasColumns('t'), ctx.org_id)}
    WHERE p.org_id = ${ctx.org_id}
      AND p.is_deleted = false
      AND ${visibleListedProjectSql(ctx.user_id, ctx.org_id, projectAliasColumns('p'))}
      AND (${args.include_archived ? sql`true` : sql`p.is_archived = false`})
      AND (${query ? sql`lower(p.name) LIKE ${`%${query}%`} OR lower(p.prefix) LIKE ${`%${query}%`}` : sql`true`})
    GROUP BY p.id, p.name, p.prefix, lead.id, lead.name, p.is_archived, p.created_at, p.updated_at
    ORDER BY p.updated_at DESC
    LIMIT ${limit}
  `);
  return textResult((rows as any).rows ?? []);
}

export async function humanResolveProject(args: { query?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  const query = args.query?.trim();
  if (!query) return errorResult('resolve_project requires query');
  const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
  const rows = await db.execute(sql`
    SELECT p.id, p.name, p.prefix, lead.id AS lead_id, lead.name AS lead_name, p.is_archived, p.updated_at
    FROM projects p
    LEFT JOIN users lead ON lead.id = p.lead_id AND ${personVisibleSql(viewer, sql`p.lead_id`)}
    WHERE p.org_id = ${ctx.org_id}
      AND p.is_deleted = false
      AND ${visibleListedProjectSql(ctx.user_id, ctx.org_id, projectAliasColumns('p'))}
    ORDER BY p.updated_at DESC
  `);
  const projectsRows = (((rows as any).rows ?? []) as Array<Record<string, unknown>>)
    .map((project) => ({ ...project, is_deleted: false })) as Array<{
      id: string;
      name: string;
      prefix: string | null;
      is_archived: boolean;
      is_deleted: boolean;
      [key: string]: unknown;
    }>;
  const resolution = resolveProjectTargetFromRows(projectsRows, { projectName: query });
  const limit = Math.min(Math.max(1, args.limit ?? 5), 20);
  const candidates = resolution.candidates.slice(0, limit);
  // The caller goes on with this project, so one that is only similar is for the person to confirm.
  const sure = resolution.status === 'resolved' && exactlyNamed(projectsRows, query)?.id === resolution.project.id;
  return textResult({
    query,
    status: resolution.status === 'missing' ? 'not_found' : sure ? 'resolved' : 'ambiguous',
    selected: sure ? resolution.project : null,
    candidates,
    needs_confirmation: !sure,
    confidence: candidates[0]?.confidence ?? 0,
  });
}

export async function humanProjectGet(args: { project_id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  if (!args.project_id) return errorResult('project_get requires project_id');
  if (!(await userCanSeeProject(ctx, args.project_id))) return errorResult('project_get: project not found');
  const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
  const rows = await db.execute(sql`
    SELECT p.id, p.name, p.prefix, ${toldProjectDescriptionSql(ctx.user_id, ctx.org_id, 'p')} AS description, lead.id AS lead_id, lead.name AS lead_name, p.is_archived, p.created_at, p.updated_at,
           count(t.id) FILTER (WHERE t.is_deleted = false)::int AS total_tasks,
           count(t.id) FILTER (WHERE t.is_deleted = false AND t.status NOT IN ('done', 'cancelled'))::int AS open_tasks,
           count(t.id) FILTER (WHERE t.is_deleted = false AND t.status = 'done')::int AS done_tasks
    FROM projects p
    LEFT JOIN users lead ON lead.id = p.lead_id AND ${personVisibleSql(viewer, sql`p.lead_id`)}
    LEFT JOIN tasks t ON t.project_id = p.id AND t.org_id = p.org_id
      AND ${visibleTaskSql(ctx.user_id, taskAliasColumns('t'))}
    WHERE p.org_id = ${ctx.org_id}
      AND p.id = ${args.project_id}
      AND p.is_deleted = false
      AND ${visibleProjectSql(ctx.user_id, projectAliasColumns('p'))}
    GROUP BY p.id, p.name, p.prefix, p.description, lead.id, lead.name, p.is_archived, p.created_at, p.updated_at
    LIMIT 1
  `);
  const project = ((rows as any).rows ?? [])[0];
  if (!project) return errorResult('project_get: project not found');
  const linkedSpaces = await db.execute(sql`
    SELECT s.id, s.name, s.type
    FROM project_spaces ps
    JOIN spaces s ON s.id = ps.space_id AND s.org_id = ${ctx.org_id}
    LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ${ctx.user_id}
    WHERE ps.project_id = ${args.project_id}
      AND ${readableSpaceSql(ctx.user_id, sql`s.id`, sql`s.org_id`)}
      AND s.is_archived = false
    ORDER BY s.name ASC
  `);
  const latest_update = await latestProjectUpdateText({ orgId: ctx.org_id, userId: ctx.user_id }, args.project_id);
  return textResult({ project, linked_spaces: (linkedSpaces as any).rows ?? [], latest_update });
}

type HumanTaskCreateArgs = {
  title?: string;
  description?: string;
  project_id?: string;
  project_name?: string;
  project_identifier?: string;
  assignee_id?: string;
  assignee_name?: string;
  assignee_email?: string;
  priority?: string;
  due_date?: string;
  start_date?: string;
  estimation?: string;
  source_message_id?: string;
  subtasks?: TaskBundleSubtaskInput[];
  idempotency_key?: string;
};

/** An assignment stands even if the agent cannot start. Tell only the person assigning it. */
async function dispatchAssignment(params: Parameters<typeof dispatchAgentEmployeeTask>[0]) {
  const result = await dispatchAgentEmployeeTask(params);
  const notice = await taskDispatchNotice(result, params);
  return notice ? { agent_dispatch_notice: notice } : {};
}

/** What a task made by hand sends: it appears on open boards, and whoever it is for is told. The tasks stand either way. */
async function announceNewTasks(created: CreatedTaskSummary[], prefix: string | null, ctx: HumanToolContext) {
  try {
    const { emitOrgTaskEvent } = await import('../../../../socket.js');
    for (const task of created) emitOrgTaskEvent(ctx.org_id, 'task:created', { id: task.id, project_id: task.project_id });
    const assigned = created.filter((task) => task.assignee_id && task.assignee_id !== ctx.user_id);
    if (assigned.length === 0) return;
    const [creator] = await db.select({ name: users.name }).from(users).where(eq(users.id, ctx.user_id)).limit(1);
    for (const task of assigned) {
      const key = `${prefix}-${task.number}`;
      try {
        const notification = await createNotificationIfAllowed({
          org_id: ctx.org_id,
          user_id: task.assignee_id!,
          type: 'task_assigned',
          title: `${await noticeSenderName(ctx.org_id, { id: ctx.user_id, name: creator?.name }, task.assignee_id!)} assigned you ${key}`,
          body: task.title,
          link: `/tasks?task=${key}`,
          metadata: { task_id: task.id },
        }, { channel: 'tasks' });
        if (notification) await emitVisibleNotification(notification);
      } catch {
        // The people of the other tasks are still told.
        console.error('[human task_create] Failed to tell an assignee of a new task:');
      }
    }
  } catch {
    console.error('[human task_create] Failed to announce the new tasks:');
  }
}

export async function humanTaskCreate(args: HumanTaskCreateArgs, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:tasks');
  if (scopeError) return scopeError;
  const title = args.title?.trim();
  if (!title) return errorResult('task_create requires title');
  const priorityError = taskPriorityError(args.priority);
  if (priorityError) return errorResult(`task_create: ${priorityError}`);
  return withIdempotency('task_create', args, ctx, async () => {
    const projectResult = await resolveProjectForHumanTask(ctx, args);
    if (projectResult.error) return projectResult.error;
    const project = projectResult.project;
    if (!project) return errorResult('task_create: no project available');
    const refusal = await taskAddRefusal(ctx.org_id, ctx.user_id, project.id);
    if (refusal) return textResult({ error: `task_create: ${refusal.error}`, code: refusal.code }, true);

    const assigneeResult = await resolveActiveMember(ctx, {
      user_id: args.assignee_id,
      email: args.assignee_email,
      name: args.assignee_name,
      label: 'task_create assignee',
    });
    if (assigneeResult.error) return assigneeResult.error;
    if (assigneeResult.user && !(await resolveAssignableAssigneeId(assigneeResult.user.id, ctx.org_id, { visibleTo: ctx.user_id }))) {
      return textResult((await assigneeRefusal(assigneeResult.user.id, ctx.org_id, { visibleTo: ctx.user_id })).body, true);
    }

    const dueDate = parseOptionalDate(args.due_date, 'due_date');
    if (dueDate && 'content' in dueDate) return dueDate;
    const startDate = parseOptionalDate(args.start_date, 'start_date');
    if (startDate && 'content' in startDate) return startDate;

    const sourceMessageId = args.source_message_id?.trim() || null;
    if (sourceMessageId) {
      const messageError = await verifyReadableSourceMessage(ctx, sourceMessageId);
      if (messageError) return messageError;
    }

    let bundle;
    try {
      bundle = await createTaskBundle({
        orgId: ctx.org_id,
        projectId: project.id,
        projectPrefix: project.prefix ?? 'TASK',
        projectName: project.name,
        createdBy: ctx.user_id,
        title,
        description: args.description,
        priority: args.priority ?? 'p2',
        assigneeId: assigneeResult.user?.id ?? null,
        dueDate: dueDate as Date | null,
        startDate: startDate as Date | null,
        estimation: typeof args.estimation === 'string' && args.estimation.trim() ? args.estimation.trim() : null,
        sourceMessageId,
        subtasks: Array.isArray(args.subtasks) ? args.subtasks : null,
      });
    } catch (err) {
      if (err instanceof AssigneeRefusedError) return textResult(err.refusal.body, true);
      const msg = err instanceof Error ? err.message : String(err);
      return errorResult(msg);
    }
    await announceNewTasks(bundle.allTasks, project.prefix, ctx);
    const forSender = async ({ assignment_revision_id, ...task }: CreatedTaskSummary) => {
      if (!task.assignee_id) return task;
      const notice = await dispatchAssignment({
        taskId: task.id,
        orgId: ctx.org_id,
        assigneeUserId: task.assignee_id,
        assignedBy: ctx.user_id,
        persistedRevision: true,
        ...(assignment_revision_id ? { assignmentRevisionId: assignment_revision_id } : {}),
      });
      return { ...task, ...notice };
    };
    const task = await forSender(bundle.parent);
    const publicSubtasks = [];
    for (const subtask of bundle.subtasks) publicSubtasks.push(await forSender(subtask));
    return textResult({
      ...task,
      task_key: taskReference(project.prefix, task.number ?? null),
      project_name: project.name,
      assignee_name: assigneeResult.user?.name ?? null,
      assignee_email: assigneeResult.user?.email ?? null,
      subtasks: publicSubtasks,
    });
  });
}

export async function humanTaskUpdate(args: { task_id?: string; patch?: Record<string, unknown>; idempotency_key?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:tasks');
  if (scopeError) return scopeError;
  if (!args.task_id) return errorResult('task_update requires task_id');
  const taskId = args.task_id;
  return withIdempotency('task_update', args, ctx, async () => {
    const patch = args.patch ?? {};
    const updates: Record<string, unknown> = {};
    if (typeof patch.title === 'string') updates.title = patch.title;
    if (typeof patch.description === 'string') updates.description = patch.description;
    if (patch.status !== undefined) {
      if (!validTaskStatus(patch.status)) return errorResult('task_update requires valid status: backlog, todo, in_progress, in_review, done, or cancelled');
      updates.status = patch.status;
    }
    if (patch.priority !== undefined) {
      const priorityError = taskPriorityError(patch.priority);
      if (priorityError) return errorResult(`task_update: ${priorityError}`);
      if (patch.priority !== null) updates.priority = patch.priority;
    }
    if (typeof patch.assignee_id === 'string' || patch.assignee_id === null) {
      updates.assignee_id = typeof patch.assignee_id === 'string' ? patch.assignee_id.trim() : null;
    }
    if (Object.keys(updates).length === 0) return errorResult('task_update requires at least one supported patch field');
    if (!(await userCanSeeTask(ctx, taskId))) return errorResult('task_update: task not found');
    if (await inDeletedProject([taskId], ctx.org_id, ctx.user_id)) return errorResult(`task_update: ${PROJECT_DELETED.error}`);
    const [existingTask] = await db.select().from(tasks).where(and(eq(tasks.id, taskId), eq(tasks.org_id, ctx.org_id), eq(tasks.is_deleted, false))).limit(1);
    if (!existingTask) return errorResult('task_update: task not found');
    // Re-sending the current assignee is no change: it is neither checked
    // again nor written (a concurrent reassignment is not overwritten).
    if (updates.assignee_id !== undefined && updates.assignee_id === existingTask.assignee_id) delete updates.assignee_id;
    // A guest may assign only people who share a space with them; anyone else
    // reads like a non-member (lib/people-visibility.ts).
    if (typeof updates.assignee_id === 'string') {
      const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
      const [member] = await db
        .select({ id: orgMembers.id })
        .from(orgMembers)
        .where(and(eq(orgMembers.org_id, ctx.org_id), eq(orgMembers.user_id, updates.assignee_id), eq(orgMembers.is_active, true),
          personalWorkAllowedSql({ kind: 'seat', orgId: ctx.org_id, actor: ctx.user_id, userId: orgMembers.user_id }),
          personVisibleSql(viewer, orgMembers.user_id)))
        .limit(1);
      if (!member) {
        const { status, body } = await assigneeRefusal(updates.assignee_id, ctx.org_id, { visibleTo: ctx.user_id });
        return status === 403 ? textResult(body, true) : errorResult('task_update: assignee is not an active org member');
      }
    }
    // Nothing left to change (only the current assignee was re-sent): write
    // nothing, so updated_at never moves and no concurrent edit is undone.
    if (Object.keys(updates).length === 0) return textResult(await withoutHiddenParent(existingTask, ctx.org_id, ctx.user_id));
    const statusRequested = typeof updates.status === 'string';
    let resolvedStatusConfig: Awaited<ReturnType<typeof getProjectResolvedConfig>> | null = null;
    if (statusRequested) {
      resolvedStatusConfig = await getProjectResolvedConfig(existingTask.project_id);
      if (updates.status !== existingTask.status && !isValidTransition(existingTask.status, updates.status as string, resolvedStatusConfig)) {
        return errorResult(JSON.stringify({
          error: 'task_update: invalid status transition',
          code: 'INVALID_TRANSITION',
          current_status: existingTask.status,
          requested_status: updates.status,
          allowed_next_statuses: allowedNextStatuses(existingTask.status, resolvedStatusConfig),
        }));
      }
    }
    const assigneeRequested = 'assignee_id' in updates;
    let assigneeChanged = false;
    let statusChanged = false;
    let committedNextStatus: string | null = null;
    let previousStatus: string = existingTask.status;
    let previousAssigneeId: string | null = existingTask.assignee_id ?? null;
    let previousPriority: string = existingTask.priority;
    let previousTitle: string = existingTask.title;
    let previousDescription: string | null = existingTask.description ?? null;
    let nextAssignmentRevisionId: string | null = null;
    let nextTask: SpawnNextRecurringTaskResult | undefined;
    let wroteTaskUpdate = false;
    let assigneeRefused = false;
    let projectDeleted = false;
    const invalidTransitionPayload: { value: { current_status: string; requested_status: string; allowed_next_statuses: string[] } | null } = { value: null };
    let task: typeof tasks.$inferSelect | undefined;
    if (assigneeRequested || statusRequested) {
      const recurrenceAssigneeId = statusRequested && isRecurrenceTerminalStatus(updates.status) && existingTask.recurrence
        ? existingTask.assignee_id
        : null;
      const txResult = await runWithHeldAccounts(
        (fn) => db.transaction(fn),
        [ctx.user_id, typeof updates.assignee_id === 'string' ? updates.assignee_id : null, recurrenceAssigneeId],
        async (tx, held, needAccounts) => {
          const lockQuery = tx
            .select()
            .from(tasks)
            .where(and(eq(tasks.id, taskId), eq(tasks.org_id, ctx.org_id), eq(tasks.is_deleted, false)));
          const [locked] = typeof (lockQuery as { for?: unknown }).for === 'function'
            // The next repeating task waits for its project below, and whoever holds that may be adding a subtask here.
            ? await (lockQuery as { for: (mode: 'no key update') => Promise<Array<typeof tasks.$inferSelect>> }).for('no key update')
            : await lockQuery;
          if (!locked || locked.is_deleted) return { task: undefined, wrote: false };
          if (statusRequested && isRecurrenceTerminalStatus(updates.status) && locked.recurrence
            && !assigneeRequested && locked.assignee_id && !held.has(locked.assignee_id)) {
            needAccounts([locked.assignee_id]);
          }
          const open = (await tasksStillOpen(tx, ctx.org_id, ctx.user_id, [taskId])).get(taskId);
          if (!open) return { task: undefined, wrote: false };
          if (open.project_deleted) { projectDeleted = true; return { task: undefined, wrote: false }; }
        previousStatus = locked.status;
        previousAssigneeId = locked.assignee_id ?? null;
        previousPriority = locked.priority;
        previousTitle = locked.title;
        previousDescription = locked.description ?? null;
        if (statusRequested) {
          const requestedStatus = updates.status as string;
          if (requestedStatus === locked.status) {
            delete updates.status;
            statusChanged = false;
          } else if (resolvedStatusConfig && !isValidTransition(locked.status, requestedStatus, resolvedStatusConfig)) {
            invalidTransitionPayload.value = {
              current_status: locked.status,
              requested_status: requestedStatus,
              allowed_next_statuses: allowedNextStatuses(locked.status, resolvedStatusConfig),
            };
            return { task: undefined, wrote: false };
          } else {
            statusChanged = true;
            committedNextStatus = requestedStatus;
          }
        }
        if (assigneeRequested) {
          if (updates.assignee_id === locked.assignee_id) {
            // A concurrent writer already set this exact owner: drop assignee_id
            // so we preserve the live assignment revision and queued work.
            delete updates.assignee_id;
          } else {
            if (typeof updates.assignee_id === 'string') {
              const viewer = await peopleViewer(ctx.org_id, ctx.user_id, tx);
              const [member] = await tx
                .select({ id: orgMembers.id })
                .from(orgMembers)
                .where(and(eq(orgMembers.org_id, ctx.org_id), eq(orgMembers.user_id, updates.assignee_id), eq(orgMembers.is_active, true),
                  personalWorkAllowedSql({ kind: 'seat', orgId: ctx.org_id, actor: ctx.user_id, userId: orgMembers.user_id }),
                  personVisibleSql(viewer, orgMembers.user_id)))
                .limit(1);
              if (!member) {
                assigneeRefused = true;
                return { task: undefined, wrote: false };
              }
            }
            assigneeChanged = true;
            nextAssignmentRevisionId = globalThis.crypto.randomUUID();
            // Update ONLY the internal assignment revision keys on the live row's
            // JSONB metadata so concurrent custom-field edits committed between
            // read and write are never overwritten.
            updates.metadata = buildTaskAssignmentRevisionMetadataSql(nextAssignmentRevisionId);
          }
        }
        if (Object.keys(updates).length === 0) {
          return { task: locked, wrote: false };
        }
        const [updated] = await tx
          .update(tasks)
          .set(updates)
          .where(and(eq(tasks.id, taskId), eq(tasks.org_id, ctx.org_id), eq(tasks.is_deleted, false)))
          .returning();
        if (!updated) return { task: undefined, wrote: false };
        if (assigneeChanged && updated.assignee_id) {
          await clearAdditionalAssigneeForPrimary(tx, ctx.org_id, taskId, updated.assignee_id);
        }
        // Finishing a repeating task and making the next one: both, or neither.
        if (statusChanged) nextTask = await spawnNextRecurringTaskIfNeeded({ task: updated, nextStatus: committedNextStatus, actorUserId: ctx.user_id }, tx);
        await startTaskRules(tx, {
          orgId: ctx.org_id, actorUserId: ctx.user_id,
          changes: [
            ...(statusChanged && committedNextStatus ? [{ taskId, start: 'task.status_changed' as const, status: committedNextStatus }] : []),
            ...(assigneeChanged && updated.assignee_id ? [{ taskId, start: 'task.assigned' as const }] : []),
          ],
        });
        return { task: updated, wrote: true };
        },
      );
      task = txResult.task;
      wroteTaskUpdate = txResult.wrote;
    } else {
      const [updated] = await db
        .update(tasks)
        .set(updates)
        .where(and(eq(tasks.id, taskId), eq(tasks.org_id, ctx.org_id), eq(tasks.is_deleted, false)))
        .returning();
      task = updated;
      wroteTaskUpdate = Boolean(updated);
    }
    if (projectDeleted) return errorResult(`task_update: ${PROJECT_DELETED.error}`);
    if (assigneeRefused) {
      const { status, body } = await assigneeRefusal(updates.assignee_id, ctx.org_id, { visibleTo: ctx.user_id });
      return status === 403 ? textResult(body, true) : errorResult('task_update: assignee is not an active org member');
    }
    if (invalidTransitionPayload.value) {
      return errorResult(JSON.stringify({
        error: 'task_update: invalid status transition',
        code: 'INVALID_TRANSITION',
        ...invalidTransitionPayload.value,
      }));
    }
    if (!task) return errorResult('task_update: task not found');
    if (nextTask?.nextTaskId) {
      const { emitOrgTaskEvent } = await import('../../../../socket.js');
      emitOrgTaskEvent(ctx.org_id, 'task:created', { id: nextTask.nextTaskId, project_id: task.project_id });
    }
    if (!wroteTaskUpdate) return textResult(await withoutHiddenParent(task, ctx.org_id, ctx.user_id));
    const activityEntries: Array<{ action: string; field: string; old_value: string | null; new_value: string | null }> = [];
    if (statusChanged && committedNextStatus) {
      activityEntries.push({ action: 'status_changed', field: 'status', old_value: previousStatus, new_value: committedNextStatus });
    }
    if (typeof updates.priority === 'string' && updates.priority !== previousPriority) {
      activityEntries.push({ action: 'priority_changed', field: 'priority', old_value: previousPriority, new_value: updates.priority });
    }
    if (assigneeChanged) {
      activityEntries.push({ action: 'assigned', field: 'assignee_id', old_value: previousAssigneeId, new_value: (updates.assignee_id as string | null) ?? null });
    }
    if (typeof updates.title === 'string' && updates.title !== previousTitle) {
      activityEntries.push({ action: 'title_changed', field: 'title', old_value: previousTitle, new_value: updates.title });
    }
    if (typeof updates.description === 'string' && updates.description !== previousDescription) {
      activityEntries.push({ action: 'description_changed', field: 'description', old_value: previousDescription, new_value: updates.description });
    }
    let statusActivityId: string | null = null;
    if (activityEntries.length === 0) {
      await db.insert(taskActivity).values({ org_id: ctx.org_id, task_id: task.id, user_id: ctx.user_id, action: 'updated' });
    } else {
      const activityInsert = db.insert(taskActivity).values(activityEntries.map((entry) => ({
        org_id: ctx.org_id,
        task_id: task.id,
        user_id: ctx.user_id,
        action: entry.action,
        field: entry.field,
        old_value: entry.old_value,
        new_value: entry.new_value,
      })));
      const insertedRows = typeof (activityInsert as { returning?: unknown }).returning === 'function'
        ? await (activityInsert as { returning: (cols: unknown) => Promise<Array<{ id?: string; action?: string }>> }).returning({ id: taskActivity.id, action: taskActivity.action })
        : (await activityInsert, []);
      statusActivityId = insertedRows.find((row) => row?.action === 'status_changed')?.id ?? null;
    }
    // One event for the whole change; a new text has its own, below.
    const changedFields = activityEntries.map(({ field }) => field).filter((field) => field !== 'description');
    if (changedFields.length > 0) {
      const { emitOrgTaskEvent } = await import('../../../../socket.js');
      emitOrgTaskEvent(ctx.org_id, 'task:updated', { id: task.id, project_id: task.project_id, changed_fields: changedFields });
    }
    const notice = assigneeChanged && task.assignee_id
      ? await dispatchAssignment({
        taskId: task.id,
        orgId: ctx.org_id,
        assigneeUserId: task.assignee_id,
        assignedBy: ctx.user_id,
        ...(nextAssignmentRevisionId
          ? { assignmentRevisionId: nextAssignmentRevisionId, persistedRevision: true }
          : {}),
      })
      : {};
    if (!assigneeChanged && statusChanged && committedNextStatus) {
      await publishTaskChannelEventForAssignee({
        orgId: ctx.org_id,
        task,
        actorUserId: ctx.user_id,
        kind: 'task.status_changed',
        idempotencyKey: `activity:${statusActivityId ?? globalThis.crypto.randomUUID()}`,
        payload: { old_status: previousStatus, new_status: committedNextStatus },
      });
    }
    if (typeof updates.description === 'string') {
      const { emitOrgTaskEvent } = await import('../../../../socket.js');
      emitOrgTaskEvent(ctx.org_id, 'task:description_changed', { id: task.id, project_id: task.project_id });
    }
    return textResult({ ...(await withoutHiddenParent(task, ctx.org_id, ctx.user_id)), ...notice });
  });
}

export async function humanTaskTransition(args: { task_id?: string; status?: string; reason?: string; idempotency_key?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:tasks');
  if (scopeError) return scopeError;
  if (!args.task_id) return errorResult('task_transition requires task_id');
  if (!validTaskStatus(args.status)) return errorResult('task_transition requires valid status: backlog, todo, in_progress, in_review, done, or cancelled');
  const taskId = args.task_id;
  const status = args.status;
  return withIdempotency('task_transition', args, ctx, async () => {
    if (!(await userCanSeeTask(ctx, taskId))) return errorResult('task_transition: task not found');
    if (await inDeletedProject([taskId], ctx.org_id, ctx.user_id)) return errorResult(`task_transition: ${PROJECT_DELETED.error}`);
    const [existingTask] = await db
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.org_id, ctx.org_id), eq(tasks.is_deleted, false)))
      .limit(1);
    if (!existingTask) return errorResult('task_transition: task not found');
    if (existingTask.status === status) {
      return textResult({ ...(await withoutHiddenParent(existingTask, ctx.org_id, ctx.user_id)), unchanged: true, task_key: null });
    }
    const resolvedConfig = await getProjectResolvedConfig(existingTask.project_id);
    if (!isValidTransition(existingTask.status, status, resolvedConfig)) {
      return errorResult(JSON.stringify({
        error: 'task_transition: invalid status transition',
        code: 'INVALID_TRANSITION',
        current_status: existingTask.status,
        requested_status: status,
        allowed_next_statuses: allowedNextStatuses(existingTask.status, resolvedConfig),
      }));
    }
    type TransitionTxOutcome =
      | { kind: 'not_found' }
      | { kind: 'project_deleted' }
      | { kind: 'unchanged'; task: typeof tasks.$inferSelect }
      | { kind: 'invalid_transition'; current_status: string; allowed_next_statuses: string[] }
      | { kind: 'updated'; task: typeof tasks.$inferSelect; previousStatus: string };
    let nextTask: SpawnNextRecurringTaskResult | undefined;
    const recurrenceAssigneeId = isRecurrenceTerminalStatus(status) && existingTask.recurrence
      ? existingTask.assignee_id
      : null;
    const txOutcome: TransitionTxOutcome = await runWithHeldAccounts(
      (fn) => db.transaction(fn),
      [ctx.user_id, recurrenceAssigneeId],
      async (tx, held, needAccounts): Promise<TransitionTxOutcome> => {
        const lockQuery = tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, taskId), eq(tasks.org_id, ctx.org_id), eq(tasks.is_deleted, false)));
        const [locked] = typeof (lockQuery as { for?: unknown }).for === 'function'
          // As in task_update above.
          ? await (lockQuery as { for: (mode: 'no key update') => Promise<Array<typeof tasks.$inferSelect>> }).for('no key update')
          : await lockQuery;
        if (!locked || locked.is_deleted) return { kind: 'not_found' };
        if (isRecurrenceTerminalStatus(status) && locked.recurrence
          && locked.assignee_id && !held.has(locked.assignee_id)) {
          needAccounts([locked.assignee_id]);
        }
        const open = (await tasksStillOpen(tx, ctx.org_id, ctx.user_id, [taskId])).get(taskId);
        if (!open) return { kind: 'not_found' };
        if (open.project_deleted) return { kind: 'project_deleted' };
      if (locked.status === status) return { kind: 'unchanged', task: locked };
      if (!isValidTransition(locked.status, status, resolvedConfig)) {
        return {
          kind: 'invalid_transition',
          current_status: locked.status,
          allowed_next_statuses: allowedNextStatuses(locked.status, resolvedConfig),
        };
      }
      const [updated] = await tx
        .update(tasks)
        .set({ status })
        .where(and(eq(tasks.id, taskId), eq(tasks.org_id, ctx.org_id), eq(tasks.is_deleted, false)))
        .returning();
      if (!updated) return { kind: 'not_found' };
      // Finishing a repeating task and making the next one: both, or neither.
      nextTask = await spawnNextRecurringTaskIfNeeded({ task: updated, nextStatus: status, actorUserId: ctx.user_id }, tx);
      await startTaskRules(tx, {
        orgId: ctx.org_id, actorUserId: ctx.user_id, changes: [{ taskId, start: 'task.status_changed', status }],
      });
      return { kind: 'updated', task: updated, previousStatus: locked.status };
      },
    );
    if (txOutcome.kind === 'project_deleted') return errorResult(`task_transition: ${PROJECT_DELETED.error}`);
    if (txOutcome.kind === 'not_found') return errorResult('task_transition: task not found');
    if (txOutcome.kind === 'invalid_transition') {
      return errorResult(JSON.stringify({
        error: 'task_transition: invalid status transition',
        code: 'INVALID_TRANSITION',
        current_status: txOutcome.current_status,
        requested_status: status,
        allowed_next_statuses: txOutcome.allowed_next_statuses,
      }));
    }
    if (txOutcome.kind === 'unchanged') {
      return textResult({ ...(await withoutHiddenParent(txOutcome.task, ctx.org_id, ctx.user_id)), unchanged: true, task_key: null });
    }
    const task = txOutcome.task;
    if (nextTask?.nextTaskId) {
      const { emitOrgTaskEvent } = await import('../../../../socket.js');
      emitOrgTaskEvent(ctx.org_id, 'task:created', { id: nextTask.nextTaskId, project_id: task.project_id });
    }
    const previousStatus = txOutcome.previousStatus;
    const [project] = await db.select({ prefix: projects.prefix }).from(projects).where(eq(projects.id, task.project_id)).limit(1);
    const transitionActivityInsert = db.insert(taskActivity).values({
      org_id: ctx.org_id,
      task_id: task.id,
      user_id: ctx.user_id,
      action: 'status_changed',
      field: 'status',
      old_value: previousStatus,
      new_value: status,
    });
    const insertedTransitionActivity = typeof (transitionActivityInsert as { returning?: unknown }).returning === 'function'
      ? await (transitionActivityInsert as { returning: (cols: unknown) => Promise<Array<{ id?: string }>> }).returning({ id: taskActivity.id })
      : (await transitionActivityInsert, []);
    const transitionActivityId = insertedTransitionActivity[0]?.id ?? null;
    const { emitOrgTaskEvent } = await import('../../../../socket.js');
    emitOrgTaskEvent(ctx.org_id, 'task:updated', { id: task.id, project_id: task.project_id, changed_fields: ['status'] });
    await publishTaskChannelEventForAssignee({
      orgId: ctx.org_id,
      task,
      actorUserId: ctx.user_id,
      kind: 'task.status_changed',
      idempotencyKey: `activity:${transitionActivityId ?? globalThis.crypto.randomUUID()}`,
      projectPrefix: project?.prefix ?? null,
      payload: {
        old_status: previousStatus,
        new_status: status,
        reason: args.reason ?? null,
      },
    });
    return textResult({
      ...(await withoutHiddenParent(task, ctx.org_id, ctx.user_id)),
      task_key: taskReference(project?.prefix ?? null, task.number),
      transition: {
        from: previousStatus,
        to: status,
        reason: args.reason ?? null,
      },
    });
  });
}

export async function humanCommentOnTask(args: { task_id?: string; content?: string; idempotency_key?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:tasks');
  if (scopeError) return scopeError;
  if (!args.task_id) return errorResult('comment_on_task requires task_id');
  const taskId = args.task_id;
  const content = args.content?.trim();
  if (!content) return errorResult('comment_on_task requires content');
  if (isTaskCommentTooLong(content)) return errorResult(TASK_COMMENT_TOO_LONG_ERROR);
  return withIdempotency('comment_on_task', args, ctx, async () => {
    if (!(await userCanSeeTask(ctx, taskId))) return errorResult('comment_on_task: task not found');
    if (await inDeletedProject([taskId], ctx.org_id, ctx.user_id)) return errorResult(`comment_on_task: ${PROJECT_DELETED.error}`);
    const [task] = await db.select().from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.org_id, ctx.org_id), eq(tasks.is_deleted, false)))
      .limit(1);
    if (!task) return errorResult('comment_on_task: task not found');
    const comment = await db.transaction(async tx => {
      const [inserted] = await tx.insert(taskComments).values({
        org_id: ctx.org_id, task_id: taskId, user_id: ctx.user_id, content,
      }).returning();
      await enqueueNativeMentionPublication(tx, { orgId: ctx.org_id, userId: ctx.user_id },
        { kind: 'task_comment', id: inserted!.id }, content);
      return inserted;
    });
    await db.insert(taskActivity).values({ org_id: ctx.org_id, task_id: taskId, user_id: ctx.user_id, action: 'commented' });
    const { emitOrgTaskEvent } = await import('../../../../socket.js');
    emitOrgTaskEvent(ctx.org_id, 'task:updated', { id: taskId, project_id: task.project_id, changed_fields: ['comments'] });
    const mentionedAgentUserIds = await extractMentionedAgentUserIds({
      orgId: ctx.org_id,
      content,
      actorUserId: ctx.user_id,
    });
    const mentionDispatch = await publishTaskCommentMentionsForEmployees({
      orgId: ctx.org_id,
      task,
      commentId: comment!.id,
      content,
      mentionedUserIds: mentionedAgentUserIds,
      actorUserId: ctx.user_id,
      extraPayload: {
        commenter_id: ctx.user_id,
      },
    });
    await publishTaskChannelEventForAssignee({
      orgId: ctx.org_id,
      task,
      actorUserId: ctx.user_id,
      kind: 'task.commented',
      idempotencyKey: `comment:${comment!.id}`,
      skipEmployeeIds: mentionDispatch.publishedEmployeeIds,
      skipUserIds: mentionDispatch.publishedUserIds,
      payload: {
        comment_id: comment!.id,
        commenter_id: ctx.user_id,
        content,
      },
    });
    return textResult(comment);
  });
}

type ProjectProgressArgs = {
  project_id?: string;
  project_identifier?: string;
  project_name?: string;
};

export async function humanProjectProgress(args: ProjectProgressArgs, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:tasks');
  if (scopeError) return scopeError;
  const projectId = args.project_id?.trim();
  const projectIdentifier = args.project_identifier?.trim();
  const projectName = args.project_name?.trim();
  const identifier = projectIdentifier ? projectIdentifier.toLowerCase() : '';
  const prefixIdentifier = identifier.includes('-') ? identifier.split('-')[0] : identifier;
  const hasSpecificProject = Boolean(projectId || projectIdentifier || projectName);
  const projectWhere = projectId
    ? sql`p.id = ${projectId}`
    : projectIdentifier
      ? sql`(lower(p.prefix) = ${prefixIdentifier} OR lower(p.name) = ${identifier} OR p.id = ${projectIdentifier})`
      : projectName
        ? sql`lower(p.name) = ${projectName.toLowerCase()}`
        : sql`true`;
  const rows = await db.execute(sql`
    SELECT
      p.id,
      p.name,
      p.prefix,
      p.updated_at,
      t.status,
      count(t.id)::int AS count,
      count(t.id) FILTER (WHERE t.status = 'done' AND t.updated_at >= now() - interval '7 days')::int AS done_last_7_days
    FROM projects p
    LEFT JOIN tasks t ON t.project_id = p.id
      AND t.org_id = p.org_id
      AND t.is_deleted = false
      AND ${visibleTaskSql(ctx.user_id, taskAliasColumns('t'), ctx.org_id)}
    WHERE p.org_id = ${ctx.org_id}
      AND p.is_deleted = false
      AND ${hasSpecificProject ? visibleProjectSql(ctx.user_id, projectAliasColumns('p')) : visibleListedProjectSql(ctx.user_id, ctx.org_id, projectAliasColumns('p'))}
      AND ${projectWhere}
    GROUP BY p.id, p.name, p.prefix, p.updated_at, t.status
    ORDER BY p.updated_at DESC
    LIMIT ${hasSpecificProject ? 20 : 200}
  `);
  const summaries = new Map<string, {
    project: { id: string; name: string; prefix: string | null };
    status_counts: Record<string, number>;
    total_tasks: number;
    open_tasks: number;
    done_tasks: number;
    cancelled_tasks: number;
    completion_rate: number;
    recent_velocity: { done_last_7_days: number };
  }>();

  for (const row of ((rows as any).rows ?? []) as Array<Record<string, unknown>>) {
    const id = String(row.id);
    const summary = summaries.get(id) ?? {
      project: { id, name: String(row.name), prefix: row.prefix == null ? null : String(row.prefix) },
      status_counts: {},
      total_tasks: 0,
      open_tasks: 0,
      done_tasks: 0,
      cancelled_tasks: 0,
      completion_rate: 0,
      recent_velocity: { done_last_7_days: 0 },
    };
    const status = row.status == null ? null : String(row.status);
    const count = Number(row.count ?? 0);
    if (status && count > 0) {
      summary.status_counts[status] = count;
      summary.total_tasks += count;
      if (status === 'done') summary.done_tasks += count;
      else if (status === 'cancelled') summary.cancelled_tasks += count;
      else summary.open_tasks += count;
    }
    summary.recent_velocity.done_last_7_days += Number(row.done_last_7_days ?? 0);
    summaries.set(id, summary);
  }

  const result = Array.from(summaries.values()).map((summary) => ({
    ...summary,
    completion_rate: summary.total_tasks > 0 ? Number((summary.done_tasks / summary.total_tasks).toFixed(2)) : 0,
  }));

  if (hasSpecificProject && !result[0]) return errorResult('project_progress: project not found');
  const shown = hasSpecificProject ? result.slice(0, 1) : result;
  const updates = await latestProjectUpdateTexts({ orgId: ctx.org_id, userId: ctx.user_id }, shown.map(({ project }) => project.id));
  const withUpdates = shown.map((summary) => ({ ...summary, latest_update: updates.get(summary.project.id) ?? null }));
  return textResult(hasSpecificProject ? withUpdates[0]! : { projects: withUpdates });
}

/** Someone's personal agent leads a project only by its owner's choice, as on POST and PATCH /api/projects. */
async function personalLeadRefusal(ctx: HumanToolContext, tool: string, leadId: string | undefined): Promise<ToolResult | null> {
  const error = leadId ? await personalAccountRefusal(db, ctx.org_id, [leadId], ctx.user_id, 'project') : null;
  return error ? textResult({ error: `${tool}: ${error}`, code: 'FORBIDDEN' }, true) : null;
}

export async function humanProjectCreate(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:workspace'); if (scopeError) return scopeError;
  return withIdempotency('project_create', args, ctx, async () => {
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    const prefix = typeof args.prefix === 'string' ? args.prefix.trim().toUpperCase() : '';
    if (!name || !/^[A-Z0-9]{2,6}$/.test(prefix)) return errorResult('name and a unique 2-6 character alphanumeric prefix are required');
    // As on POST /api/projects: a guest cannot create a project, with or
    // without a lead. A new one is connected to nothing they can see
    // (lib/project-visibility.ts), and the prefix check would tell them which
    // prefixes other projects use.
    const refused = () => textResult({ error: "project_create: Guests can't create projects; ask a member", code: 'FORBIDDEN' }, true);
    if ((await peopleViewer(ctx.org_id, ctx.user_id)).guest) return refused();
    const leadResult = await resolveActiveMember(ctx, { user_id: args.lead_id, label: 'project_create lead' });
    if (leadResult.error) return leadResult.error;
    const personal = await personalLeadRefusal(ctx, 'project_create', leadResult.user?.id);
    if (personal) return personal;
    const [duplicate] = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.org_id, ctx.org_id), eq(projects.prefix, prefix))).limit(1);
    if (duplicate) return errorResult(`Project prefix ${prefix} is already in use`);
    const lead_id = leadResult.user?.id ?? null;
    const created = await db.transaction(async (tx) => {
      if (lead_id) {
        if (!(await holdNamedPeopleInTx(tx, ctx.org_id, [lead_id]))) return 'gone' as const;
        // Somebody who is made a guest at this moment does not start one and lead it.
        if ((await peopleViewer(ctx.org_id, ctx.user_id, tx)).guest) return 'refused' as const;
      }
      const [project] = await tx.insert(projects).values({ org_id: ctx.org_id, name, prefix, description: typeof args.description === 'string' ? args.description : null, color: typeof args.color === 'string' ? args.color : null, icon: typeof args.icon === 'string' ? args.icon : null, lead_id }).returning();
      return project!;
    });
    if (created === 'gone') return errorResult('project_create: the lead must be an active member of this workspace');
    if (created === 'refused') return refused();
    return textResult({ created: true, project: created, url: `/tasks?project=${created.id}` });
  });
}

/** A project row as the caller may see it: a guest is not shown the task counter, which counts hidden tasks too (task-visibility.ts). */
async function projectForViewer<T extends { task_counter: number }>(ctx: HumanToolContext, project: T): Promise<T | (Omit<T, 'task_counter'> & { task_counter: null })> {
  return (await peopleViewer(ctx.org_id, ctx.user_id)).guest ? { ...project, task_counter: null } : project;
}

export async function humanProjectUpdate(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:workspace'); if (scopeError) return scopeError;
  if (typeof args.project_id !== 'string') return errorResult('project_id is required');
  if (args.name !== undefined && !projectNameSchema.safeParse(args.name).success) return errorResult('name must be a non-empty string');
  return withIdempotency('project_update', args, ctx, async () => {
    if (!(await userCanSeeProject(ctx, args.project_id as string))) return errorResult('Project not found');
    // A guest changes nothing about a project, its lead included.
    if ((await peopleViewer(ctx.org_id, ctx.user_id)).guest) {
      return textResult({ error: `project_update: ${GUEST_PROJECT_EDIT_REFUSAL.error}`, code: GUEST_PROJECT_EDIT_REFUSAL.code }, true);
    }
    const updates: Record<string, unknown> = {};
    for (const field of ['name', 'description', 'color', 'icon'] as const) if (args[field] !== undefined) updates[field] = args[field];
    // Only an owner, an admin or the current lead may change who leads a
    // project (lib/project-lead.ts), as on PATCH /api/projects/:id: checked
    // before the new lead is looked up, and applied only while the lead is
    // still the one it was checked against. An unchanged lead is not written.
    let expectedLead: string | null | undefined;
    if (args.lead_id !== undefined) {
      const [current] = await db.select({ lead_id: projects.lead_id }).from(projects)
        .where(and(eq(projects.id, args.project_id as string), eq(projects.org_id, ctx.org_id))).limit(1);
      // A member id (trimmed) or null; a blank id means no lead, as the
      // member lookup reads it.
      if (args.lead_id !== null && typeof args.lead_id !== 'string') return errorResult('project_update: lead_id must be a member id or null');
      const requested = typeof args.lead_id === 'string' && args.lead_id.trim() ? args.lead_id.trim() : null;
      if (current && requested !== current.lead_id) {
        const refusal = await projectLeadChangeRefusal(ctx.org_id, ctx.user_id, current.lead_id);
        if (refusal) return textResult({ error: `project_update: ${refusal.error}`, code: refusal.code }, true);
        expectedLead = current.lead_id;
        if (requested === null) updates.lead_id = null;
        else {
          const leadResult = await resolveActiveMember(ctx, { user_id: requested, label: 'project_update lead' });
          if (leadResult.error) return leadResult.error;
          const personal = await personalLeadRefusal(ctx, 'project_update', leadResult.user?.id);
          if (personal) return personal;
          updates.lead_id = leadResult.user?.id ?? null;
        }
      }
    }
    if (Object.keys(updates).length === 0) {
      if (args.lead_id !== undefined) {
        const [unchanged] = await db.select().from(projects).where(and(eq(projects.id, args.project_id as string), eq(projects.org_id, ctx.org_id))).limit(1);
        if (unchanged) return textResult({ updated: false, project: await projectForViewer(ctx, unchanged), url: `/tasks?project=${unchanged.id}` });
      }
      return errorResult('At least one editable project field is required');
    }
    const updated = await db.transaction(async (tx) => {
      if (typeof updates.lead_id === 'string' && !(await holdNamedPeopleInTx(tx, ctx.org_id, [updates.lead_id]))) return 'gone' as const;
      const [row] = await tx.update(projects).set(updates).where(and(eq(projects.id, args.project_id as string), eq(projects.org_id, ctx.org_id),
        expectedLead !== undefined ? leadChangeWriteCondition(ctx.org_id, ctx.user_id, expectedLead) : undefined)).returning();
      return row;
    });
    if (updated === 'gone') return errorResult('project_update: the lead must be an active member of this workspace');
    if (!updated) {
      const refusal = expectedLead !== undefined ? await projectLeadChangeRefusal(ctx.org_id, ctx.user_id, expectedLead) : null;
      if (refusal) return textResult({ error: `project_update: ${refusal.error}`, code: refusal.code }, true);
      return textResult({ error: 'project_update: the project lead changed meanwhile; read the project and try again', code: 'CONFLICT' }, true);
    }
    return textResult({ updated: true, project: await projectForViewer(ctx, updated!), url: `/tasks?project=${updated!.id}` });
  });
}

export async function humanProjectArchive(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:workspace'); if (scopeError) return scopeError;
  if (typeof args.project_id !== 'string') return errorResult('project_id is required');
  return withIdempotency('project_archive', args, ctx, async () => {
    // Owner, admin or current lead only, never a guest, as REST (lib/project-lifecycle.ts), in the write itself.
    const [updated] = await db.update(projects).set({ is_archived: args.archived !== false }).where(and(eq(projects.id, args.project_id as string), eq(projects.org_id, ctx.org_id), eq(projects.is_deleted, false), visibleProjectSql(ctx.user_id), projectLifecycleWriteCondition(ctx.org_id, ctx.user_id))).returning();
    if (!updated) {
      const [visible] = await db.select({ lead_id: projects.lead_id }).from(projects).where(and(eq(projects.id, args.project_id as string), eq(projects.org_id, ctx.org_id), eq(projects.is_deleted, false), visibleProjectSql(ctx.user_id))).limit(1);
      const refusal = visible ? await projectLifecycleRefusal(ctx.org_id, ctx.user_id, visible.lead_id) : null;
      if (refusal) return textResult({ error: `project_archive: ${refusal.error}`, code: refusal.code }, true);
    }
    return updated ? textResult({ archived: updated.is_archived, project: await projectForViewer(ctx, updated), url: `/tasks?project=${updated.id}` }) : errorResult('Project not found');
  });
}

export async function humanTaskSavedViewList(args: { project_id?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:tasks'); if (scopeError) return scopeError;
  const rows = await db.select().from(savedViews).where(and(visibleSavedViewSql(ctx.user_id, ctx.org_id), args.project_id ? eq(savedViews.project_id, args.project_id) : sql`true`)).orderBy(desc(savedViews.updated_at)).limit(Math.min(Math.max(1, args.limit ?? 50), 100));
  return textResult(rows);
}

export async function humanTaskSavedViewCreate(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:tasks'); if (scopeError) return scopeError;
  return withIdempotency('task_saved_view_create', args, ctx, async () => {
    if (typeof args.name !== 'string' || !args.name.trim() || !args.config || typeof args.config !== 'object') return errorResult('name and config are required');
    // As REST: only an active owner or admin (from org_members) may share, and the
    // project and config may name only live projects the caller can see (lib/saved-view-visibility.ts).
    const canShare = args.is_shared === true && await canShareSavedViews(ctx.org_id, ctx.user_id);
    const writeError = await savedViewWriteError(ctx.user_id, ctx.org_id, { project_id: args.project_id, config: args.config, is_shared: args.is_shared }, canShare);
    if (writeError) return errorResult(writeError.error);
    const [created] = await db.insert(savedViews).values({ org_id: ctx.org_id, user_id: ctx.user_id, project_id: typeof args.project_id === 'string' ? args.project_id : null, name: args.name.trim(), config: args.config, is_shared: args.is_shared === true }).returning();
    return textResult({ created: true, saved_view: created });
  });
}

export const tasksTools: HumanToolDescriptor[] = [
  {
    name: 'list_my_tasks', order: 32, mode: 'read', modeOrder: 19,
    scope: 'read:tasks', scopeOrder: 15,
    handler: humanListMyTasks,
    schemaOrder: 39,
    schema: () => ({
      name: 'list_my_tasks',
      title: 'List My Deft Tasks',
      description: 'List tasks assigned to the connected human user. A long description is shortened and marked description_truncated; task_get returns all of it. Human personal-MCP read: scoped to the token owner and requires read:tasks.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: TASK_STATUSES, description: 'Optional task status filter.' },
          include_completed: { type: 'boolean', description: 'Include done and cancelled tasks. Defaults to false.' },
          filter: {
            type: 'object',
            properties: {
              status: { type: 'string', enum: TASK_STATUSES },
              project_id: { type: 'string' },
            },
            additionalProperties: false,
          },
          limit: { type: 'number', minimum: 1, maximum: 50 },
        },
      },
    }),
  },
  {
    name: 'task_get', order: 33, mode: 'read', modeOrder: 20,
    scope: 'read:tasks', scopeOrder: 16,
    handler: humanTaskGet,
    schemaOrder: 40,
    schema: () => ({
      name: 'task_get',
      title: 'Get Deft Task',
      description: 'Fetch one visible task by id, including project key, assignee, recent comments, and recent activity. Human personal-MCP read: requires read:tasks.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: { task_id: { type: 'string' } },
        required: ['task_id'],
      },
    }),
  },
  {
    name: 'task_query', order: 35, mode: 'read', modeOrder: 21,
    scope: 'read:tasks', scopeOrder: 17,
    handler: humanTaskQuery,
  },
  {
    name: 'task_saved_view_get', order: 36, mode: 'read', modeOrder: 22,
    scope: 'read:tasks', scopeOrder: 18,
    handler: humanTaskSavedViewGet,
    schemaOrder: 51,
    schema: () => ({
      name: 'task_saved_view_get',
      title: 'Get Deft Task Saved View',
      description: 'Read one personal or shared saved task view as query configuration. Saved layouts are read-only through MCP. Human personal-MCP read: requires read:tasks.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: { saved_view_id: { type: 'string' } },
        required: ['saved_view_id'],
      },
    }),
  },
  {
    name: 'project_list', order: 37, mode: 'read', modeOrder: 23,
    scope: 'read:workspace', scopeOrder: 19,
    handler: humanProjectList,
    schemaOrder: 41,
    schema: () => ({
      name: 'project_list',
      title: 'List Deft Projects',
      description: 'List active projects in the connected user workspace. Human personal-MCP read: requires read:workspace.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          include_archived: { type: 'boolean' },
          limit: { type: 'number', minimum: 1, maximum: 100 },
        },
      },
    }),
  },
  {
    name: 'resolve_project', order: 38, mode: 'read', modeOrder: 24,
    scope: 'read:workspace', scopeOrder: 20,
    handler: humanResolveProject,
    schemaOrder: 42,
    schema: () => ({
      name: 'resolve_project',
      title: 'Resolve Deft Project',
      description: 'Resolve a human project name, prefix, or task key fragment to a Deft project id before creating tasks. Returns resolved/ambiguous/not_found plus candidates and confidence. Use this when a user says a project name in natural language. Human personal-MCP read: requires read:workspace.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Project name, prefix, or task key fragment such as Marketing Launch, MKT, or MKT-18.' },
          limit: { type: 'integer', minimum: 1, maximum: 20 },
        },
        required: ['query'],
      },
    }),
  },
  {
    name: 'project_get', order: 39, mode: 'read', modeOrder: 25,
    scope: 'read:workspace', scopeOrder: 21,
    handler: humanProjectGet,
    schemaOrder: 43,
    schema: () => ({
      name: 'project_get',
      title: 'Get Deft Project',
      description: 'Fetch one project by id, including task counts and linked visible spaces. Human personal-MCP read: requires read:workspace.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: { project_id: { type: 'string' } },
        required: ['project_id'],
      },
    }),
  },
  {
    name: 'task_create', order: 43, mode: 'write', modeOrder: 11,
    scope: 'write:tasks', scopeOrder: 35,
    handler: humanTaskCreate,
  },
  {
    name: 'task_update', order: 44, mode: 'write', modeOrder: 12,
    scope: 'write:tasks', scopeOrder: 36,
    handler: humanTaskUpdate,
  },
  {
    name: 'task_bulk_update', order: 45, mode: 'write', modeOrder: 13,
    scope: 'write:tasks', scopeOrder: 37,
    handler: humanTaskBulkUpdate,
    schemaOrder: 52,
    schema: () => ({
      name: 'task_bulk_update',
      title: 'Bulk Update Deft Tasks',
      description: 'Update up to 50 visible tasks atomically with the same canonical fields used by the task table. Reuse idempotency_key only for the same intent. Human personal-MCP write: requires write:tasks.',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          task_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50 },
          updates: {
            type: 'object',
            properties: {
              status: { type: 'string', enum: ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled'] },
              priority: { type: 'string', enum: ['p0', 'p1', 'p2', 'p3'] },
              assignee_id: { type: ['string', 'null'] },
              due_date: { type: ['string', 'null'] },
              start_date: { type: ['string', 'null'] },
              estimation: { type: ['string', 'null'] },
              add_label_ids: { type: 'array', items: { type: 'string' }, maxItems: 50 },
              remove_label_ids: { type: 'array', items: { type: 'string' }, maxItems: 50 },
            },
            additionalProperties: false,
          },
          idempotency_key: { type: 'string', description: personalRetryKey },
        },
        required: ['task_ids', 'updates'],
      },
    }),
  },
  {
    name: 'task_transition', order: 46, mode: 'write', modeOrder: 14,
    scope: 'write:tasks', scopeOrder: 38,
    handler: humanTaskTransition,
    schemaOrder: 53,
    schema: () => ({
      name: 'task_transition',
      title: 'Transition Deft Task',
      description: 'Change one visible task status as the connected human user. Prefer this over task_update for status-only changes. Reuse idempotency_key only for the same intent. Human personal-MCP write: requires write:tasks.',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          status: { type: 'string', enum: ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled'] },
          reason: { type: 'string' },
          idempotency_key: { type: 'string', description: personalRetryKey },
        },
        required: ['task_id', 'status'],
      },
    }),
  },
  {
    name: 'comment_on_task', order: 47, mode: 'write', modeOrder: 15,
    scope: 'write:tasks', scopeOrder: 39,
    handler: humanCommentOnTask,
    schemaOrder: 54,
    schema: () => ({
      name: 'comment_on_task',
      title: 'Comment On Deft Task',
      description: 'Add a comment to a visible task as the connected human user. Reuse idempotency_key only for the same intent. Human personal-MCP write: requires write:tasks.',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          content: { type: 'string' },
          idempotency_key: { type: 'string', description: personalRetryKey },
        },
        required: ['task_id', 'content'],
      },
    }),
  },
  {
    name: 'project_progress', order: 57, mode: 'read', modeOrder: 38,
    scope: 'read:tasks', scopeOrder: 28,
    handler: humanProjectProgress,
  },
  {
    name: 'project_create', order: 98, mode: 'write', modeOrder: 35,
    scope: 'write:workspace', scopeOrder: 75,
    handler: humanProjectCreate,
    schemaOrder: 27,
    schema: () => write('project_create', 'Create Deft Project', 'Create a project with fixed Deft workflow defaults.', { name: { type: 'string' }, prefix: { type: 'string', minLength: 2, maxLength: 6 }, description: { type: 'string' }, color: { type: 'string' }, icon: { type: 'string' }, lead_id: id('Optional member user id') }, ['name', 'prefix']),
  },
  {
    name: 'project_update', order: 99, mode: 'write', modeOrder: 36,
    scope: 'write:workspace', scopeOrder: 76,
    handler: humanProjectUpdate,
    schemaOrder: 28,
    schema: () => write('project_update', 'Update Deft Project', 'Update editable fields on an active project. Prefixes remain immutable.', { project_id: id('Project id'), name: { type: 'string' }, description: { type: ['string', 'null'] }, color: { type: ['string', 'null'] }, icon: { type: ['string', 'null'] }, lead_id: { type: ['string', 'null'] } }, ['project_id']),
  },
  {
    name: 'project_archive', order: 100, mode: 'write', modeOrder: 37,
    scope: 'write:workspace', scopeOrder: 77,
    handler: humanProjectArchive,
    schemaOrder: 29,
    schema: () => write('project_archive', 'Archive Or Restore Deft Project', 'Archive or unarchive a project without deleting its task history.', { project_id: id('Project id'), archived: { type: 'boolean', description: 'Defaults to true.' } }, ['project_id']),
  },
  {
    name: 'task_saved_view_list', order: 101, mode: 'read', modeOrder: 59,
    scope: 'read:tasks', scopeOrder: 78,
    handler: humanTaskSavedViewList,
    schemaOrder: 30,
    schema: () => read('task_saved_view_list', 'List Deft Task Saved Views', 'List personal and shared task views available to the connected user.', { project_id: id('Optional project id'), limit: limit() }),
  },
  {
    name: 'task_saved_view_create', order: 102, mode: 'write', modeOrder: 38,
    scope: 'write:tasks', scopeOrder: 79,
    handler: humanTaskSavedViewCreate,
    schemaOrder: 31,
    schema: () => write('task_saved_view_create', 'Create Deft Task Saved View', 'Save task filters, sorting, grouping, and columns as a personal view. Admins may share it.', { name: { type: 'string' }, project_id: id('Optional project id'), config: { type: 'object', additionalProperties: true }, is_shared: { type: 'boolean' } }, ['name', 'config']),
  },
];
