import { personalEmployeeSql } from '../lib/agent-personal-program.js';
import { ADDED_AN_ASSIGNEE, REMOVED_AN_ASSIGNEE, personalWorkAllowedSql } from '../lib/agent-personal-work.js';
import {createNativeTask} from '../lib/native-task-create.js';
import { Hono } from 'hono';
import { type PlacedTask, isTaskCommentTooLong, stripNativeMentionAtoms, NativeMentionLimitError, TASK_COMMENT_TOO_LONG_ERROR } from '@deft/shared';
import { enqueueNativeMentionPublication, enqueueSavedNativeMentionPublication, nativeMentionReaches, nativeMentionsEnabled } from '../lib/native-mentions.js';
import { z } from 'zod';
import { postgresTextSchema } from '../lib/input-text.js';
import { eq, and, desc, asc, sql, inArray, ilike, lt, or, isNull, getTableColumns, type SQL } from 'drizzle-orm';
import { loadMessageForMember, readableSpaceSql } from '../lib/space-membership.js';
import { db } from '../lib/db.js';
import { avatarColumn, avatarInRows, withAvatars } from '../lib/avatar-address.js';
import { reviewableApprovalCountsByEmployee } from '../lib/pending-approval-audience.js';
import { nativeCreate, nativeCreateKey, nativeCreateRequestHash, NativeCreateError } from '../lib/native-create.js';
import { canActorInvokeEmployee } from '../lib/agent-access-policy.js';
import { accessHints, agentAccessLine, agentAccessNotice, mentionNotice, personalAgentLine, taskDispatchNotice, type TaskDispatchNotice } from '../lib/agent-access-hint.js';
import { PERSONAL_AGENT_REFUSAL } from '../lib/agent-management.js';
import { notifications, projects, tasks, taskComments, taskActivity, taskLabels, labels, users, messages, taskRelationships, files, taskAttachments, savedViews, taskWatchers, taskAssignees, taskReactions, wikiPages, wikiCitations, orgMembers, agentEmployees, agentActions, agentChannelDeliveryAttempts, agentChannelEvents, agentCooperativeLog, spaces } from '@deft/db/schema';
import { getIO, emitToUser, emitOrgTaskEvent } from '../socket.js';
import { enqueue, QUEUE_NAMES } from '../lib/queues.js';
import { canChangeTaskAudience, canDeleteTask, taskAudienceChanged } from '../lib/task-permissions.js';
import type { CoreDatabaseTransaction } from '../lib/database-transaction.js';
import { taskAliasColumns, taskRestrictionMetadata, toldTaskActivitySql, toldTaskActivityValueSql, topLevelTaskForSql, visibleTaskCondition, visibleTaskSql } from '../lib/task-visibility.js';
import { fullWorkspaceViewSql } from '../lib/people-visibility-sql.js';
import { visibleProjectSql } from '../lib/project-visibility.js';
import { taskAddRefusal } from '../lib/resolve-project-target.js';
import { canShareSavedViews, savedViewWriteError, visibleSavedViewSql } from '../lib/saved-view-visibility.js';
import { assignedToUserSql, listedTaskSql, liveProjectSql } from '../lib/my-tasks.js';
import { taskKeyMatch, taskKeyParts } from '../lib/task-key.js';
import { labelNamedSql, labelToAddSql } from '../lib/guest-names.js';
import { agentForGuest } from '../lib/agent-diagnostics.js';
import { noticeSenderName, peopleViewer, personVisibleSql } from '../lib/people-visibility.js';
import { conversationText } from '../lib/conversation-text.js';
import { nameOrderSql } from '../lib/name-order.js';
import { plainMentionIds } from '../lib/plain-mentions.js';
import { withoutHiddenParent, withoutHiddenParents } from '../lib/task-parent-projection.js';
import { assertValidTaskParent, holdAccountsForTaskParent, holdAndValidateTaskParentForCreate, lockTaskParentHierarchy, normalizeTaskParentId, TaskParentNotFoundError } from '../lib/task-parent.js';
import { parseTaskListQuery, taskListIdsSql } from '../lib/task-list-query.js';
import { personListRefusal } from '../lib/team-workload.js';
import { visibleWikiPageCondition } from '../lib/wiki-visibility.js';
import { canWriteMemoryScope, GUEST_ORG_MEMORY_CODE, GUEST_ORG_MEMORY_ERROR } from '../lib/guest-org-memory.js';
import { allowedNextStatuses, isValidTransition } from '../lib/task-status-machine.js';
import { getProjectResolvedConfig } from '../lib/project-resolved-config.js';
import { addTaskLink, detectBlocksCycle } from '../lib/task-dependency.js';
import {
  dispatchAgentEmployeeTask,
  extractMentionedAgentUserIds,
  publishTaskChannelEventForAssignee,
  publishTaskCommentMentionsForEmployees,
} from '../lib/dispatch-agent-task.js';
import {
  mergeTaskMetadataPreservingAssignmentRevision,
  persistTaskDispatchNoticeIfCurrent,
  readTaskDispatchNotice,
  stripReservedAssignmentRevisionKey,
  withTaskAssignmentRevision,
  withoutTaskAssignmentMetadata,
} from '../lib/task-assignment-revision.js';
import { holdAccount, runWithHeldAccounts, tasksStillOpen } from '../lib/task-held.js';
import { inDeletedProject, PROJECT_DELETED, ProjectDeletedError, taskLinkRefusal } from '../lib/deleted-project.js';
import { localFileStore } from '../lib/file-store.js';
import { removeTaskAttachment, taskAttachmentRemovalCheck } from '../lib/task-attachments.js';
import { reserveNextTaskNumber } from '../lib/task-numbering.js';
import { lockTaskPlaceAfter, newTaskPlaceSql, visibleMovedPlaces, writeMovedPlaces } from '../lib/task-place.js';
import { assigneeRefusal, AssigneeRefusedError, resolveAssignableAssigneeId } from '../lib/resolve-assignee.js';
import { createNotificationIfAllowed } from '../lib/notification-policy.js';
import { resolveAttentionBySource } from '../lib/attention.js';
import { toPlainText } from '../lib/plain-text.js';
import { storedMessagePreview } from '../lib/preview-cut.js';
import { emitVisibleNotification } from '../lib/notification-delivery.js';
import {
  decodeTaskTableCursor,
  encodeTaskTableCursor,
  parseTaskTableQuery,
} from '../lib/task-table-query.js';
import { tableDays, tableFilterConditions, tableOrderBy, tableOrderExpression, tableOrderKeys, type TableDays, type TableOrderKey } from '../lib/task-table-sql.js';
import { csvFileResponse, exportTasksCsv, TASK_EXPORT_RETRY_SECONDS, TaskExportError } from '../lib/task-csv-export.js';
import { bulkUpdateTasks, BulkTaskUpdateError, orderedBulkTaskUpdateSchema } from '../lib/task-bulk-update.js';
import { taskPrioritySchema, taskStatusSchema } from '../lib/task-priority.js';
import { changeOrderSchema, orderedThings, taskChangeOrder, withoutThings } from '../lib/task-change-order.js';
import { alreadyHeldFields, expectedFitsChange, expectedTaskValuesSchema, heldThings, unexpectedTaskValues } from '../lib/task-expected.js';
import { isRecurrenceTerminalStatus, restrictionForCopy, spawnNextRecurringTaskIfNeeded, type SpawnNextRecurringTaskResult } from '../lib/task-recurrence-service.js';
import { emitCurrentMessageToSpaceViewers } from '../lib/agent-message-run-details.js';
import { enqueueTaskStatusEffects, releaseTaskStatusEffects, writeTaskStatusLines } from '../lib/task-status-effects.js';
import { newTaskChanges, releaseTaskRules, startTaskRules, type TaskRuleChange } from '../lib/task-rules.js';
import { reconcileAgentChannelRuntimeAttempt } from '../lib/agent-channel-reconciliation.js';
import { readableRecordIds } from '../lib/agent-activity.js';
import { signOffMarkSql, textVersionSql } from '../lib/task-sign-off-sql.js';
import { blockersOfTasks, tellLinkChanged } from '../lib/task-blockers.js';
import { signOffsIfOpen } from '../lib/task-sign-offs.js';
import { taskTimeIfOpen } from '../lib/task-time.js';
import { additionalAssigneesByTask, hydrateTaskListAvatars, listTaskAssignees, withAdditionalAssignees } from '../lib/task-additional-assignees.js';

export const taskRoutes = new Hono();

/** What a change of a task answers: its row, the version of the text in it, and the mark of its sign-off now. */
const CHANGED_TASK = { ...getTableColumns(tasks), text_version: textVersionSql, sign_off: signOffMarkSql };

// Whatever a request would change about a task, nothing changes in a deleted
// project. Names that share the place of a task's id ("bulk", "labels") are
// the id of no task and go on. The pattern also matches `/:id` itself.
taskRoutes.on(['POST', 'PUT', 'PATCH', 'DELETE'], '/:id/*', async (c, next) => {
  const user = c.get('user');
  const taskId = c.req.param('id');
  if (user && taskId && await inDeletedProject([taskId], user.org_id, user.id)) return c.json(PROJECT_DELETED, 409);
  return next();
});

const createTaskSchema = z.object({
  title: postgresTextSchema.min(1),
  description: postgresTextSchema.nullable().optional(),
  status: taskStatusSchema.nullable().optional(),
  priority: taskPrioritySchema.nullable().optional(),
  assignee_id: z.string().nullable().optional(),
  due_date: z.string().nullable().optional(),
  sort_order: z.number().nullable().optional(),
  source_message_id: z.string().nullable().optional(),
  parent_task_id: z.string().nullable().optional(),
  // Task 4.11 — free-form skill-defined custom fields keyed by field id.
  metadata: z.record(z.string(), z.any()).nullable().optional(),
});

// Schema for root POST /api/tasks — project_id comes from the body instead of
// the path param.
const createTaskWithProjectSchema = createTaskSchema.extend({
  project_id: z.string().uuid({ message: 'project_id must be a valid UUID' }),
});

const updateTaskSchema = z.object({
  expected_updated_at: z.string().min(1).optional(),
  /** The change is written only while each of these fields holds one of its values, or the new one (lib/task-expected.ts). */
  expected: expectedTaskValuesSchema.optional(),
  /** Of two changes of a field made in one browser the later one counts, in whatever order they arrive (lib/task-change-order.ts). */
  order: changeOrderSchema.optional(),
  title: postgresTextSchema.min(1).optional(),
  description: postgresTextSchema.optional(),
  status: z.string().optional(),
  priority: taskPrioritySchema.optional(),
  assignee_id: z.string().nullable().optional(),
  due_date: z.string().nullable().optional(),
  start_date: z.string().nullable().optional(),
  estimation: z.string().nullable().optional(),
  label_ids: z.array(z.string().uuid()).optional(),
  sort_order: z.number().optional(),
  /** Puts the task right after this one in its column, also where the two there share a place (lib/task-place.ts). */
  after_task_id: z.string().min(1).optional(),
  // Task 0.6 — project_id intentionally omitted. Tasks cannot be moved across
  // projects via PATCH because cross-references (PREFIX-N) in chat messages,
  // comments, wiki citations, etc. would silently break. The handler also has
  // an explicit 400 PROJECT_CHANGE_UNSUPPORTED branch as belt-and-suspenders
  // in case the field bypasses Zod (e.g. passthrough elsewhere).
  parent_task_id: z.string().nullable().optional(),
  recurrence: z.enum(['daily', 'weekly', 'biweekly', 'monthly']).nullable().optional(),
  // Task 4.11 — partial-update of skill-defined custom fields.
  metadata: z.record(z.string(), z.any()).nullable().optional(),
});

const bulkTaskIdsSchema = z.array(z.string().min(1)).min(1).max(50);
const bulkTaskDeleteSchema = z.object({ task_ids: bulkTaskIdsSchema });

// `actorId`: the person assigning. A guest may assign only people who share
// a space with them; anyone else is refused like an unknown id
// (lib/people-visibility.ts).
async function validateAssignableAssigneeId(assigneeId: unknown, orgId: string, actorId: string): Promise<string | null | undefined> {
  if (assigneeId === undefined) return undefined;
  if (assigneeId === null || assigneeId === '') return null;
  if (typeof assigneeId !== 'string' || assigneeId.trim().length === 0) return null;
  const trimmed = assigneeId.trim();
  const resolved = await resolveAssignableAssigneeId(trimmed, orgId, { visibleTo: actorId });
  return resolved ? resolved.id : undefined;
}

const createDependencySchema = z.object({
  target_task_id: z.string().min(1),
  type: z.enum(['blocks', 'blocked_by', 'relates_to', 'duplicates']),
});

const createCommentSchema = z.object({
  content: postgresTextSchema.min(1),
});

const createLabelSchema = z.object({
  name: z.string().min(1),
  color: z.string().min(1),
});

const addLabelSchema = z.object({
  label_id: z.string().min(1),
});

// Helper: get labels for a set of task IDs
async function getLabelsForTasks(taskIds: string[]) {
  if (taskIds.length === 0) return new Map<string, { id: string; name: string; color: string }[]>();

  const rows = await db.select({
    task_id: taskLabels.task_id,
    label_id: labels.id,
    label_name: labels.name,
    label_color: labels.color,
  })
    .from(taskLabels)
    .innerJoin(labels, eq(taskLabels.label_id, labels.id))
    .where(inArray(taskLabels.task_id, taskIds))
    .orderBy(taskLabels.task_id, sql`lower(${nameOrderSql(labels.name)})`, labels.id);

  const result = new Map<string, { id: string; name: string; color: string }[]>();
  for (const row of rows) {
    if (!result.has(row.task_id)) {
      result.set(row.task_id, []);
    }
    result.get(row.task_id)!.push({
      id: row.label_id,
      name: row.label_name,
      color: row.label_color,
    });
  }

  return result;
}

/** A deleted task is not found, except by a delete asked a second time (`deletedToo`), which gets the same answer. */
async function getVisibleTaskWithProject(taskId: string, orgId: string, userId: string, deletedToo = false) {
  const [found] = await db.select({
    task: {
      id: tasks.id,
      org_id: tasks.org_id,
      project_id: tasks.project_id,
      number: tasks.number,
      title: tasks.title,
      description: tasks.description,
      status: tasks.status,
      priority: tasks.priority,
      assignee_id: tasks.assignee_id,
      created_by: tasks.created_by,
      due_date: tasks.due_date,
      start_date: tasks.start_date,
      estimation: tasks.estimation,
      is_template: tasks.is_template,
      recurrence: tasks.recurrence,
      recurrence_source_id: tasks.recurrence_source_id,
      sort_order: tasks.sort_order,
      source_message_id: tasks.source_message_id,
      parent_task_id: tasks.parent_task_id,
      is_deleted: tasks.is_deleted,
      metadata: tasks.metadata,
      created_at: tasks.created_at,
      updated_at: tasks.updated_at,
    },
    project: { prefix: projects.prefix, name: projects.name },
  })
    .from(tasks)
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .where(
      and(
        eq(tasks.id, taskId),
        eq(tasks.org_id, orgId),
        deletedToo ? undefined : eq(tasks.is_deleted, false),
        visibleTaskCondition(userId),
      )
    )
    .limit(1);
  return found ?? null;
}

async function getVisibleTaskForOrg(taskId: string, orgId: string, userId: string, deletedToo = false) {
  return (await getVisibleTaskWithProject(taskId, orgId, userId, deletedToo))?.task ?? null;
}

/**
 * Task 6.4 — the people the plain `@name` mentions in a free-form HTML/text
 * payload mean, never the author. A name tells someone only when it can mean
 * one person (lib/plain-mentions.ts), and a guest's only someone the guest
 * can see (lib/people-visibility.ts): a person they can't is no candidate.
 */
async function resolveMentions(content: string | null | undefined, orgId: string, authorId: string): Promise<string[]> {
  if (!content) return [];
  // Tags out first, then the markup TipTap wraps the text in.
  const plain = toPlainText(stripNativeMentionAtoms(conversationText(content)));
  if (!plain.includes('@')) return [];
  const viewer = await peopleViewer(orgId, authorId);
  const members = await db.select({
    id: users.id,
    name: users.name,
    email: users.email,
  })
    .from(users)
    .innerJoin(orgMembers, and(
      eq(orgMembers.user_id, users.id),
      eq(orgMembers.org_id, orgId),
      eq(orgMembers.is_active, true),
    ))
    .where(personVisibleSql(viewer, users.id));
  return plainMentionIds(plain, members).filter((id) => id !== authorId);
}

/** One id for one notice of a comment, so that a comment sent again adds only the notices that are not there yet. */
const commentNoticeId = (commentId: string, whom: string) => nativeCreateRequestHash(['task_comment_notice', commentId, whom]);

/**
 * Task 6.4 — create `mention` notifications for each resolved user + emit the
 * socket event so their notification panel updates live. Silently no-ops when
 * there are no mentions. Answers who is named, and who of them was told.
 */
async function dispatchMentionNotifications(params: {
  content: string | null | undefined;
  taskId: string;
  orgId: string;
  authorId: string;
  authorName: string | null;
  taskPrefix: string;
  taskNumber: number;
  surface: 'description' | 'comment';
  /** The comment that is told about: each person is told of it once. */
  commentId?: string;
  /** Whom a name picked from the list tells already. */
  toldAlready?: (userId: string) => Promise<boolean>;
}): Promise<{ named: string[]; told: string[] }> {
  const { content, taskId, orgId, authorId, authorName, taskPrefix, taskNumber, surface, commentId } = params;
  const mentionedIds = await resolveMentions(content, orgId, authorId);
  const told: string[] = [];
  if (mentionedIds.length === 0) return { named: [], told };

  const taskRef = `${taskPrefix}-${taskNumber}`;
  const link = `/tasks?task=${taskRef}`;
  const snippet = storedMessagePreview(content ?? '') || null;

  for (const userId of mentionedIds) {
    try {
      // The notice quotes the task: only someone who may see the task gets it
      // (a restricted task names its people: lib/task-visibility.ts).
      const [seen] = await db.select({ id: tasks.id }).from(tasks)
        .where(and(eq(tasks.id, taskId), eq(tasks.org_id, orgId), visibleTaskSql(userId))).limit(1);
      if (!seen || await params.toldAlready?.(userId)) continue;
      const notification = await createNotificationIfAllowed({
        ...(commentId ? { id: commentNoticeId(commentId, `mention:${userId}`) } : {}),
        org_id: orgId,
        user_id: userId,
        type: 'mention',
        title: `${await noticeSenderName(orgId, { id: authorId, name: authorName }, userId)} mentioned you ${surface === 'comment' ? 'in a comment on' : 'in'} ${taskRef}`,
        body: snippet,
        link,
        metadata: { task_id: taskId, surface },
      }, { channel: 'tasks', isMention: true, onConflictDoNothing: true });
      if (notification) {
        told.push(userId);
        await emitVisibleNotification(notification);
      } else if (commentId) {
        // Told when the comment was sent the first time.
        const [before] = await db.select({ id: notifications.id }).from(notifications).where(eq(notifications.id, commentNoticeId(commentId, `mention:${userId}`))).limit(1);
        if (before) told.push(userId);
      }
    } catch (err) {
      console.error('Failed to create mention notification:');
    }
  }
  return { named: mentionedIds, told };
}

/**
 * Task 2.7 — detect cycles in the `blocks` dependency graph.
 *
 * Edges are stored exclusively as type=`blocks` (the POST handler normalizes
 * `blocked_by` by flipping direction). To determine whether inserting a new
 * edge `fromId -> toId` would create a cycle, we BFS forward through `blocks`
 * edges starting at `toId`; if the traversal reaches `fromId`, a cycle exists.
 *
 * Scope is restricted to `blocks` edges — `relates_to` and `duplicates` are
 * semantic pointers, not orderings, and cannot form cycles. Org isolation is
 * enforced by joining source_task -> tasks and filtering on tasks.org_id.
 *
 * Safety cap: traversal aborts after visiting 1000 nodes.
 */
// Cycle detector for task dependency graphs lives in
// apps/api/src/lib/task-dependency.ts (shared with the agent add_dependency
// tool). Imported at top of file.

// GET /api/tasks/my — my tasks across all projects (?without=description, ?ids=a,b: lib/task-list-query.ts), or with
// ?person= the tasks of someone on the Team card that this owner or admin may see (lib/team-workload.ts)
taskRoutes.get('/my', async (c) => {
  try {
    const user = c.get('user');
    const query = parseTaskListQuery(c.req.query());
    if (!query) return c.json({ error: 'Invalid task ids', code: 'VALIDATION_ERROR' }, 400);
    const person = c.req.query('person');
    const refusal = person === undefined ? null : await personListRefusal(user, person);
    if (refusal) return c.json(refusal.body, refusal.status);

    const result = await db.select({
      id: tasks.id,
      number: tasks.number,
      title: tasks.title,
      ...(query.descriptions ? { description: tasks.description } : {}),
      status: tasks.status,
      priority: tasks.priority,
      assignee_id: tasks.assignee_id,
      created_by: tasks.created_by,
      due_date: tasks.due_date,
      start_date: tasks.start_date,
      estimation: tasks.estimation,
      recurrence: tasks.recurrence,
      sort_order: tasks.sort_order,
      project_id: tasks.project_id,
      source_message_id: tasks.source_message_id,
      parent_task_id: tasks.parent_task_id,
      metadata: tasks.metadata,
      is_deleted: tasks.is_deleted,
      created_at: tasks.created_at,
      updated_at: tasks.updated_at,
      sign_off: signOffMarkSql,
      project_name: projects.name,
      project_prefix: projects.prefix,
    })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .where(
        and(
          // Primary assignee or co-assignee, in a live project.
          assignedToUserSql(person ?? user.id),
          person === undefined ? listedTaskSql(user.org_id, topLevelTaskForSql(user.id, user.org_id)) : listedTaskSql(user.org_id),
          // A person sees all of their own tasks; of another's, those they may see.
          person === undefined ? undefined : visibleTaskCondition(user.id),
          taskListIdsSql(query.ids, user.id, user.org_id),
        )
      )
      .orderBy(desc(tasks.updated_at));

    // Fetch labels alongside co-assignees, then blockers alongside subtask counts (at most 2 reads in flight).
    const taskIds = result.map((t) => t.id);
    if (taskIds.length === 0) {
      return c.json([]);
    }
    const [labelsMap, additionalMap] = await Promise.all([
      getLabelsForTasks(taskIds),
      additionalAssigneesByTask(taskIds, { orgId: user.org_id, userId: user.id, context: c }),
    ]);
    const [blockers, subtaskCounts] = await Promise.all([
      blockersOfTasks(user, taskIds),
      db.select({
        parent_task_id: tasks.parent_task_id,
        total: sql<number>`count(*)::int`,
        done: sql<number>`count(*) filter (where ${tasks.status} = 'done')::int`,
      })
        .from(tasks)
        .where(
          and(
            inArray(tasks.parent_task_id, taskIds),
            eq(tasks.org_id, user.org_id),
            eq(tasks.is_deleted, false),
            visibleTaskSql(user.id),
          )
        )
        .groupBy(tasks.parent_task_id),
    ]);
    const subtaskCountMap = new Map(
      subtaskCounts.map((s) => [s.parent_task_id, { total: s.total, done: s.done }]),
    );

    const tasksWithLabels = (await withoutHiddenParents(result, user.org_id, user.id)).map((t) => ({
      ...t,
      additional_assignees: additionalMap.get(t.id) ?? [],
      labels: labelsMap.get(t.id) ?? [],
      blockers: blockers.get(t.id) ?? [],
      subtask_count: subtaskCountMap.get(t.id)?.total ?? 0,
      subtask_done_count: subtaskCountMap.get(t.id)?.done ?? 0,
    }));

    return c.json(tasksWithLabels);
  } catch (err) {
    console.error('Failed to fetch my tasks:');
    return c.json({ error: 'Failed to fetch tasks', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/tasks/search?q=DEFT-5 — search tasks by key or title. A query
// matches a task whose key (PREFIX-N or PREFIXN, any case) equals it, or
// whose title contains it; key matches come first. A project prefix may hold
// digits (R8O-1), and a title word may end in one (rc8), so both are always
// tried rather than guessing from the query's shape (lib/task-key.ts).
taskRoutes.get('/search', async (c) => {
  try {
    const user = c.get('user');
    const query = c.req.query('q');

    if (!query || query.trim().length === 0) {
      return c.json([]);
    }

    const q = query.trim();
    const keyMatch = taskKeyMatch(q);

    const result = await db.select({
      id: tasks.id,
      number: tasks.number,
      title: tasks.title,
      status: tasks.status,
      priority: tasks.priority,
      project_prefix: projects.prefix,
    })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .where(
        and(
          eq(tasks.org_id, user.org_id),
          eq(tasks.is_deleted, false),
          liveProjectSql(),
          or(keyMatch, ilike(tasks.title, `%${q}%`)),
          visibleTaskCondition(user.id),
        )
      )
      .orderBy(sql`${keyMatch} DESC`, desc(tasks.updated_at))
      .limit(20);

    return c.json(await withAdditionalAssignees(result, { orgId: user.org_id, userId: user.id, context: c }));
  } catch (err) {
    console.error('Failed to search tasks:');
    return c.json({ error: 'Failed to search tasks', code: 'INTERNAL_ERROR' }, 500);
  }
});

// The titles of tasks named by key (BCN-17), for an approval card: only the ones this person may see.
const taskKeysQuery = z.object({
  keys: z.string().transform((value) => value.split(',').map((key) => key.trim())).pipe(z.array(z.string().max(32).regex(/^[A-Z0-9]+-\d+$/i)).min(1).max(50)),
});
taskRoutes.get('/by-key', async (c) => {
  try {
    const user = c.get('user');
    const query = taskKeysQuery.safeParse(c.req.query());
    if (!query.success) return c.json({ error: 'Give 1 to 50 task keys', code: 'VALIDATION_ERROR' }, 400);
    const keys = query.data.keys.flatMap((key) => taskKeyParts(key) ?? []);
    if (!keys.length) return c.json([]);
    return c.json(await db.select({ id: tasks.id, number: tasks.number, project_prefix: projects.prefix, title: tasks.title })
      .from(tasks)
      .innerJoin(projects, and(eq(tasks.project_id, projects.id), eq(projects.org_id, user.org_id)))
      .where(and(
        eq(tasks.org_id, user.org_id),
        eq(tasks.is_deleted, false),
        // Prefix and number apart, so the indexes on both are used.
        inArray(projects.prefix, [...new Set(keys.map((key) => key.prefix))]),
        inArray(tasks.number, [...new Set(keys.map((key) => key.number))]),
        or(...keys.map((key) => and(eq(projects.prefix, key.prefix), eq(tasks.number, key.number)))),
        visibleTaskCondition(user.id),
      )));
  } catch (err) {
    console.error('Failed to read task titles:');
    return c.json({ error: 'Failed to read task titles', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ═══ LABEL ROUTES (must be before /:id) ═══
taskRoutes.get('/labels', async (c) => {
  try {
    const user = c.get('user');
    const viewer = await peopleViewer(user.org_id, user.id);
    const result = await db.select().from(labels).where(and(eq(labels.org_id, user.org_id), labelNamedSql(viewer))).orderBy(nameOrderSql(labels.name), labels.id);
    return c.json(result);
  } catch (err) {
    console.error('Failed to fetch labels:');
    return c.json({ error: 'Failed to fetch labels', code: 'INTERNAL_ERROR' }, 500);
  }
});

taskRoutes.post('/labels', async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json();
    const parsed = createLabelSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    const [label] = await db.insert(labels).values({ org_id: user.org_id, name: parsed.data.name, color: parsed.data.color }).returning();
    return c.json(label, 201);
  } catch (err) {
    console.error('Failed to create label:');
    return c.json({ error: 'Failed to create label', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ═══ BULK OPERATIONS (must be before /:id to avoid route capture) ═══

// PATCH /api/tasks/bulk — update multiple tasks at once
// Task 5.5: instead of emitting N `task:updated` events + N notifications,
// we emit a single `task:bulk_updated` and collapse per-assignee notifications
// into a grouped "You were assigned N tasks" when ≥3 tasks go to the same user.
taskRoutes.patch('/bulk', async (c) => {
  try {
    const user = c.get('user');
    const parsed = orderedBulkTaskUpdateSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid bulk update', code: 'VALIDATION_ERROR' }, 400);
    }
    return c.json(await bulkUpdateTasks(parsed.data, { orgId: user.org_id, userId: user.id }, parsed.data.order));
  } catch (err) {
    if (err instanceof BulkTaskUpdateError) {
      return c.json({ error: err.message, code: err.code, ...(err.reason ? { reason: err.reason } : {}) }, err.status);
    }
    console.error('Failed to bulk update tasks:');
    return c.json({ error: 'Failed to bulk update tasks', code: 'INTERNAL_ERROR' }, 500);
  }
});
/**
 * Deletes tasks that this person may delete. Their subtasks stay: whoever deletes a task may not be allowed to delete
 * or even see each of them. Lists show no subtasks, so each becomes a task of its own in its project's list.
 * Asked again with the tasks held: `lost` are those that are not this person's to delete any more, and stay.
 * `deleted` are those that this deleted, without one that somebody else deleted at the same moment.
 */
async function deleteTasksKeepingSubtasks(asked: string[], orgId: string, userId: string): Promise<{ deleted: string[]; lost: string[] }> {
  const { gone, kept, lost } = await db.transaction(async (tx) => {
    await holdAccount(tx, userId);
    await lockTaskParentHierarchy(tx, orgId);
    // With their subtasks, in id order: this and a change of many wait for each other instead of deadlocking.
    const held = await tx.select({ id: tasks.id }).from(tasks)
      .where(and(or(inArray(tasks.id, asked), inArray(tasks.parent_task_id, asked)), eq(tasks.org_id, orgId), eq(tasks.is_deleted, false)))
      .orderBy(tasks.id).for('no key update');
    const there = asked.filter((id) => held.some((task) => task.id === id));
    const open = await tasksStillOpen(tx, orgId, userId, there);
    if ([...open.values()].some((task) => task.project_deleted)) throw new ProjectDeletedError();
    const taskIds = there.filter((id) => { const task = open.get(id); return task && canDeleteTask({ id: userId }, task, task.role); });
    const lost = there.filter((id) => !taskIds.includes(id));
    if (taskIds.length === 0) return { gone: [], kept: [], lost };
    const deleted = await tx.update(tasks).set({ is_deleted: true, updated_at: new Date() })
      .where(and(inArray(tasks.id, taskIds), eq(tasks.org_id, orgId), eq(tasks.is_deleted, false)))
      .returning({ id: tasks.id, project_id: tasks.project_id });
    const subtasks = await tx.update(tasks).set({ parent_task_id: null, updated_at: new Date() })
      .where(and(inArray(tasks.parent_task_id, taskIds), eq(tasks.org_id, orgId), eq(tasks.is_deleted, false)))
      .returning({ id: tasks.id });
    const activity = [...deleted.map(({ id }) => ({ id, action: 'deleted' })), ...subtasks.map(({ id }) => ({ id, action: 'parent_deleted' }))];
    if (activity.length > 0) {
      await tx.insert(taskActivity).values(activity.map(({ id, action }) => ({ org_id: orgId, task_id: id, user_id: userId, action })));
    }
    return { gone: deleted, kept: subtasks.map(({ id }) => id), lost };
  });
  for (const task of gone) emitOrgTaskEvent(orgId, 'task:deleted', task);
  // A guest reads these tasks again without being told that they had a parent.
  if (kept.length > 0) emitOrgTaskEvent(orgId, 'task:bulk_updated', { task_ids: kept, changed_fields: ['parent_task_id'] }, undefined, { task_ids: kept });
  return { deleted: gone.map(({ id }) => id), lost };
}

// POST /api/tasks/bulk-delete — soft delete multiple tasks
taskRoutes.post('/bulk-delete', async (c) => {
  try {
    const user = c.get('user');
    const parsed = bulkTaskDeleteSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid bulk delete', code: 'VALIDATION_ERROR' }, 400);
    }
    const taskIds = [...new Set(parsed.data.task_ids)];
    const targetTasks = await db.select({ id: tasks.id, created_by: tasks.created_by, assignee_id: tasks.assignee_id, project_deleted: projects.is_deleted })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .where(and(inArray(tasks.id, taskIds), eq(tasks.org_id, user.org_id), eq(tasks.is_deleted, false), visibleTaskCondition(user.id)));
    if (targetTasks.length !== taskIds.length) {
      return c.json({ error: 'One or more tasks were not found or are not accessible', code: 'TASK_NOT_FOUND' }, 404);
    }
    if (targetTasks.some((task) => task.project_deleted)) return c.json(PROJECT_DELETED, 409);
    const [member] = await db.select({ role: orgMembers.role }).from(orgMembers)
      .where(and(eq(orgMembers.org_id, user.org_id), eq(orgMembers.user_id, user.id))).limit(1);
    if (targetTasks.some((task) => !canDeleteTask(user, task, member?.role ?? null))) {
      return c.json({ error: 'You cannot delete every selected task', code: 'FORBIDDEN' }, 403);
    }

    const { deleted } = await deleteTasksKeepingSubtasks(taskIds, user.org_id, user.id);
    if (deleted.length === 0) {
      return c.json({ error: 'One or more tasks were not found or are not accessible', code: 'TASK_NOT_FOUND' }, 404);
    }

    return c.json({ success: true, deleted: deleted.length, deleted_ids: deleted });
  } catch (err) {
    if (err instanceof ProjectDeletedError) return c.json({ error: err.message, code: err.code }, err.status);
    console.error('Failed to bulk delete tasks:');
    return c.json({ error: 'Failed to bulk delete tasks', code: 'INTERNAL_ERROR' }, 500);
  }
});

type TaskTableCursorRow = {
  id: string;
  number: number;
  title: string;
  status: string;
  priority: 'p0' | 'p1' | 'p2' | 'p3';
  start_date: Date | string | null;
  due_date: Date | string | null;
  estimation: string | number | null;
  updated_at: Date | string;
  group_cursor_value: string | number | null;
  name_cursor_values: Array<string | null> | null;
  estimation_cursor_value?: string | null;
  timestamp_cursor_values?: Array<string | null> | null;
};

const TIMESTAMP_CURSOR_FIELDS = new Set(['start_date', 'due_date', 'updated_at']);

function isTimestampCursorKey(key: TableOrderKey): boolean {
  return !key.group && TIMESTAMP_CURSOR_FIELDS.has(key.field);
}

/** The sort keys that are PostgreSQL timestamps. PostgreSQL formats all 6 microsecond digits: JS Date truncates to ms. */
function timestampKeys(keys: TableOrderKey[]): TableOrderKey[] {
  return keys.filter(isTimestampCursorKey);
}

function isValidTimestampCursor(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{6}$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return false;
  if (year === 0) return false;
  // Date.UTC would interpret years 1 through 99 as 1901 through 1999.
  const check = new Date(0);
  check.setUTCFullYear(year, month - 1, day);
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

/** The sort keys that are names in lower case. PostgreSQL gives their cursor values: JavaScript lowers some letters differently. */
function nameKeys(keys: TableOrderKey[]): TableOrderKey[] {
  return keys.filter((key) => !key.group && ['title', 'assignee', 'labels', 'project'].includes(key.field));
}

function tableCursorValue(task: TaskTableCursorRow, key: TableOrderKey, keys: TableOrderKey[]): string | number | null {
  if (key.group) return task.group_cursor_value;
  switch (key.field) {
    case 'id': return task.id;
    case 'number': return task.number;
    case 'status': return task.status;
    case 'priority': return ({ p0: 0, p1: 1, p2: 2, p3: 3 } as const)[task.priority];
    case 'start_date': case 'due_date': case 'updated_at':
      return task.timestamp_cursor_values?.[timestampKeys(keys).indexOf(key)] ?? null;
    case 'estimation': return task.estimation_cursor_value ?? null;
    case 'title': case 'assignee': case 'labels': case 'project':
      return task.name_cursor_values?.[nameKeys(keys).indexOf(key)] ?? null;
  }
}

function cursorParam(value: string | number, key: TableOrderKey): SQL {
  return isTimestampCursorKey(key) ? sql`${value}::timestamp` : sql`${value}`;
}

function cursorAfter(expression: SQL, value: string | number | null, key: TableOrderKey): SQL {
  if (value === null) {
    return key.nulls === 'first' ? sql`${expression} is not null` : sql`false`;
  }
  const param = cursorParam(value, key);
  const comparison = key.direction === 'desc'
    ? sql`${expression} < ${param}`
    : sql`${expression} > ${param}`;
  return key.nulls === 'last'
    ? sql`(${comparison} or ${expression} is null)`
    : comparison;
}

function tableCursorCondition(keys: TableOrderKey[], values: Array<string | number | null>, days: TableDays): SQL | null {
  if (values.length !== keys.length) return null;
  for (let i = 0; i < keys.length; i += 1) {
    if (isTimestampCursorKey(keys[i]!) && values[i] !== null && !isValidTimestampCursor(values[i])) return null;
  }
  const branches = keys.map((key, index) => {
    const prior = keys.slice(0, index).map((priorKey, priorIndex) => {
      const expression = tableOrderExpression(priorKey, days);
      const value = values[priorIndex] ?? null;
      return value === null ? sql`${expression} is null` : sql`${expression} = ${cursorParam(value, priorKey)}`;
    });
    return and(...prior, cursorAfter(tableOrderExpression(key, days), values[index]!, key))!;
  });
  return or(...branches)!;
}

// GET /api/tasks/table — the server-backed query used only by Table view (?without=description leaves that out).
taskRoutes.get('/table', async (c) => {
  try {
    const user = c.get('user');
    const parsed = parseTaskTableQuery(c.req.query());
    if (!parsed.success) {
      return c.json({ error: 'Invalid table query', code: 'VALIDATION_ERROR' }, 400);
    }
    const query = parsed.data;
    const refusal = query.personId === null ? null : await personListRefusal(user, query.personId);
    if (refusal) return c.json(refusal.body, refusal.status);
    const decodedCursor = decodeTaskTableCursor(query.cursor);
    if (query.cursor && !decodedCursor) {
      return c.json({ error: 'Invalid cursor', code: 'INVALID_CURSOR' }, 400);
    }

    if (query.projectId) {
      const [project] = await db.select({ id: projects.id }).from(projects).where(and(
        eq(projects.id, query.projectId),
        eq(projects.org_id, user.org_id),
        eq(projects.is_deleted, false),
        // A guest sees only connected projects (lib/project-visibility.ts).
        visibleProjectSql(user.id),
      )).limit(1);
      if (!project) return c.json({ error: 'Project not found', code: 'NOT_FOUND' }, 404);
    }

    const days = await tableDays(c.req.query('tz'), user);
    // The table lists top-level tasks; the export adds their subtasks (lib/task-csv-export.ts).
    const baseConditions: SQL[] = [...tableFilterConditions(query, user, days), query.mine && query.personId === null ? topLevelTaskForSql(user.id, user.org_id) : isNull(tasks.parent_task_id)];
    const keys = tableOrderKeys(query);
    const names = nameKeys(keys);
    const timestamps = timestampKeys(keys);
    const sizeKey = keys.find((key) => key.field === 'estimation');
    const cursorSignature = JSON.stringify({
      projectId: query.projectId,
      mine: query.mine,
      personId: query.personId,
      assigneeIds: query.assigneeIds,
      priorities: query.priorities,
      statuses: query.statuses,
      labelIds: query.labelIds,
      due: query.due,
      dateFrom: query.dateFrom,
      dateTo: query.dateTo,
      keys,
      // Due-date groups and filters depend on the viewer's day, so a cursor
      // from another timezone (or from before midnight) is not reused.
      days: query.group?.field === 'due_date' || query.due ? days : null,
      // Estimation cursors carry size-ranked keys; invalidate only older estimation cursors.
      ...(sizeKey ? { estimationOrder: 'size_v1' } : {}),
      // Timestamp cursors carry all 6 PostgreSQL microsecond digits; invalidate only older timestamp cursors.
      ...(timestamps.length ? { timestampCursorPrecision: 'us' } : {}),
    });
    const cursorValues = decodedCursor?.values ?? null;
    if (decodedCursor && decodedCursor.signature !== cursorSignature) {
      return c.json({ error: 'Cursor does not match query', code: 'INVALID_CURSOR' }, 400);
    }
    const pageConditions = [...baseConditions];
    if (cursorValues) {
      const cursorCondition = tableCursorCondition(keys, cursorValues, days);
      if (!cursorCondition) return c.json({ error: 'Cursor does not match query', code: 'INVALID_CURSOR' }, 400);
      pageConditions.push(cursorCondition);
    }

    const baseWhere = and(...baseConditions);
    const [countRow] = await db.select({ total: sql<number>`count(*)::int` })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .leftJoin(users, eq(tasks.assignee_id, users.id))
      .where(baseWhere);

    const rows = await db.select({
      id: tasks.id,
      number: tasks.number,
      title: tasks.title,
      ...(c.req.query('without') === 'description' ? {} : { description: tasks.description }),
      status: tasks.status,
      priority: tasks.priority,
      assignee_id: tasks.assignee_id,
      created_by: tasks.created_by,
      due_date: tasks.due_date,
      start_date: tasks.start_date,
      estimation: tasks.estimation,
      sort_order: tasks.sort_order,
      project_id: tasks.project_id,
      source_message_id: tasks.source_message_id,
      parent_task_id: tasks.parent_task_id,
      is_deleted: tasks.is_deleted,
      created_at: tasks.created_at,
      updated_at: tasks.updated_at,
      sign_off: signOffMarkSql,
      assignee_name: users.name,
      assignee_avatar: avatarInRows(c),
      assignee_kind: users.kind,
      project_name: projects.name,
      project_prefix: projects.prefix,
      project_color: projects.color,
      group_cursor_value: query.group
        ? sql<string | number | null>`${tableOrderExpression({ ...query.group, group: true }, days)}`
        : sql<string | number | null>`null`,
      // Select the exact ORDER BY expression so PostgreSQL can reuse it for the cursor.
      ...(sizeKey ? { estimation_cursor_value: sql<string | null>`${tableOrderExpression(sizeKey, days)}` } : {}),
      ...(timestamps.length
        ? {
            timestamp_cursor_values: sql<Array<string | null>>`array[${sql.join(
              timestamps.map((key) => sql`to_char(${tableOrderExpression(key, days)}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`),
              sql`, `,
            )}]::text[]`,
          }
        : {}),
      name_cursor_values: names.length
        ? sql<Array<string | null>>`array[${sql.join(names.map((key) => tableOrderExpression(key, days)), sql`, `)}]::text[]`
        : sql<null>`null`,
    })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .leftJoin(users, eq(tasks.assignee_id, users.id))
      .where(and(...pageConditions))
      .orderBy(...tableOrderBy(keys, days))
      .limit(query.pageSize + 1);

    const rawPageRows = rows.slice(0, query.pageSize);
    const taskIds = rawPageRows.map((task) => task.id);
    if (taskIds.length === 0) {
      return c.json({
        data: [],
        total: countRow?.total ?? 0,
        next_cursor: null,
      });
    }
    // Hydrate labels alongside co-assignees, then subtask counts alongside avatar addresses (at most 2 reads in flight).
    const [labelsMap, additionalMap] = await Promise.all([
      getLabelsForTasks(taskIds),
      additionalAssigneesByTask(taskIds, {
        orgId: user.org_id,
        userId: user.id,
        projectIds: query.projectId ? [query.projectId] : undefined,
        context: c,
        hydrateAvatars: false,
      }),
    ]);
    const [subtaskCounts, pageRows] = await Promise.all([
      db.select({
        parent_task_id: tasks.parent_task_id,
        total: sql<number>`count(*)::int`,
        done: sql<number>`count(*) filter (where ${tasks.status} = 'done')::int`,
      })
        .from(tasks)
        .where(and(
          inArray(tasks.parent_task_id, taskIds),
          eq(tasks.org_id, user.org_id),
          eq(tasks.is_deleted, false),
          visibleTaskSql(user.id),
        ))
        .groupBy(tasks.parent_task_id),
      hydrateTaskListAvatars(c, rawPageRows, additionalMap),
    ]);
    const subtaskMap = new Map(subtaskCounts.map((item) => [item.parent_task_id, item]));
    const creatorIds = [...new Set(pageRows.map((task) => task.created_by))];
    const creatorRows = creatorIds.length > 0
      ? await db.select({ id: users.id, name: users.name })
        .from(users)
        .where(inArray(users.id, creatorIds))
      : [];
    const creatorMap = new Map(creatorRows.map((creator) => [creator.id, creator.name]));
    const enriched = pageRows.map((task) => ({
      ...task,
      additional_assignees: additionalMap.get(task.id) ?? [],
      creator_name: creatorMap.get(task.created_by) ?? null,
      labels: labelsMap.get(task.id) ?? [],
      subtask_count: subtaskMap.get(task.id)?.total ?? 0,
      subtask_done_count: subtaskMap.get(task.id)?.done ?? 0,
    }));
    const last = enriched.at(-1);
    const data = await withoutHiddenParents(enriched.map(({
      group_cursor_value: _group,
      name_cursor_values: _names,
      estimation_cursor_value: _size,
      timestamp_cursor_values: _timestamps,
      ...task
    }) => task), user.org_id, user.id);
    return c.json({
      data,
      total: countRow?.total ?? 0,
      next_cursor: rows.length > query.pageSize && last
        ? encodeTaskTableCursor(cursorSignature, keys.map((key) => tableCursorValue(last, key, keys)))
        : null,
    });
  } catch (err) {
    console.error('Failed to query task table:');
    return c.json({ error: 'Failed to query task table', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/tasks/table/export — every task that matches the table's filters, with its subtasks, as a CSV file.
taskRoutes.get('/table/export', async (c) => {
  try {
    const user = c.get('user');
    const parsed = parseTaskTableQuery(c.req.query());
    if (!parsed.success) return c.json({ error: 'Invalid table query', code: 'VALIDATION_ERROR' }, 400);
    const refusal = parsed.data.personId === null ? null : await personListRefusal(user, parsed.data.personId);
    if (refusal) return c.json(refusal.body, refusal.status);
    const file = await exportTasksCsv(parsed.data, user, c.req.query('tz'), c.req.raw.signal);
    return csvFileResponse(file);
  } catch (err) {
    if (err instanceof TaskExportError) {
      if (err.status === 503) c.header('Retry-After', String(TASK_EXPORT_RETRY_SECONDS));
      return c.json({ error: err.message, code: err.code }, err.status);
    }
    // The tab was closed or the request was stopped: no failure, and nobody reads this.
    const { signal } = c.req.raw;
    if (signal.aborted && err === signal.reason) return new Response(null, { status: 499 });
    console.error('Failed to export tasks:');
    return c.json({ error: 'The export did not finish. Try again.', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/tasks/templates — list task templates for the org
taskRoutes.get('/templates', async (c) => {
  try {
    const user = c.get('user');
    const rows = await db.select({
      id: tasks.id,
      title: tasks.title,
      description: tasks.description,
      priority: tasks.priority,
      estimation: tasks.estimation,
    }).from(tasks)
      .where(and(eq(tasks.org_id, user.org_id), eq(tasks.is_template, true), eq(tasks.is_deleted, false), visibleTaskSql(user.id)))
      .orderBy(nameOrderSql(tasks.title), tasks.id);
    return c.json({ templates: rows });
  } catch (err) {
    console.error('Failed to fetch templates:');
    return c.json({ error: 'Failed to fetch templates', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/tasks/saved-views — list saved views (must be before /:id)
const createViewSchema = z.object({
  name: z.string().min(1),
  config: z.record(z.string(), z.unknown()),
  project_id: z.string().nullable().optional(),
  is_shared: z.boolean().optional(),
});

taskRoutes.get('/saved-views', async (c) => {
  try {
    const user = c.get('user');
    const views = await db.select()
      .from(savedViews)
      // Own views, shared views on projects the caller can see, and
      // projectless shared views for non-guests (lib/saved-view-visibility.ts).
      .where(visibleSavedViewSql(user.id, user.org_id))
      .orderBy(desc(savedViews.created_at));
    return c.json(views);
  } catch (err) {
    console.error('Failed to fetch saved views:');
    return c.json({ error: 'Failed to fetch saved views', code: 'INTERNAL_ERROR' }, 500);
  }
});

taskRoutes.post('/saved-views', async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json();
    const parsed = createViewSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    const canShare = parsed.data.is_shared === true && await canShareSavedViews(user.org_id, user.id);
    const writeError = await savedViewWriteError(user.id, user.org_id, parsed.data, canShare);
    if (writeError) return c.json({ error: writeError.error, code: writeError.code }, writeError.status);
    const [view] = await db.insert(savedViews).values({
      org_id: user.org_id, user_id: user.id,
      name: parsed.data.name, config: parsed.data.config,
      project_id: parsed.data.project_id || null, is_shared: parsed.data.is_shared || false,
    }).returning();
    return c.json(view, 201);
  } catch (err) {
    console.error('Failed to create saved view:');
    return c.json({ error: 'Failed to create saved view', code: 'INTERNAL_ERROR' }, 500);
  }
});

taskRoutes.patch('/saved-views/:id', async (c) => {
  try {
    const user = c.get('user');
    const viewId = c.req.param('id');
    const parsed = createViewSchema.partial().safeParse(await c.req.json());
    if (!parsed.success || Object.keys(parsed.data).length === 0) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }
    const canShare = parsed.data.is_shared === true && await canShareSavedViews(user.org_id, user.id);
    const writeError = await savedViewWriteError(user.id, user.org_id, parsed.data, canShare);
    if (writeError) return c.json({ error: writeError.error, code: writeError.code }, writeError.status);
    const [view] = await db.update(savedViews).set({
      ...parsed.data,
      updated_at: new Date(),
    }).where(and(
      eq(savedViews.id, viewId),
      eq(savedViews.org_id, user.org_id),
      eq(savedViews.user_id, user.id),
    )).returning();
    if (!view) return c.json({ error: 'View not found', code: 'NOT_FOUND' }, 404);
    return c.json(view);
  } catch (err) {
    console.error('Failed to update saved view:');
    return c.json({ error: 'Failed to update saved view', code: 'INTERNAL_ERROR' }, 500);
  }
});

taskRoutes.delete('/saved-views/:id', async (c) => {
  try {
    const user = c.get('user');
    const viewId = c.req.param('id');
    const [view] = await db.select().from(savedViews)
      .where(and(eq(savedViews.id, viewId), eq(savedViews.org_id, user.org_id), eq(savedViews.user_id, user.id))).limit(1);
    if (!view) return c.json({ error: 'View not found', code: 'NOT_FOUND' }, 404);
    await db.delete(savedViews).where(eq(savedViews.id, viewId));
    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to delete saved view:');
    return c.json({ error: 'Failed to delete saved view', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/tasks/:id/watchers — list watchers for a task
taskRoutes.get('/:id/watchers', async (c) => {
  try {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Unauthorized', code: 'UNAUTHORIZED' }, 401);
    const taskId = c.req.param('id');
    const taskRow = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!taskRow) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
    const viewer = await peopleViewer(user.org_id, user.id);
    const watchers = await db.select({
      id: taskWatchers.id,
      user_id: taskWatchers.user_id,
      user_name: users.name,
      user_avatar: users.avatar_url,
      user_kind: users.kind,
      created_at: taskWatchers.created_at,
    }).from(taskWatchers)
      .innerJoin(users, eq(taskWatchers.user_id, users.id))
      .innerJoin(tasks, eq(tasks.id, taskWatchers.task_id))
      .where(and(
        eq(tasks.org_id, user.org_id), eq(tasks.id, taskId), eq(tasks.is_deleted, false),
        personVisibleSql(viewer, taskWatchers.user_id),
        visibleTaskSql(taskWatchers.user_id),
      ));
    return c.json({ watchers });
  } catch (err) {
    console.error('Failed to fetch watchers:');
    return c.json({ error: 'Failed to fetch watchers', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/tasks/:id/watch — watch a task
taskRoutes.post('/:id/watch', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');
    // A person may subscribe while they can read the task.
    const taskRow = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!taskRow) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
    await db.insert(taskWatchers).values({
      task_id: taskId,
      user_id: user.id,
    }).onConflictDoNothing();
    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to watch task:');
    return c.json({ error: 'Failed to watch task', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/tasks/:id/watch — unwatch a task
taskRoutes.delete('/:id/watch', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');
    await db.delete(taskWatchers)
      .where(and(eq(taskWatchers.task_id, taskId), eq(taskWatchers.user_id, user.id)));
    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to unwatch task:');
    return c.json({ error: 'Failed to unwatch task', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/tasks/:id/assignees — add additional (non-primary) assignee.
// Refuses if user_id is the task's primary assignee — see Phase 0.3 plan.
taskRoutes.post('/:id/assignees', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');
    const parsed = z.object({ user_id: z.string().regex(/\S/) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'user_id required', code: 'VALIDATION_ERROR' }, 400);
    const { user_id } = parsed.data;

    const unknownAssignee = 'This person or agent can’t be assigned to this task.';
    const assigneeId = await validateAssignableAssigneeId(user_id, user.org_id, user.id);
    if (!assigneeId) {
      const refusal = await assigneeRefusal(user_id, user.org_id, { visibleTo: user.id }, unknownAssignee);
      return c.json(refusal.body, refusal.status);
    }

    // Look up the task's primary assignee to enforce "no duplication" invariant.
    const taskRow = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!taskRow) return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    if (taskRow.assignee_id && taskRow.assignee_id === assigneeId) {
      return c.json({
        error: 'User is already the primary assignee for this task',
        code: 'ALREADY_PRIMARY_ASSIGNEE',
      }, 409);
    }

    const agentNow = async (reader: Pick<typeof db, 'select'>) => (await reader.select({
      id: agentEmployees.id, name: agentEmployees.name, created_by: agentEmployees.created_by,
      heartbeat_overrides: agentEmployees.heartbeat_overrides, project_ids: agentEmployees.project_ids, personal: personalEmployeeSql(),
    }).from(agentEmployees).innerJoin(users, eq(users.id, agentEmployees.user_id)).where(and(
      eq(agentEmployees.org_id, user.org_id), eq(agentEmployees.user_id, assigneeId),
      eq(agentEmployees.is_active, true), eq(agentEmployees.is_deleted, false),
    )).orderBy(desc(eq(agentEmployees.id, users.agent_employee_id)), agentEmployees.id).limit(1))[0];
    const agentRefusal = async (asked: Awaited<ReturnType<typeof agentNow>>) => {
      const hint = asked && (await accessHints(await peopleViewer(user.org_id, user.id), [asked])).get(asked.id);
      return hint ? c.json({ error: agentAccessLine(asked.name, hint), code: 'FORBIDDEN', reason: 'invoke_not_allowed' }, 403) : null;
    };
    const refused = await agentRefusal(await agentNow(db));
    if (refused) return refused;

    const outcome = await db.transaction(async (tx) => {
      await holdAccountsForTaskParent(tx, user.id, assigneeId);
      const [locked] = await tx
        .select({ id: tasks.id, assignee_id: tasks.assignee_id, is_deleted: tasks.is_deleted })
        .from(tasks)
        .where(and(eq(tasks.id, taskId), eq(tasks.org_id, user.org_id)))
        .for('no key update');
      const open = locked && !locked.is_deleted ? (await tasksStillOpen(tx, user.org_id, user.id, [taskId])).get(taskId) : undefined;
      if (!locked || locked.is_deleted || !open) return 'not_found' as const;
      if (open.project_deleted) return 'project_deleted' as const;
      if (locked.assignee_id && locked.assignee_id === assigneeId) return 'already_primary' as const;
      if (!(await resolveAssignableAssigneeId(assigneeId, user.org_id, { visibleTo: user.id }, tx))) {
        return 'unassignable' as const;
      }
      // Whether this person may ask the agent, and whether it runs at all, can have changed while this waited, too.
      const agent = await agentNow(tx);
      if (agent && !(await canActorInvokeEmployee(user.org_id, agent, user.id, tx))) return 'agent_refused' as const;
      const added = await tx.insert(taskAssignees).values({ task_id: taskId, user_id: assigneeId }).onConflictDoNothing().returning({ id: taskAssignees.id });
      if (added.length > 0) {
        await startTaskRules(tx, { orgId: user.org_id, actorUserId: user.id, changes: [{ taskId, start: 'task.assigned' }] });
      }
      // A personal agent works on it only if its owner added it, so say who did (lib/agent-personal-work.ts).
      if (!added.length && !agent?.personal) return 'ok' as const;
      const line = { org_id: user.org_id, task_id: taskId, user_id: user.id, action: ADDED_AN_ASSIGNEE, new_value: assigneeId };
      const said = added.length > 0 ? [] : await tx.select({ id: taskActivity.id }).from(taskActivity).where(and(
        eq(taskActivity.org_id, line.org_id), eq(taskActivity.task_id, taskId), eq(taskActivity.user_id, user.id),
        eq(taskActivity.action, line.action), eq(taskActivity.new_value, assigneeId),
      )).limit(1);
      if (said.length === 0) await tx.insert(taskActivity).values(line);
      return 'ok' as const;
    });
    if (outcome === 'not_found') return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    if (outcome === 'project_deleted') return c.json(PROJECT_DELETED, 409);
    if (outcome === 'already_primary') {
      return c.json({
        error: 'User is already the primary assignee for this task',
        code: 'ALREADY_PRIMARY_ASSIGNEE',
      }, 409);
    }
    if (outcome === 'agent_refused' || outcome === 'unassignable') {
      const agentSays = outcome === 'agent_refused' ? await agentRefusal(await agentNow(db)) : null;
      if (agentSays) return agentSays;
      const refusal = await assigneeRefusal(assigneeId, user.org_id, { visibleTo: user.id }, unknownAssignee);
      return c.json(refusal.body, refusal.status);
    }
    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to add assignee:');
    return c.json({ error: 'Failed to add assignee', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/tasks/:id/assignees/:userId — remove an additional assignee.
// Succeeds ONLY for users present in taskAssignees; the primary assignee lives on
// tasks.assignee_id and cannot be removed via this endpoint — see Phase 0.3 plan.
taskRoutes.delete('/:id/assignees/:userId', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');
    const userId = c.req.param('userId');
    const taskRow = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!taskRow) return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);

    const outcome = await db.transaction(async (tx) => {
      await holdAccount(tx, user.id);
      const [locked] = await tx
        .select({ id: tasks.id, is_deleted: tasks.is_deleted })
        .from(tasks)
        .where(and(eq(tasks.id, taskId), eq(tasks.org_id, user.org_id)))
        .for('no key update');
      const open = locked && !locked.is_deleted ? (await tasksStillOpen(tx, user.org_id, user.id, [taskId])).get(taskId) : undefined;
      if (!locked || locked.is_deleted || !open) return 'task_not_found' as const;
      if (open.project_deleted) return 'project_deleted' as const;
      const removed = await tx.delete(taskAssignees)
        .where(and(eq(taskAssignees.task_id, taskId), eq(taskAssignees.user_id, userId)))
        .returning({ id: taskAssignees.id });
      if (removed.length) {
        await tx.insert(taskActivity).values({
          org_id: user.org_id, task_id: taskId, user_id: user.id, action: REMOVED_AN_ASSIGNEE, old_value: userId,
        });
      }
      return removed.length > 0 ? ('ok' as const) : ('assignee_not_found' as const);
    });
    if (outcome === 'task_not_found') {
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }
    if (outcome === 'project_deleted') {
      return c.json(PROJECT_DELETED, 409);
    }
    if (outcome === 'assignee_not_found') {
      return c.json({ error: 'Assignee not found', code: 'NOT_FOUND' }, 404);
    }
    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to remove assignee:');
    return c.json({ error: 'Failed to remove assignee', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/tasks/:id/assignees — list all assignees
taskRoutes.get('/:id/assignees', async (c) => {
  try {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Unauthorized', code: 'UNAUTHORIZED' }, 401);
    const taskId = c.req.param('id');
    const taskRow = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!taskRow) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
    const assignees = await listTaskAssignees(taskId, {
      orgId: user.org_id,
      userId: user.id,
      context: c,
      includeTemplateTaskId: taskId,
    });
    return c.json({ assignees });
  } catch (err) {
    console.error('Failed to fetch assignees:');
    return c.json({ error: 'Failed to fetch assignees', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/tasks/:id/agent-handoff — explicitly queue the assigned agent employee.
taskRoutes.post('/:id/agent-handoff', async (c) => {
  try {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Unauthorized', code: 'UNAUTHORIZED' }, 401);
    const taskId = c.req.param('id');

    const task = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!task) {
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }

    if (!task.assignee_id) {
      return c.json({ error: 'Assign this task to an agent employee first', code: 'NO_ASSIGNEE' }, 400);
    }

    const [employee] = await db.select({
      id: agentEmployees.id,
      user_id: agentEmployees.user_id,
      name: agentEmployees.name,
      slug: agentEmployees.slug,
      runtime_kind: agentEmployees.runtime_kind,
      wake_mode: agentEmployees.wake_mode,
      trust_level: agentEmployees.trust_level,
      certification_status: agentEmployees.certification_status,
      is_active: agentEmployees.is_active,
      unhealthy: agentEmployees.unhealthy,
      unhealthy_reason: agentEmployees.unhealthy_reason,
      heartbeat_interval_min: agentEmployees.heartbeat_interval_min,
      last_heartbeat_at: agentEmployees.last_heartbeat_at,
      last_mcp_call_at: agentEmployees.last_mcp_call_at,
    })
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.org_id, user.org_id),
        eq(agentEmployees.user_id, task.assignee_id),
        eq(agentEmployees.is_deleted, false),
      ))
      .limit(1);

    if (!employee) {
      return c.json({ error: 'The assignee is not an agent employee', code: 'NOT_AGENT_ASSIGNEE' }, 400);
    }
    if (!employee.is_active) {
      return c.json({ error: 'This agent employee is paused', code: 'AGENT_PAUSED' }, 409);
    }

    const dispatch = await dispatchAgentEmployeeTask({
      taskId,
      orgId: user.org_id,
      assigneeUserId: task.assignee_id,
      assignedBy: user.id,
    });

    if (!dispatch.queued) {
      if (dispatch.reason === 'stale_assignee') {
        return c.json({ error: 'Task assignee or status changed before handoff could be queued', code: 'TASK_STALE', reason: dispatch.reason }, 409);
      }
      const notice = await taskDispatchNotice(dispatch, { orgId: user.org_id, assignedBy: user.id, assigneeUserId: task.assignee_id });
      if (!notice || dispatch.reason === 'enqueue_failed') {
        return c.json({ error: notice?.message ?? 'Could not queue this task for the agent employee', code: 'HANDOFF_FAILED', reason: dispatch.reason }, 500);
      }
      return c.json({ error: notice.message, code: 'FORBIDDEN', reason: dispatch.reason }, 403);
    }

    const pending = await reviewableApprovalCountsByEmployee(user, [employee.id]);

    return c.json({
      queued: true,
      employee: agentForGuest({
        ...employee,
        pending_action_count: pending.get(employee.id) ?? 0,
      }, await peopleViewer(user.org_id, user.id)),
    });
  } catch (err) {
    console.error('Failed to queue task agent handoff:');
    return c.json({ error: 'Failed to queue agent handoff', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/tasks/:id — single task detail
//   ?include=sign_offs,time  — add what GET /:id/sign-offs and GET /api/time/tasks/:id answer this reader, of the
//                              same moment as the task; null where they would answer 404
taskRoutes.get('/:id', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');
    const included = new Set(c.req.query('include')?.split(','));
    const withSignOffs = included.has('sign_offs');
    const withTime = included.has('time');

    const readTask = (reader: Pick<typeof db, 'select'>) => reader.select({
      id: tasks.id,
      number: tasks.number,
      title: tasks.title,
      description: tasks.description,
      status: tasks.status,
      priority: tasks.priority,
      assignee_id: tasks.assignee_id,
      created_by: tasks.created_by,
      due_date: tasks.due_date,
      start_date: tasks.start_date,
      estimation: tasks.estimation,
      sort_order: tasks.sort_order,
      project_id: tasks.project_id,
      source_message_id: tasks.source_message_id,
      parent_task_id: tasks.parent_task_id,
      metadata: tasks.metadata,
      // Task 4.12 — surface recurrence on GET so the detail UI can
      // render the Repeats dropdown without a second fetch.
      recurrence: tasks.recurrence,
      recurrence_source_id: tasks.recurrence_source_id,
      is_deleted: tasks.is_deleted,
      is_template: tasks.is_template,
      created_at: tasks.created_at,
      updated_at: tasks.updated_at,
      text_version: textVersionSql,
      sign_off: signOffMarkSql,
      project_name: projects.name,
      project_deleted: projects.is_deleted,
      project_prefix: projects.prefix,
    })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .where(
        and(
          eq(tasks.id, taskId),
          eq(tasks.org_id, user.org_id),
          eq(tasks.is_deleted, false),
          visibleTaskCondition(user.id),
        )
      )
      .limit(1);
    type TaskRow = Awaited<ReturnType<typeof readTask>>[number];

    /** What an agent did for the task, and the names of its people and labels. */
    const readAgentAndNames = async (task: TaskRow) => {
      // Without an assignee there is no agent whose work this is.
      const [latestAgentEvent] = !task.assignee_id ? [] : await db.select().from(agentChannelEvents)
        .where(and(
          eq(agentChannelEvents.org_id, user.org_id),
          eq(agentChannelEvents.source_kind, 'task'),
          eq(agentChannelEvents.source_id, task.id),
          sql`EXISTS (
            SELECT 1 FROM agent_employees ae
            WHERE ae.id = ${agentChannelEvents.agent_employee_id}
              AND ae.org_id = ${user.org_id}
              AND ae.user_id = ${task.assignee_id}
              AND ae.is_deleted = false
          )`,
        ))
        .orderBy(desc(agentChannelEvents.updated_at))
        .limit(1);

      const [latestMilestone] = latestAgentEvent
        ? await db.select({
          id: agentCooperativeLog.id,
          summary: agentCooperativeLog.summary,
          metadata: agentCooperativeLog.metadata,
          session_turn_id: agentCooperativeLog.session_turn_id,
          updated_at: agentCooperativeLog.created_at,
        }).from(agentCooperativeLog).where(and(
          eq(agentCooperativeLog.org_id, user.org_id),
          eq(agentCooperativeLog.employee_id, latestAgentEvent.agent_employee_id),
          eq(agentCooperativeLog.kind, 'milestone'),
          sql`${agentCooperativeLog.metadata}->>'channel_event_id' = ${latestAgentEvent.id}`,
        )).orderBy(desc(agentCooperativeLog.created_at)).limit(1)
        : [];
      // W2-FIX-006: the milestone's text goes out only when every source it
      // names (turn, events, task, room, message) is readable to this reader.
      const milestoneText = latestMilestone && latestAgentEvent
        && (await readableRecordIds({ orgId: user.org_id, employeeId: latestAgentEvent.agent_employee_id, viewer: user }, [latestMilestone])).has(latestMilestone.id)
        ? latestMilestone.summary
        : null;
      const milestoneStatus = latestMilestone
        && typeof latestMilestone.metadata === 'object'
        && latestMilestone.metadata !== null
        && typeof (latestMilestone.metadata as Record<string, unknown>).status === 'string'
        ? (latestMilestone.metadata as Record<string, unknown>).status as string
        : null;

      // A delivered answer can leave a separate change waiting for approval.
      // Show only the state of this task's own request, never the proposal text.
      const [pendingApproval] = latestAgentEvent?.work_outcome === 'completed' || latestAgentEvent?.work_outcome === 'work_completed_handoff_uncertain'
        ? await db.select({ id: agentActions.id }).from(agentActions).where(and(
          eq(agentActions.org_id, user.org_id),
          eq(agentActions.agent_employee_id, latestAgentEvent.agent_employee_id),
          eq(agentActions.channel_event_id, latestAgentEvent.id),
          eq(agentActions.approval_status, 'pending'),
          inArray(agentActions.approval_tier, ['quick', 'full']),
        )).limit(1)
        : [];

      let latestReconciliation = null;
      if (latestAgentEvent && latestAgentEvent.work_outcome && !pendingApproval) {
        const [attempt] = await db.select({
          runtime_request_key: agentChannelDeliveryAttempts.idempotency_key,
        }).from(agentChannelDeliveryAttempts).where(and(
          eq(agentChannelDeliveryAttempts.org_id, user.org_id),
          eq(agentChannelDeliveryAttempts.agent_employee_id, latestAgentEvent.agent_employee_id),
          eq(agentChannelDeliveryAttempts.event_id, latestAgentEvent.id),
          eq(agentChannelDeliveryAttempts.direction, 'outbound_runtime'),
        )).orderBy(desc(agentChannelDeliveryAttempts.created_at)).limit(1);
        if (attempt?.runtime_request_key) {
          latestReconciliation = await reconcileAgentChannelRuntimeAttempt({
            event: latestAgentEvent,
            orgId: user.org_id,
            employeeId: latestAgentEvent.agent_employee_id,
            runtimeRequestKey: attempt.runtime_request_key,
          });
        }
      }

      const people = await db.select({
        id: users.id,
        name: users.name,
        avatar_url: avatarColumn(c),
        kind: users.kind,
      })
        .from(users)
        .where(inArray(users.id, [task.created_by, ...(task.assignee_id ? [task.assignee_id] : [])]));
      const assignee = people.find(({ id }) => id === task.assignee_id) ?? null;
      const creator = people.find(({ id }) => id === task.created_by);

      // Fetch labels
      const labelsMap = await getLabelsForTasks([task.id]);

      return { latestAgentEvent, latestMilestone, milestoneText, milestoneStatus, pendingApproval, latestReconciliation, assignee, creator, labelsMap };
    };

    /** The tasks and the message around it. */
    const readAround = async (task: TaskRow) => {
      // Fetch subtasks
      const subtaskRows = await db.select({
        id: tasks.id,
        number: tasks.number,
        title: tasks.title,
        status: tasks.status,
        priority: tasks.priority,
        assignee_id: tasks.assignee_id,
        sort_order: tasks.sort_order,
        parent_task_id: tasks.parent_task_id,
        assignee_name: users.name,
        assignee_avatar: avatarInRows(c),
        assignee_kind: users.kind,
      })
        .from(tasks)
        .leftJoin(users, eq(tasks.assignee_id, users.id))
        .where(and(eq(tasks.parent_task_id, taskId), eq(tasks.org_id, user.org_id), eq(tasks.is_deleted, false), visibleTaskSql(user.id)))
        .orderBy(asc(tasks.sort_order));

      const subtasks = await withAvatars(c, subtaskRows, 'assignee_id', 'assignee_avatar');
      const additionalMap = await additionalAssigneesByTask(
        [task.id, ...subtasks.map((subtask) => subtask.id)],
        { orgId: user.org_id, userId: user.id, context: c, includeTemplateTaskId: task.is_template ? task.id : null },
      );

      // Fetch source message if any
      let sourceMessage = null;
      if (task.source_message_id) {
        const [msg] = await db.select({
          id: messages.id,
          content: messages.content,
          space_id: messages.space_id,
          space_name: spaces.name,
          user_id: messages.user_id,
          author_name: users.name,
          author_avatar: avatarColumn(c),
          author_kind: users.kind,
          created_at: messages.created_at,
        })
          .from(messages)
          .innerJoin(spaces, and(
            eq(spaces.id, messages.space_id),
            eq(spaces.org_id, user.org_id),
            eq(spaces.is_archived, false),
          ))
          .leftJoin(users, eq(users.id, messages.user_id))
          .where(and(
            eq(messages.id, task.source_message_id),
            readableSpaceSql(user.id, messages.space_id, messages.org_id),
            eq(messages.org_id, user.org_id),
            eq(messages.is_deleted, false),
          ))
          .limit(1);
        sourceMessage = msg ?? null;
      }

      // Fetch parent task info if this is a subtask
      let parentTask = null;
      if (task.parent_task_id) {
        const [pt] = await db.select({
          id: tasks.id,
          number: tasks.number,
          title: tasks.title,
          project_prefix: projects.prefix,
        })
          .from(tasks)
          .innerJoin(projects, eq(tasks.project_id, projects.id))
          .where(and(eq(tasks.id, task.parent_task_id), eq(tasks.org_id, user.org_id), visibleTaskSql(user.id),
            // A guest is not shown a deleted parent (fetching it answers 404 too).
            (await peopleViewer(user.org_id, user.id)).guest ? eq(tasks.is_deleted, false) : undefined))
          .limit(1);
        parentTask = pt ?? null;
      }
      // A parent hidden from a guest is not named, not even by id (lib/task-visibility.ts).
      const parentTaskId = task.parent_task_id && !parentTask
        ? (await withoutHiddenParent(task, user.org_id, user.id)).parent_task_id
        : task.parent_task_id;

      return { subtasks, additionalMap, sourceMessage, parentTask, parentTaskId };
    };
    // Two at a time, beside the transaction three: the pool has four connections.
    const readRest = (task: TaskRow) => Promise.all([readAgentAndNames(task), readAround(task)]);

    const read = !withSignOffs && !withTime
      ? await readTask(db).then(async ([task]) => task && { task, rest: readRest(task), sections: {} })
      : await db.transaction(async (tx) => {
        const [task] = await readTask(tx);
        if (!task) return undefined;
        const rest = readRest(task);
        // Awaited below; a failure before that is no unhandled one.
        rest.catch(() => undefined);
        return { task, rest, sections: {
          ...(withSignOffs ? { sign_offs: await signOffsIfOpen(user, taskId, tx) } : {}),
          ...(withTime ? { time: await taskTimeIfOpen(user, taskId, tx) } : {}),
        } };
      }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
    if (!read) {
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }
    const { task } = read;
    const [
      { latestAgentEvent, latestMilestone, milestoneText, milestoneStatus, pendingApproval, latestReconciliation, assignee, creator, labelsMap },
      { subtasks, additionalMap, sourceMessage, parentTask, parentTaskId },
    ] = await read.rest;

    const { is_template: _isTemplate, ...taskBody } = task;
    return c.json({
      ...withoutTaskAssignmentMetadata(taskBody),
      parent_task_id: parentTaskId,
      assignee_name: assignee?.name ?? null,
      assignee_avatar: assignee?.avatar_url ?? null,
      assignee_kind: assignee?.kind ?? null,
      additional_assignees: additionalMap.get(task.id) ?? [],
      creator_name: creator?.name ?? null,
      creator_avatar: creator?.avatar_url ?? null,
      creator_kind: creator?.kind ?? null,
      assignee,
      creator: creator ?? null,
      labels: labelsMap.get(task.id) ?? [],
      source_message: sourceMessage,
      subtasks: subtasks.map((subtask) => ({ ...subtask, additional_assignees: additionalMap.get(subtask.id) ?? [] })),
      parent_task: parentTask,
      agent_progress: latestAgentEvent ? {
        agent_employee_id: latestAgentEvent.agent_employee_id,
        step_index: 0,
        total_steps: 1,
        status: pendingApproval ? 'approval_pending' : latestAgentEvent.work_outcome
          ?? (milestoneStatus === 'waiting_human'
            ? 'needs_human'
            : milestoneStatus === 'retrying'
              ? 'started'
              : milestoneStatus)
          ?? (
          latestAgentEvent.status === 'running' ? 'started' : latestAgentEvent.status
        ),
        step_description: pendingApproval ? 'Waiting for approval.' : latestAgentEvent.outcome_detail
          ?? milestoneText
          ?? latestAgentEvent.error
          ?? `Agent work is ${latestAgentEvent.status.replaceAll('_', ' ')}`,
        error: latestAgentEvent.error ?? undefined,
        // W2-FIX-006: the milestone's text was withheld from this reader; its status stays.
        ...(!latestAgentEvent.outcome_detail && latestMilestone?.summary && !milestoneText ? { details_hidden: true } : {}),
        updated_at: latestMilestone?.updated_at ?? latestAgentEvent.updated_at,
      } : null,
      agent_outcome: latestAgentEvent?.work_outcome && !pendingApproval ? {
        agent_employee_id: latestAgentEvent.agent_employee_id,
        business_outcome: latestAgentEvent.work_outcome,
        summary: latestAgentEvent.outcome_detail,
        outcome_at: latestAgentEvent.outcome_at,
        runtime_state: latestAgentEvent.status,
        runtime_error: latestAgentEvent.error,
        has_durable_effects: latestReconciliation?.has_durable_effects ?? false,
        effects: latestReconciliation?.effects ?? null,
      } : null,
      ...read.sections,
    });
  } catch (err) {
    console.error('Failed to fetch task:');
    return c.json({ error: 'Failed to fetch task', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/tasks/:id/comments — list comments for a task
taskRoutes.get('/:id/comments', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');

    const task = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!task) {
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }

    const result = await db.select({
      id: taskComments.id,
      task_id: taskComments.task_id,
      user_id: taskComments.user_id,
      content: taskComments.content,
      is_deleted: taskComments.is_deleted,
      created_at: taskComments.created_at,
      updated_at: taskComments.updated_at,
      user_name: users.name,
      user_avatar: avatarInRows(c),
      user_kind: users.kind,
    })
      .from(taskComments)
      .innerJoin(users, eq(taskComments.user_id, users.id))
      .where(
        and(
          eq(taskComments.task_id, taskId),
          eq(taskComments.is_deleted, false),
        )
      )
      .orderBy(taskComments.created_at);

    return c.json(await withAvatars(c, result, 'user_id', 'user_avatar'));
  } catch (err) {
    console.error('Failed to fetch task comments:');
    return c.json({ error: 'Failed to fetch comments', code: 'INTERNAL_ERROR' }, 500);
  }
});

/** Whether the task's activity shows a change of assignee at or after a comment. */
async function assigneeChangedSinceComment(orgId: string, taskId: string, commentId: string): Promise<boolean> {
  const [change] = await db.select({ id: taskActivity.id }).from(taskActivity).where(and(
    eq(taskActivity.org_id, orgId), eq(taskActivity.task_id, taskId),
    inArray(taskActivity.action, ['assigned', 'field_changed']), inArray(taskActivity.field, ['assignee_id', 'assignee']),
    sql`${taskActivity.created_at} >= (select ${taskComments.created_at} from ${taskComments} where ${taskComments.id} = ${commentId})`,
  )).limit(1);
  return Boolean(change);
}

/** Whether an agent employee has the event of a comment already, as the assignee of its task. */
async function assigneeAgentHeardComment(orgId: string, taskId: string, commentId: string): Promise<boolean> {
  const [event] = await db.select({ id: agentChannelEvents.id }).from(agentChannelEvents).where(and(
    eq(agentChannelEvents.org_id, orgId), eq(agentChannelEvents.kind, 'task.commented'), eq(agentChannelEvents.source_id, taskId),
    sql`${agentChannelEvents.payload}->>'comment_id' = ${commentId}`,
    // An event of a mention says whether it went to the assignee.
    sql`coalesce(${agentChannelEvents.payload}->>'is_assignee', 'true') = 'true'`,
  )).limit(1);
  return Boolean(event);
}

// POST /api/tasks/:id/comments — add comment
taskRoutes.post('/:id/comments', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');
    const body = await c.req.json();
    const parsed = createCommentSchema.safeParse(body);

    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }
    if (isTaskCommentTooLong(parsed.data.content)) {
      return c.json({ error: TASK_COMMENT_TOO_LONG_ERROR, code: 'TEXT_TOO_LONG' }, 400);
    }

    const task = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!task) {
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }

    let mentionsQueued = false;
    // The notices of a comment are deleted after a time, so an older one sent again tells nobody anew.
    let tellsAgain = true;
    // Read again with the task held, so that it is not deleted or closed to this person before the comment is saved.
    const holdOpenTask = async (tx: CoreDatabaseTransaction) => {
      await holdAccount(tx, user.id);
      await tx.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.id, taskId), eq(tasks.org_id, user.org_id))).for('share');
      const open = (await tasksStillOpen(tx, user.org_id, user.id, [taskId])).get(taskId);
      if (!open) throw new NativeCreateError('Task not found', 'NOT_FOUND', 404);
      if (open.project_deleted) throw new ProjectDeletedError();
    };
    const { value: comment, replayed } = await nativeCreate({
      orgId: user.org_id, userId: user.id, operation: `task_comment:${taskId}`,
      key: nativeCreateKey(c.req.header('Idempotency-Key')), payload: parsed.data,
      replay: async (tx, id) => {
        await holdOpenTask(tx);
        const [found] = await tx.select({ comment: taskComments, recent: sql<boolean>`${taskComments.created_at} > now() - interval '1 day'` })
          .from(taskComments).where(and(eq(taskComments.id, id), eq(taskComments.org_id, user.org_id), eq(taskComments.task_id, taskId), eq(taskComments.user_id, user.id), eq(taskComments.is_deleted, false))).limit(1);
        tellsAgain = found?.recent === true;
        return found?.comment;
      },
      create: async (tx) => {
        await holdOpenTask(tx);
        // Under the task's row lock, so a comment that waited for a change comes after it.
        const now = sql`statement_timestamp()`;
        const [inserted] = await tx.insert(taskComments).values({
          org_id: user.org_id, task_id: taskId, user_id: user.id, content: parsed.data.content, created_at: now, updated_at: now,
        }).returning();
        mentionsQueued = await enqueueNativeMentionPublication(tx, { orgId: user.org_id, userId: user.id },
          { kind: 'task_comment', id: inserted!.id }, parsed.data.content);
        await tx.insert(taskActivity).values({
          org_id: user.org_id,
          task_id: taskId,
          user_id: user.id,
          action: 'commented',
          created_at: now,
        });
        return inserted!;
      },
    });
    emitOrgTaskEvent(user.org_id, 'task:updated', { id: taskId, project_id: task.project_id, changed_fields: ['comments'] });

    // Get user info for response
    const [userData] = await db.select({
      name: users.name,
      avatar_url: users.avatar_url,
      kind: users.kind,
    }).from(users).where(eq(users.id, user.id)).limit(1);

    const answer = {
      ...comment,
      user_name: userData?.name ?? null,
      user_avatar: userData?.avatar_url ?? null,
      user_kind: userData?.kind ?? null,
    };
    if (!tellsAgain) return c.json(answer, 201);
    // Also when it is sent again because its first answer was lost: the server may have stopped before it told everyone.
    // Each notice below is written once for this comment, so nobody is told twice. The task may have another assignee
    // since: the comment is not for them.
    let forAssignee = !replayed;
    // The first sending queued the names picked from the list with the comment.
    if (replayed) mentionsQueued = userData?.kind === 'human';

    // Dispatch `mention` notifications for any @-mentions in the body, and
    // notify the task assignee about the comment (if not the commenter, nor mentioned).
    let commentProjectPrefix: string | null | undefined;
    let resolvedPlainMentionIds: string[] = [];
    try {
      const [commentedTask] = await db.select({ assignee_id: tasks.assignee_id, number: tasks.number, title: tasks.title, project_id: tasks.project_id })
        .from(tasks).where(eq(tasks.id, taskId)).limit(1);
      // After both reads of the assignee.
      if (replayed) forAssignee = !await assigneeChangedSinceComment(user.org_id, taskId, comment.id);
      const [proj] = await db.select({ prefix: projects.prefix })
        .from(projects)
        .where(eq(projects.id, commentedTask?.project_id ?? ''))
        .limit(1);
      commentProjectPrefix = proj?.prefix ?? null;
      const prefix = proj?.prefix || '';
      const number = commentedTask?.number ?? 0;
      const taskId_str = `${prefix}-${number}`;

      // Task 6.4 — mention notifications for this comment.
      const pickedReaches = async (userId: string) => mentionsQueued
        && nativeMentionReaches({ orgId: user.org_id, userId: user.id }, { kind: 'task_comment', id: comment.id }, parsed.data.content, userId);
      let told: string[] = [];
      if (commentedTask) {
        ({ named: resolvedPlainMentionIds, told } = await dispatchMentionNotifications({
          content: parsed.data.content,
          taskId,
          orgId: user.org_id,
          authorId: user.id,
          authorName: userData?.name ?? null,
          taskPrefix: prefix,
          taskNumber: number,
          surface: 'comment',
          commentId: comment.id,
          toldAlready: pickedReaches,
        }));
      }

      if (forAssignee && commentedTask?.assignee_id && commentedTask.assignee_id !== user.id
        // One notice per comment: the mention says more.
        && !told.includes(commentedTask.assignee_id)
        && !await pickedReaches(commentedTask.assignee_id)) {
        const notification = await createNotificationIfAllowed({
          id: commentNoticeId(comment.id, 'assignee'),
          org_id: user.org_id,
          user_id: commentedTask.assignee_id,
          type: 'task_updated',
          title: `${await noticeSenderName(user.org_id, { id: user.id, name: userData?.name }, commentedTask.assignee_id)} commented on ${taskId_str}`,
          body: storedMessagePreview(parsed.data.content) || null,
          link: `/tasks?task=${taskId_str}`,
          metadata: { task_id: taskId },
        }, { channel: 'tasks', onConflictDoNothing: true });
        if (notification) {
          await emitVisibleNotification(notification);
        }
      }
    } catch (err) {
      console.error('Comment notification error:');
    }

    const mentionedAgentUserIds = await extractMentionedAgentUserIds({
      orgId: user.org_id,
      content: parsed.data.content,
      actorUserId: user.id,
      extraUserIds: resolvedPlainMentionIds,
    });
    const mentionDispatch = await publishTaskCommentMentionsForEmployees({
      orgId: user.org_id,
      task,
      commentId: comment.id,
      content: parsed.data.content,
      mentionedUserIds: mentionedAgentUserIds,
      actorUserId: user.id,
      projectPrefix: commentProjectPrefix,
      extraPayload: {
        commenter_id: user.id,
        commenter_name: userData?.name ?? null,
      },
    });

    if (forAssignee && !(replayed && await assigneeAgentHeardComment(user.org_id, taskId, comment.id))) {
      await publishTaskChannelEventForAssignee({
        orgId: user.org_id,
        task,
        actorUserId: user.id,
        kind: 'task.commented',
        idempotencyKey: `comment:${comment.id}`,
        projectPrefix: commentProjectPrefix,
        skipEmployeeIds: mentionDispatch.publishedEmployeeIds,
        skipUserIds: mentionDispatch.publishedUserIds,
        payload: {
          comment_id: comment.id,
          commenter_id: user.id,
          commenter_name: userData?.name ?? null,
          content: parsed.data.content,
        },
      });
    }

    // Only the person who wrote it reads this.
    const accessNotice = await mentionNotice(user.org_id, user.id, mentionedAgentUserIds, parsed.data.content);
    return c.json({
      ...answer,
      ...(accessNotice ? { agent_access_notice: accessNotice } : {}),
    }, 201);
  } catch (err) {
    if (err instanceof NativeMentionLimitError) return c.json({ error: err.message, code: 'NATIVE_MENTION_LIMIT' }, 400);
    if (err instanceof NativeCreateError) return c.json({ error: err.message, code: err.code }, err.status);
    console.error('Failed to create task comment:');
    return c.json({ error: 'Failed to create comment', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/tasks/:id/activity — list activity log for a task
taskRoutes.get('/:id/activity', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');

    const task = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!task) {
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }

    const viewer = await peopleViewer(user.org_id, user.id);
    // Hand-over lines name the agent twice: as the value and as its employee.
    const keptValue = toldTaskActivityValueSql(taskActivity.new_value, { hidden: sql`NULL` }, viewer);
    const actingAgent = <T extends typeof taskActivity.acting_agent_employee_id | typeof agentEmployees.name>(column: T) => (viewer.guest
      ? sql<string | null>`CASE WHEN ${taskActivity.action} IN ('agent_handoff_queued', 'agent_progress') AND ${keptValue} IS DISTINCT FROM ${taskActivity.new_value} THEN NULL ELSE ${column} END`
      : column);
    const result = await db.select({
      id: taskActivity.id,
      task_id: taskActivity.task_id,
      user_id: taskActivity.user_id,
      action: taskActivity.action,
      field: taskActivity.field,
      old_value: toldTaskActivityValueSql(taskActivity.old_value, {}, viewer),
      new_value: toldTaskActivityValueSql(taskActivity.new_value, {}, viewer),
      created_at: taskActivity.created_at,
      user_name: users.name,
      user_avatar: avatarInRows(c),
      user_kind: users.kind,
      acting_agent_employee_id: actingAgent(taskActivity.acting_agent_employee_id),
      agent_employee_name: actingAgent(agentEmployees.name),
    })
      .from(taskActivity)
      .leftJoin(users, eq(taskActivity.user_id, users.id))
      .leftJoin(agentEmployees, and(
        eq(taskActivity.acting_agent_employee_id, agentEmployees.id),
        eq(taskActivity.org_id, agentEmployees.org_id),
      ))
      .where(and(eq(taskActivity.org_id, user.org_id), eq(taskActivity.task_id, taskId), toldTaskActivitySql([fullWorkspaceViewSql(user.id, sql`${user.org_id}`)])))
      .orderBy(desc(taskActivity.created_at));

    return c.json(await withAvatars(c, result, 'user_id', 'user_avatar'));
  } catch (err) {
    console.error('Failed to fetch task activity:');
    return c.json({ error: 'Failed to fetch activity', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/tasks/:id/labels — add label to task
taskRoutes.post('/:id/labels', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');
    const body = await c.req.json();
    const parsed = addLabelSchema.safeParse(body);

    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    const task = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!task) {
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }

    // Verify label belongs to same org, and to a guest's own tasks (lib/guest-names.ts)
    const [label] = await db.select()
      .from(labels)
      .where(
        and(
          eq(labels.id, parsed.data.label_id),
          eq(labels.org_id, user.org_id),
          labelToAddSql(await peopleViewer(user.org_id, user.id)),
        )
      )
      .limit(1);

    if (!label) {
      return c.json({ error: 'Label not found', code: 'NOT_FOUND' }, 404);
    }

    const [added] = await db.insert(taskLabels).values({
      task_id: taskId,
      label_id: parsed.data.label_id,
    }).onConflictDoNothing().returning();
    if (!added) return c.json({ error: 'Label already attached', code: 'CONFLICT' }, 409);

    return c.json({ success: true }, 201);
  } catch (err) {
    console.error('Failed to add label to task:');
    return c.json({ error: 'Failed to add label', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/tasks/:id/labels/:labelId — remove label from task
taskRoutes.delete('/:id/labels/:labelId', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');
    const labelId = c.req.param('labelId');

    const task = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!task) {
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }

    const deleted = await db.delete(taskLabels)
      .where(
        and(
          eq(taskLabels.task_id, taskId),
          eq(taskLabels.label_id, labelId),
        )
      )
      .returning();

    if (deleted.length === 0) {
      return c.json({ error: 'Label not attached to task', code: 'NOT_FOUND' }, 404);
    }

    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to remove label from task:');
    return c.json({ error: 'Failed to remove label', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ═══ PROJECT-SCOPED TASK ROUTES ═══
// These are mounted at /api/projects/:projectId/tasks in index.ts
// But since Hono route() doesn't pass parent params, we handle them here
// by creating a sub-router that gets mounted with the project routes.
// Instead, we add project-scoped routes directly here with full paths.

// GET /api/projects/:projectId/tasks — list all tasks for a project
taskRoutes.get('/project/:projectId', async (c) => {
  try {
    const user = c.get('user');
    const projectId = c.req.param('projectId');

    // Verify project belongs to user's org
    const [project] = await db.select({
      id: projects.id,
      prefix: projects.prefix,
    })
      .from(projects)
      .where(
        and(
          eq(projects.id, projectId),
          eq(projects.org_id, user.org_id),
          visibleProjectSql(user.id),
        )
      )
      .limit(1);

    if (!project) {
      return c.json({ error: 'Project not found', code: 'NOT_FOUND' }, 404);
    }

    // Fetch only top-level tasks (no subtasks)
    const result = await db.select({
      id: tasks.id,
      number: tasks.number,
      title: tasks.title,
      description: tasks.description,
      status: tasks.status,
      priority: tasks.priority,
      assignee_id: tasks.assignee_id,
      created_by: tasks.created_by,
      due_date: tasks.due_date,
      start_date: tasks.start_date,
      estimation: tasks.estimation,
      sort_order: tasks.sort_order,
      project_id: tasks.project_id,
      source_message_id: tasks.source_message_id,
      parent_task_id: tasks.parent_task_id,
      is_deleted: tasks.is_deleted,
      created_at: tasks.created_at,
      updated_at: tasks.updated_at,
      sign_off: signOffMarkSql,
      assignee_name: users.name,
      assignee_avatar: avatarInRows(c),
      assignee_kind: users.kind,
    })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .leftJoin(users, eq(tasks.assignee_id, users.id))
      .where(
        and(
          eq(tasks.project_id, projectId),
          eq(tasks.is_deleted, false),
          eq(tasks.is_template, false),
          isNull(tasks.parent_task_id),
          // The same rule as GET /api/projects/:id/tasks (lib/task-visibility.ts).
          visibleTaskCondition(user.id),
        )
      )
      // Tasks with the same sort_order stay in the order they were made in, as on that route.
      .orderBy(tasks.sort_order, tasks.number);

    // Fetch creator names alongside co-assignees, then labels alongside subtask counts, then avatar addresses (at most 2 reads in flight).
    const taskIds = result.map((t) => t.id);
    if (taskIds.length === 0) {
      return c.json([]);
    }
    const creatorIds = [...new Set(result.map((t) => t.created_by))];
    const [creatorRows, additionalMap] = await Promise.all([
      db.select({ id: users.id, name: users.name })
        .from(users)
        .where(inArray(users.id, creatorIds)),
      additionalAssigneesByTask(taskIds, {
        orgId: user.org_id,
        userId: user.id,
        projectIds: [projectId],
        context: c,
        hydrateAvatars: false,
      }),
    ]);
    const creatorMap = new Map(creatorRows.map((u) => [u.id, u.name]));
    const [labelsMap, subtaskCounts] = await Promise.all([
      getLabelsForTasks(taskIds),
      db.select({
        parent_task_id: tasks.parent_task_id,
        total: sql<number>`count(*)::int`,
        done: sql<number>`count(*) filter (where ${tasks.status} = 'done')::int`,
      })
        .from(tasks)
        .where(
          and(
            inArray(tasks.parent_task_id, taskIds),
            eq(tasks.org_id, user.org_id),
            eq(tasks.is_deleted, false),
            visibleTaskSql(user.id),
          )
        )
        .groupBy(tasks.parent_task_id),
    ]);
    const subtaskCountMap = new Map(
      subtaskCounts.map((s) => [s.parent_task_id, { total: s.total, done: s.done }]),
    );

    const hydratedResult = await hydrateTaskListAvatars(c, result, additionalMap);
    const tasksWithExtras = hydratedResult.map((t) => ({
      ...t,
      additional_assignees: additionalMap.get(t.id) ?? [],
      creator_name: creatorMap.get(t.created_by) ?? null,
      labels: labelsMap.get(t.id) ?? [],
      project_prefix: project.prefix,
      subtask_count: subtaskCountMap.get(t.id)?.total ?? 0,
      subtask_done_count: subtaskCountMap.get(t.id)?.done ?? 0,
    }));

    return c.json(tasksWithExtras);
  } catch (err) {
    console.error('Failed to fetch project tasks:');
    return c.json({ error: 'Failed to fetch tasks', code: 'INTERNAL_ERROR' }, 500);
  }
});

/**
 * Shared task-creation logic used by both the root POST /api/tasks and the
 * path-param POST /api/tasks/project/:projectId routes.
 */
const INVALID_SOURCE_MESSAGE = { error: 'source_message_id must reference a visible message', code: 'VALIDATION_ERROR' } as const;

async function createTaskForProject(
  data: z.infer<typeof createTaskSchema>,
  projectId: string,
  orgId: string,
  userId: string,
  requestKey?: string,
): Promise<{
  task: Record<string, any>;
  project: { prefix: string; name: string };
  agentDispatchNotice?: TaskDispatchNotice | null;
}> {
  // Verify project belongs to org
  const [project] = await db.select()
    .from(projects)
    .where(
      and(
        eq(projects.id, projectId),
        eq(projects.org_id, orgId),
        // A guest cannot create a task in a project they cannot see
        // (lib/project-visibility.ts): it answers like a missing project.
        visibleProjectSql(userId),
      )
    )
    .limit(1);

  if (!project) {
    throw Object.assign(new Error('Project not found'), { code: 'NOT_FOUND' });
  }
  const refusal = await taskAddRefusal(orgId, userId, projectId);
  if (refusal) throw new NativeCreateError(refusal.error, refusal.code, 403);

  const assigneeId = await validateAssignableAssigneeId(data.assignee_id, orgId, userId);
  if (data.assignee_id !== undefined && assigneeId === undefined) {
    throw new AssigneeRefusedError(await assigneeRefusal(data.assignee_id, orgId, { visibleTo: userId }));
  }

  if (data.source_message_id && !await loadMessageForMember(data.source_message_id, userId, orgId)) {
    throw Object.assign(new Error('Invalid source message'), { code: 'INVALID_SOURCE_MESSAGE' });
  }

  const parentTaskId = normalizeTaskParentId(data.parent_task_id);
  if (parentTaskId) {
    const refusal = await taskLinkRefusal(parentTaskId, orgId, userId);
    if (refusal?.status === 409) throw new ProjectDeletedError();
    if (refusal) throw new TaskParentNotFoundError();
  }

  const initialAssignmentRevisionId = assigneeId ? crypto.randomUUID() : null;
  const sanitizedCreateMetadata = stripReservedAssignmentRevisionKey(data.metadata ?? undefined);
  const createMetadata = initialAssignmentRevisionId
    ? withTaskAssignmentRevision(sanitizedCreateMetadata, initialAssignmentRevisionId)
    : sanitizedCreateMetadata;

  const { value: task, replayed } = await nativeCreate({
    orgId, userId, operation: `task:${projectId}`, key: requestKey, payload: data,
    replay: async (tx, id) => (await tx.select().from(tasks).where(and(eq(tasks.id, id), eq(tasks.org_id, orgId), eq(tasks.project_id, projectId), eq(tasks.created_by, userId), eq(tasks.is_deleted, false))).limit(1))[0],
    create: async (tx) => {
    if (parentTaskId) {
      await holdAndValidateTaskParentForCreate(tx, {
        orgId,
        userId,
        parentTaskId,
        assigneeId,
      });
    }
    const created = await createNativeTask(tx, { ...data, metadata: createMetadata, org_id: orgId, project_id: projectId, user_id: userId, assignee_id: assigneeId, parent_task_id: parentTaskId });
    // A person tagged in the new task's description is told without a separate action.
    if (typeof created.description === 'string') {
      await enqueueSavedNativeMentionPublication(tx, { orgId, userId }, { kind: 'task', id: created.id }, created.description, { previous: null });
    }
    return created;
  } });
  if (replayed) {
    const replayedTask = await withoutHiddenParent(task, orgId, userId);
    const replayedNotice = await taskDispatchNotice(readTaskDispatchNotice(task.metadata), {
      orgId, assignedBy: userId, assigneeUserId: task.assignee_id, replay: true,
    });
    return { task: replayedTask, project, agentDispatchNotice: replayedNotice };
  }
  const taskNumber = task.number;

  // Members reload task content through the audience-checked reads.
  emitOrgTaskEvent(orgId, 'task:created', { id: task.id, project_id: task.project_id });

  // Notify assignee if different from creator
  if (task!.assignee_id && task!.assignee_id !== userId) {
    try {
      const [creatorUser] = await db.select({ name: users.name }).from(users).where(eq(users.id, userId)).limit(1);
      const taskId_str = `${project.prefix}-${taskNumber}`;
      const notification = await createNotificationIfAllowed({
        org_id: orgId,
        user_id: task!.assignee_id,
        type: 'task_assigned',
        title: `${await noticeSenderName(orgId, { id: userId, name: creatorUser?.name }, task!.assignee_id)} assigned you ${taskId_str}`,
        body: task!.title,
        link: `/tasks?task=${taskId_str}`,
        metadata: { task_id: task!.id },
      }, { channel: 'tasks' });
      if (notification) {
        emitToUser(notification.org_id, task!.assignee_id, 'notification:new', notification);
      }
    } catch {}
  }

  // If assignee is an agent employee, wake them up to work the task.
  let agentDispatch: Awaited<ReturnType<typeof dispatchAgentEmployeeTask>> | null = null;
  if (task!.assignee_id) {
    agentDispatch = await dispatchAgentEmployeeTask({
      taskId: task!.id,
      orgId,
      assigneeUserId: task!.assignee_id,
      assignedBy: userId,
      ...(initialAssignmentRevisionId
        ? { assignmentRevisionId: initialAssignmentRevisionId, persistedRevision: true }
        : {}),
    });
  }

  // Enqueue duplicate detection job (skip for subtasks)
  if (!parentTaskId) {
    try {
      await enqueue(QUEUE_NAMES.AGENT_JOBS, 'duplicate-detect', {
        taskId: task!.id,
        title: task!.title,
        projectId,
        orgId,
      });
    } catch (err) {
      console.error('Failed to enqueue duplicate-detect:');
    }
  }

  const agentDispatchNotice = await taskDispatchNotice(agentDispatch, { orgId, assignedBy: userId, assigneeUserId: task!.assignee_id });
  if (requestKey && agentDispatchNotice && task.assignee_id && initialAssignmentRevisionId) {
    try {
      await persistTaskDispatchNoticeIfCurrent({
        taskId: task.id,
        orgId,
        expectedAssigneeUserId: task.assignee_id,
        expectedAssignmentRevisionId: initialAssignmentRevisionId,
        notice: agentDispatchNotice,
      });
    } catch {
      console.error('Failed to persist agent dispatch notice on task creation.');
    }
  }
  return { task: withoutTaskAssignmentMetadata(task), project, agentDispatchNotice };
}

// POST /api/tasks — root endpoint for REST discoverability.
// Accepts project_id in the request body; otherwise identical to the
// path-param variant below. This is the canonical entry point for
// third-party clients (MCP, scripts, integrations).
taskRoutes.post('/', async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json();

    // Validate project_id presence and UUID format before running the full schema.
    if (!body?.project_id) {
      return c.json({ error: 'project_id required', code: 'VALIDATION_ERROR' }, 400);
    }

    const parsed = createTaskWithProjectSchema.safeParse(body);
    if (!parsed.success) {
      // Surface a specific message for bad project_id UUID format.
      const projectIdError = parsed.error.issues.find((i) => i.path[0] === 'project_id');
      if (projectIdError) {
        return c.json({ error: 'project_id required', code: 'VALIDATION_ERROR' }, 400);
      }
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    const { project_id: projectId, ...taskData } = parsed.data;

    try {
      const { task, project, agentDispatchNotice } = await createTaskForProject(taskData, projectId, user.org_id, user.id, nativeCreateKey(c.req.header('Idempotency-Key')));
      return c.json({
        ...task,
        project_prefix: project.prefix,
        project_name: project.name,
        ...(agentDispatchNotice ? { agent_dispatch_notice: agentDispatchNotice } : {}),
      }, 201);
    } catch (err: any) {
      if (err instanceof NativeCreateError) throw err;
      if (err?.code === 'NOT_FOUND') {
        return c.json({ error: 'Project not found', code: 'NOT_FOUND' }, 404);
      }
      if (err?.code === 'INVALID_SOURCE_MESSAGE') {
        return c.json(INVALID_SOURCE_MESSAGE, 400);
      }
      throw err;
    }
  } catch (err) {
    if (err instanceof NativeCreateError) return c.json({ error: err.message, code: err.code }, err.status);
    if (err instanceof AssigneeRefusedError) return c.json(err.refusal.body, err.refusal.status);
    console.error('Failed to create task:');
    return c.json({ error: 'Failed to create task', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/tasks/project/:projectId — create task (path-param variant, kept
// for backwards compatibility with existing clients).
taskRoutes.post('/project/:projectId', async (c) => {
  try {
    const user = c.get('user');
    const projectId = c.req.param('projectId');
    const body = await c.req.json();
    const parsed = createTaskSchema.safeParse(body);

    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    try {
      const { task, project, agentDispatchNotice } = await createTaskForProject(parsed.data, projectId, user.org_id, user.id, nativeCreateKey(c.req.header('Idempotency-Key')));
      return c.json({
        ...task,
        project_prefix: project.prefix,
        project_name: project.name,
        ...(agentDispatchNotice ? { agent_dispatch_notice: agentDispatchNotice } : {}),
      }, 201);
    } catch (err: any) {
      if (err instanceof NativeCreateError) throw err;
      if (err?.code === 'NOT_FOUND') {
        return c.json({ error: 'Project not found', code: 'NOT_FOUND' }, 404);
      }
      if (err?.code === 'INVALID_SOURCE_MESSAGE') {
        return c.json(INVALID_SOURCE_MESSAGE, 400);
      }
      throw err;
    }
  } catch (err) {
    if (err instanceof NativeCreateError) return c.json({ error: err.message, code: err.code }, err.status);
    if (err instanceof AssigneeRefusedError) return c.json(err.refusal.body, err.refusal.status);
    console.error('Failed to create task:');
    return c.json({ error: 'Failed to create task', code: 'INTERNAL_ERROR' }, 500);
  }
});

// PATCH /api/tasks/:id — update task
/** How long a saved description waits before the people tagged in it are told. */
export const TASK_DESCRIPTION_PUBLISH_DELAY_MS = 8_000;

taskRoutes.patch('/:id', async function changeTask(c): Promise<Response> {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');
    const body = await c.req.json();
    const parsed = updateTaskSchema.safeParse(body);

    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    const found = await getVisibleTaskWithProject(taskId, user.org_id, user.id);
    // A deleted task can still be read, not changed.
    if (!found || found.task.is_deleted) {
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }
    const { task: existingTask, project } = found;

    // Task 0.6 — reject cross-project moves.
    // Cross-references (PREFIX-N) are keyed to the project. Changing project_id
    // would silently break every chat message / comment / wiki citation that
    // references the task. Safer default: reject, and require delete+recreate.
    // Zod strips project_id above, but we re-check the raw body in case a
    // caller bypasses Zod or we later add passthrough.
    if (
      body &&
      typeof body === 'object' &&
      'project_id' in body &&
      body.project_id !== undefined &&
      body.project_id !== existingTask.project_id
    ) {
      return c.json(
        {
          error: 'Project change is not supported — delete and recreate the task in the target project',
          code: 'PROJECT_CHANGE_UNSUPPORTED',
        },
        400,
      );
    }

    const order = parsed.data.order;
    const who = { orgId: user.org_id, userId: user.id };
    const outdated = order ? taskChangeOrder.later(who, order, taskId, orderedThings(parsed.data)) : new Set<string>();
    if (outdated.size > 0) {
      // The rest of the change is still wanted.
      withoutThings(parsed.data, outdated);
      const { expected_updated_at: _version, expected: _expected, order: _order, ...rest } = parsed.data;
      if (Object.keys(rest).length === 0) return c.json({ error: 'You changed this again later', code: 'CHANGED_LATER' }, 409);
    }

    let expectedUpdatedAt: Date | null = null;
    if (parsed.data.expected_updated_at !== undefined) {
      expectedUpdatedAt = new Date(parsed.data.expected_updated_at);
      if (Number.isNaN(expectedUpdatedAt.getTime())) {
        return c.json({ error: 'Invalid expected_updated_at', code: 'VALIDATION_ERROR' }, 400);
      }
    }

    // Task 4.11 — shallow-merge custom field updates into existing metadata
    // so the UI can PATCH a single field without clobbering the others.
    // Pass null explicitly to clear all custom fields while preserving the
    // server-owned assignment revision token.
    const metadataPatch = parsed.data.metadata;
    const computeMergedMetadata = (current: unknown, nextRevisionId: string | null) => {
      const base = metadataPatch !== undefined
        ? mergeTaskMetadataPreservingAssignmentRevision(current, metadataPatch)
        : (current && typeof current === 'object' && !Array.isArray(current)
            ? { ...(current as Record<string, unknown>) }
            : null);
      return nextRevisionId
        ? withTaskAssignmentRevision(base, nextRevisionId)
        : base;
    };
    // Seeing a task is not deciding who else does: changing its audience
    // (taskAudienceChanged) needs its creator, its project's lead, or an owner
    // or admin. Checked here, and again against the row as locked for the
    // write (below), so an edit made while someone else changes the audience
    // can neither undo that change nor make one of its own unchecked.
    // Inside the write's transaction, `executor` is that transaction, so the
    // lookups use the connection that already holds the row lock, and the role
    // is read again: it can have been taken away while the change waited.
    const mayChangeAudience = async (executor: Pick<typeof db, 'select'> = db) => {
      const [lead] = await executor.select({ lead_id: projects.lead_id }).from(projects)
        .where(eq(projects.id, existingTask.project_id)).limit(1);
      const [member] = await executor.select({ role: orgMembers.role }).from(orgMembers)
        .where(and(eq(orgMembers.org_id, user.org_id), eq(orgMembers.user_id, user.id), eq(orgMembers.is_active, true)))
        .limit(1);
      return canChangeTaskAudience(user, existingTask, lead?.lead_id, member?.role ?? null);
    };
    /** What this change would do to who sees the task is not this person's to decide. Asked before anything is compared. */
    const audienceRefusedFor = async (current: unknown, executor?: Pick<typeof db, 'select'>) => metadataPatch !== undefined
      && taskAudienceChanged(current, computeMergedMetadata(current, null)) && !await mayChangeAudience(executor);
    const audienceRefusal = () => c.json({ error: 'Only the task\'s creator, its project\'s lead, or an owner or admin can change who sees it', code: 'FORBIDDEN' }, 403);
    if (await audienceRefusedFor(existingTask.metadata)) return audienceRefusal();

    if (expectedUpdatedAt && expectedUpdatedAt.getTime() !== existingTask.updated_at.getTime()) {
      return c.json({
        error: 'Task changed after it was loaded',
        code: 'TASK_STALE',
        current_task: await withoutHiddenParent(existingTask, user.org_id, user.id),
      }, 409);
    }

    // Not dates at all, whatever the task holds.
    for (const [field, name] of [['due_date', 'due date'], ['start_date', 'start date']] as const) {
      const date = parsed.data[field];
      if (date && isNaN(new Date(date).getTime())) return c.json({ error: `Invalid ${name}`, code: 'VALIDATION_ERROR' }, 400);
    }

    // Checked again under the row lock of the write, below.
    const expected = parsed.data.expected;
    if (expected && !expectedFitsChange(expected, parsed.data)) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }
    const fieldChanged = (current: Record<string, unknown>) => c.json({ error: 'This was changed by someone else meanwhile', code: 'FIELD_CHANGED', current }, 409);
    const unexpected = expected && unexpectedTaskValues(existingTask, expected, parsed.data);
    if (unexpected) return fieldChanged(unexpected);

    // A field that names its values, or its place in the order, is compared under the row lock: it may have been changed
    // since it was read here.
    const compared: Record<string, unknown> = { ...(order && Object.fromEntries(orderedThings(parsed.data).map((thing) => [thing, true]))), ...expected };
    const changes = (field: 'title' | 'status' | 'priority') => parsed.data[field] !== undefined
      && (Object.hasOwn(compared, field) || parsed.data[field] !== existingTask[field]);
    const updateData: Record<string, any> = {};
    const activityEntries: { action: string; field: string; old_value: string | null; new_value: string | null }[] = [];

    if (parsed.data.title !== undefined && changes('title')) {
      updateData.title = parsed.data.title;
      activityEntries.push({ action: 'title_changed', field: 'title', old_value: existingTask.title, new_value: parsed.data.title });
    }

    if (parsed.data.description !== undefined && parsed.data.description !== existingTask.description) {
      updateData.description = parsed.data.description;
      activityEntries.push({ action: 'description_changed', field: 'description', old_value: existingTask.description ?? null, new_value: parsed.data.description });
    }

    let resolvedStatusConfig: Awaited<ReturnType<typeof getProjectResolvedConfig>> | null = null;
    if (parsed.data.status !== undefined && changes('status')) {
      resolvedStatusConfig = await getProjectResolvedConfig(existingTask.project_id);
      if (parsed.data.status !== existingTask.status && !isValidTransition(existingTask.status, parsed.data.status, resolvedStatusConfig)) {
        return c.json({
          error: 'Invalid status transition',
          code: 'INVALID_TRANSITION',
          current_status: existingTask.status,
          requested_status: parsed.data.status,
          allowed_next_statuses: allowedNextStatuses(existingTask.status, resolvedStatusConfig),
        }, 400);
      }
      updateData.status = parsed.data.status;
      activityEntries.push({ action: 'status_changed', field: 'status', old_value: existingTask.status, new_value: parsed.data.status });
    }

    if (parsed.data.priority !== undefined && changes('priority')) {
      updateData.priority = parsed.data.priority;
      activityEntries.push({ action: 'priority_changed', field: 'priority', old_value: existingTask.priority, new_value: parsed.data.priority });
    }

    // Re-sending the current assignee is no change, so it is not validated
    // again: an edit by a guest who cannot see that person still saves.
    const keepsAssignee = typeof parsed.data.assignee_id === 'string'
      && parsed.data.assignee_id.trim() === existingTask.assignee_id;
    const namesAssignee = Object.hasOwn(compared, 'assignee_id');
    /** Why that person cannot be given the task again, should somebody else have it by then. */
    let keptOnly: Awaited<ReturnType<typeof assigneeRefusal>> | null = null;
    if (parsed.data.assignee_id !== undefined && (!keepsAssignee || namesAssignee)) {
      let newAssignee = await validateAssignableAssigneeId(parsed.data.assignee_id, user.org_id, user.id);
      if (newAssignee === undefined) {
        const refusal = await assigneeRefusal(parsed.data.assignee_id, user.org_id, { visibleTo: user.id });
        if (!keepsAssignee) return c.json(refusal.body, refusal.status);
        keptOnly = refusal;
        newAssignee = existingTask.assignee_id;
      }
      if (namesAssignee || newAssignee !== existingTask.assignee_id) {
        updateData.assignee_id = newAssignee;
        activityEntries.push({ action: 'assigned', field: 'assignee_id', old_value: existingTask.assignee_id ?? null, new_value: newAssignee });
      }
    }

    if (parsed.data.due_date !== undefined) {
      const newDueDate = parsed.data.due_date ? new Date(parsed.data.due_date) : null;
      updateData.due_date = newDueDate;
      activityEntries.push({
        action: 'due_date_changed',
        field: 'due_date',
        old_value: existingTask.due_date?.toISOString() ?? null,
        new_value: newDueDate?.toISOString() ?? null,
      });
    }

    if (parsed.data.start_date !== undefined) {
      const newStartDate = parsed.data.start_date ? new Date(parsed.data.start_date) : null;
      updateData.start_date = newStartDate;
    }

    if (parsed.data.estimation !== undefined) {
      updateData.estimation = parsed.data.estimation;
    }

    let nextLabelIds: string[] | undefined;
    let labelsChanged = false;
    if (parsed.data.label_ids !== undefined) {
      nextLabelIds = [...new Set(parsed.data.label_ids)];
      const validLabels = nextLabelIds.length
        ? await db.select({ id: labels.id }).from(labels).where(and(eq(labels.org_id, user.org_id), inArray(labels.id, nextLabelIds),
          labelToAddSql(await peopleViewer(user.org_id, user.id))))
        : [];
      if (validLabels.length !== nextLabelIds.length) {
        return c.json({ error: 'One or more labels are invalid', code: 'INVALID_LABEL' }, 400);
      }
      const currentLabels = await db.select({ id: taskLabels.label_id }).from(taskLabels).where(eq(taskLabels.task_id, taskId));
      const currentIds = currentLabels.map((label) => label.id).sort();
      labelsChanged = currentIds.join(',') !== [...nextLabelIds].sort().join(',');
      if (labelsChanged) {
        updateData.updated_at = new Date();
        activityEntries.push({ action: 'labels_changed', field: 'labels', old_value: currentIds.join(','), new_value: nextLabelIds.join(',') });
      }
    }

    if (parsed.data.sort_order !== undefined) {
      updateData.sort_order = parsed.data.sort_order;
    }
    const afterTaskId = parsed.data.after_task_id;
    // Until the write works out the place.
    if (afterTaskId !== undefined) updateData.sort_order = existingTask.sort_order;

    const parentRequested = parsed.data.parent_task_id !== undefined;
    const requestedParentId = parentRequested ? normalizeTaskParentId(parsed.data.parent_task_id) : null;
    if (parentRequested) {
      if (requestedParentId) {
        const refusal = await taskLinkRefusal(requestedParentId, user.org_id, user.id);
        if (refusal) return c.json(refusal.body, refusal.status);
      }
      const previous = existingTask.parent_task_id;
      const oldLink = previous && previous !== requestedParentId ? await taskLinkRefusal(previous, user.org_id, user.id) : null;
      if (oldLink?.status === 409) return c.json(oldLink.body, oldLink.status);
      updateData.parent_task_id = requestedParentId;
    }

    if (parsed.data.recurrence !== undefined) {
      updateData.recurrence = parsed.data.recurrence;
    }

    if (metadataPatch !== undefined) updateData.metadata = computeMergedMetadata(existingTask.metadata, null);

    // Task 0.6 — project_id moves are rejected earlier in the handler with
    // 400 PROJECT_CHANGE_UNSUPPORTED. If a same-project project_id slipped
    // through, Zod has already stripped it from parsed.data, so there's
    // nothing to handle here.

    if (Object.keys(updateData).length === 0) {
      // Re-sending the current assignee with no other field changes is an
      // idempotent no-op: return the current task without writing or advancing
      // the assignment revision so pending work stays intact.
      if (parsed.data.assignee_id !== undefined && keepsAssignee) {
        return c.json(await withoutHiddenParent(existingTask, user.org_id, user.id));
      }
      return c.json({ error: 'No fields to update', code: 'NO_CHANGE' }, 400);
    }

    let updatedTask: (typeof tasks.$inferSelect | typeof existingTask) | null = null;
    let audienceRefused = false;
    let taskDeleted = false;
    let projectDeleted = false;
    let unexpectedNow: Record<string, unknown> | null = null;
    let assigneeRefused = false;
    let noChange = false;
    let overtaken = false;
    /** What was sent and not written: something later was chosen, or the task held it already. */
    let unchangedFields = [...outdated];
    let endTurn: (() => void) | undefined;
    let movedOn: PlacedTask[] = [];
    let movedOnSeen: PlacedTask[] = [];
    let nextTask: SpawnNextRecurringTaskResult | undefined;
    const invalidStatusTransition: { value: { current_status: string; requested_status: string; allowed_next_statuses: string[] } | null } = { value: null };
    const assigneeRequestedChange = 'assignee_id' in updateData;
    let assigneeActuallyChanged = assigneeRequestedChange;
    const statusRequestedChange = updateData.status !== undefined;
    let committedAssignmentRevisionId: string | null = null;
    // Telling others about the new status is a job written with the change. It
    // is held while the request still does what comes first: closing Inbox
    // items, handing the task to its agent.
    const statusActivityId = crypto.randomUUID();
    const statusNoticeId = crypto.randomUUID();
    let heldEffectsJobId: string | null = null;
    let heldRuleJobIds: string[] = [];
    let statusLines: Awaited<ReturnType<typeof writeTaskStatusLines>> = [];
    const writeActivity = async (executor: Pick<typeof db, 'insert'>) => {
      if (activityEntries.length === 0) return;
      await executor.insert(taskActivity).values(
        activityEntries.map((entry) => ({
          id: entry.action === 'status_changed' ? statusActivityId : crypto.randomUUID(),
          org_id: user.org_id,
          task_id: taskId,
          user_id: user.id,
          action: entry.action,
          field: entry.field,
          old_value: entry.old_value,
          new_value: entry.new_value,
          // Under the task's row lock, so the rows of one task are in the order of its changes.
          created_at: sql`statement_timestamp()`,
        }))
      );
    };
    // A person tagged in a saved description is told without a separate
    // action. The description autosaves as the person types, so the
    // publication waits; a later save replaces the content and the earlier
    // publication stops at its content check, so only the save after a pause
    // tells anyone.
    const publishDescription = typeof updateData.description === 'string';
    const effectiveRecurrence = updateData.recurrence !== undefined ? updateData.recurrence : existingTask.recurrence;
    const recurrenceAssigneeId = statusRequestedChange && isRecurrenceTerminalStatus(updateData.status) && effectiveRecurrence
      ? existingTask.assignee_id
      : null;
    updatedTask = await runWithHeldAccounts(
      (fn) => db.transaction(fn),
      [user.id, typeof updateData.assignee_id === 'string' ? updateData.assignee_id : null, recurrenceAssigneeId],
      async (tx, held, needAccounts) => {
        if (parentRequested) {
          await lockTaskParentHierarchy(tx, user.org_id);
        }
        const column: typeof existingTask.status = updateData.status ?? existingTask.status;
        const placed = afterTaskId === undefined || requestedParentId !== null ? undefined : await lockTaskPlaceAfter(tx, {
          orgId: user.org_id, projectId: existingTask.project_id, taskId, status: column, afterId: afterTaskId, userId: user.id,
        });
        // Read again with the task held, so that it is not deleted or closed to this person before anything is written.
        const stillTheirs = async () => {
          const open = (await tasksStillOpen(tx, user.org_id, user.id, [taskId])).get(taskId);
          projectDeleted = open?.project_deleted === true;
          return Boolean(open) && !projectDeleted;
        };
        // The column is not the one the person saw.
        if (placed === null) {
          taskDeleted = !await stillTheirs();
          return null;
        }
        const lockIds = requestedParentId && requestedParentId !== taskId ? [taskId, requestedParentId] : [taskId];
        const lockQuery = tx.select()
          .from(tasks)
          .where(and(inArray(tasks.id, lockIds), eq(tasks.org_id, user.org_id), eq(tasks.is_deleted, false)));
        // The next repeating task waits for its project below, and whoever holds that may be adding a subtask here.
        const lockedRows = lockIds.length > 1
          ? await lockQuery.orderBy(tasks.id).for('no key update')
          : await lockQuery.for('no key update');
        const lockedTask = lockedRows.find((row) => row.id === taskId);
        if (!lockedTask || lockedTask.is_deleted || !await stillTheirs()) {
          taskDeleted = true;
          return null;
        }
        const lockedRecurrence = updateData.recurrence !== undefined ? updateData.recurrence : lockedTask.recurrence;
        if (statusRequestedChange && isRecurrenceTerminalStatus(updateData.status) && lockedRecurrence
          && !assigneeRequestedChange && lockedTask.assignee_id && !held.has(lockedTask.assignee_id)) {
          needAccounts([lockedTask.assignee_id]);
        }
      if (order) {
        endTurn = await taskChangeOrder.turn([taskId]);
        overtaken = taskChangeOrder.later(who, order, taskId, orderedThings(parsed.data)).size > 0;
        if (overtaken) return null;
      }
      if (await audienceRefusedFor(lockedTask.metadata, tx)) {
        audienceRefused = true;
        return null;
      }
      if (expectedUpdatedAt && lockedTask.updated_at.getTime() !== expectedUpdatedAt.getTime()) {
        return null;
      }
      if (expected) {
        unexpectedNow = unexpectedTaskValues(lockedTask, expected, parsed.data);
        if (unexpectedNow) return null;
      }
      if (expected || order) {
        unchangedFields = [...outdated, ...heldThings(lockedTask, orderedThings(parsed.data), parsed.data)];
        // Of the same change sent twice at once, one is written.
        for (const field of alreadyHeldFields(lockedTask, compared, parsed.data)) {
          if (field === 'status' || field === 'assignee_id') continue; // Below.
          delete updateData[field];
          const at = activityEntries.findIndex((entry) => entry.field === field);
          if (at >= 0) activityEntries.splice(at, 1);
        }
        for (const entry of activityEntries) {
          const held = Object.hasOwn(compared, entry.field) ? (lockedTask as Record<string, unknown>)[entry.field] : undefined;
          if (held !== undefined) entry.old_value = held instanceof Date ? held.toISOString() : held as string | null;
        }
      }
      if (parentRequested) {
        if (requestedParentId) {
          const refusal = await taskLinkRefusal(requestedParentId, user.org_id, user.id, tx);
          if (refusal?.status === 409) throw new ProjectDeletedError();
          if (refusal) throw new TaskParentNotFoundError();
          await assertValidTaskParent(tx, { orgId: user.org_id, parentTaskId: requestedParentId, childTaskId: taskId });
        }
        const previousParentId = lockedTask.parent_task_id;
        const oldLink = previousParentId && previousParentId !== requestedParentId
          ? await taskLinkRefusal(previousParentId, user.org_id, user.id, tx)
          : null;
        if (oldLink?.status === 409) throw new ProjectDeletedError();
        // Clearing a parent looks the same whether it is absent, gone or hidden.
        const visibleParent = oldLink ? null : previousParentId;
        if (visibleParent !== requestedParentId) {
          activityEntries.push({ action: 'parent_changed', field: 'parent_task_id', old_value: visibleParent, new_value: requestedParentId });
        }
      }
      // Moved to another column meanwhile, or a subtask, which has no place on the board.
      const nextParentId = parentRequested ? requestedParentId : lockedTask.parent_task_id;
      if (afterTaskId !== undefined && (!placed || (updateData.status ?? lockedTask.status) !== column || nextParentId)) return null;
      if (statusRequestedChange) {
        if (updateData.status === lockedTask.status) {
          delete updateData.status;
          const statusIdx = activityEntries.findIndex((entry) => entry.action === 'status_changed' && entry.field === 'status');
          if (statusIdx >= 0) activityEntries.splice(statusIdx, 1);
        } else if (resolvedStatusConfig && !isValidTransition(lockedTask.status, updateData.status, resolvedStatusConfig)) {
          invalidStatusTransition.value = {
            current_status: lockedTask.status,
            requested_status: updateData.status,
            allowed_next_statuses: allowedNextStatuses(lockedTask.status, resolvedStatusConfig),
          };
          return null;
        } else {
          const statusEntry = activityEntries.find((entry) => entry.action === 'status_changed' && entry.field === 'status');
          if (statusEntry) statusEntry.old_value = lockedTask.status;
        }
      }
      let revisionForUpdate: string | null = null;
      if (assigneeRequestedChange) {
        if (updateData.assignee_id === lockedTask.assignee_id) {
          delete updateData.assignee_id;
          assigneeActuallyChanged = false;
          const assignedIdx = activityEntries.findIndex((entry) => entry.action === 'assigned' && entry.field === 'assignee_id');
          if (assignedIdx >= 0) activityEntries.splice(assignedIdx, 1);
        } else if (keptOnly || (updateData.assignee_id
          // Asked again: they may have left, or be closed to this person, while this waited.
          && !(await resolveAssignableAssigneeId(updateData.assignee_id, user.org_id, { visibleTo: user.id }, tx)))) {
          assigneeRefused = true;
          return null;
        } else {
          const assignedEntry = activityEntries.find((entry) => entry.action === 'assigned' && entry.field === 'assignee_id');
          if (assignedEntry) assignedEntry.old_value = lockedTask.assignee_id ?? null;
          revisionForUpdate = globalThis.crypto.randomUUID();
          committedAssignmentRevisionId = revisionForUpdate;
        }
      }
      if (metadataPatch !== undefined || revisionForUpdate !== null) {
        // Merged again, on the metadata as it is now.
        updateData.metadata = computeMergedMetadata(lockedTask.metadata, revisionForUpdate);
      }
      if (placed) {
        updateData.sort_order = placed.place;
        await writeMovedPlaces(tx, user.org_id, placed.moved);
        movedOn = placed.moved;
        movedOnSeen = await visibleMovedPlaces(tx, user.org_id, user.id, placed.moved);
      }
      if (Object.keys(updateData).length === 0 && !labelsChanged) {
        // The current assignee sent again is answered with the task, as above.
        noChange = Boolean(expected || order) && !keepsAssignee;
        return lockedTask;
      }
      const [updated] = await tx.update(tasks)
        .set(updateData)
        .where(and(eq(tasks.id, taskId), eq(tasks.org_id, user.org_id), eq(tasks.is_deleted, false)))
        .returning(CHANGED_TASK);
      if (!updated) {
        taskDeleted = true;
        return null;
      }
      if (assigneeActuallyChanged && updated.assignee_id) {
        await tx.delete(taskAssignees)
          .where(and(
            eq(taskAssignees.task_id, taskId),
            eq(taskAssignees.user_id, updated.assignee_id),
          ));
      }
      if (publishDescription && typeof updated.description === 'string') {
        await enqueueSavedNativeMentionPublication(tx, { orgId: user.org_id, userId: user.id },
          { kind: 'task', id: taskId }, updated.description,
          { delay: TASK_DESCRIPTION_PUBLISH_DELAY_MS, revision: crypto.randomUUID(), previous: lockedTask.description });
      }
      if (labelsChanged && nextLabelIds) {
        await tx.delete(taskLabels).where(eq(taskLabels.task_id, taskId));
        if (nextLabelIds.length) {
          await tx.insert(taskLabels).values(nextLabelIds.map((labelId) => ({ task_id: taskId, label_id: labelId })));
        }
      }
      await writeActivity(tx);
      // Finishing a repeating task and making the next one: both, or neither.
      nextTask = await spawnNextRecurringTaskIfNeeded({ task: updated, nextStatus: updateData.status, actorUserId: user.id }, tx);
      const ruleChanges: TaskRuleChange[] = [];
      if (typeof updateData.status === 'string') ruleChanges.push({ taskId, start: 'task.status_changed', status: updateData.status });
      if (assigneeActuallyChanged && updated.assignee_id) ruleChanges.push({ taskId, start: 'task.assigned' });
      const hold = ['done', 'cancelled'].includes(updateData.status) || assigneeActuallyChanged || parsed.data.due_date !== undefined;
      if (typeof updateData.status === 'string') {
        const jobId = await enqueueTaskStatusEffects(tx, {
          org_id: user.org_id,
          task_id: taskId,
          actor_user_id: user.id,
          old_status: lockedTask.status,
          new_status: updateData.status,
          assignee_id: updated.assignee_id,
          activity_id: statusActivityId,
          notice_id: statusNoticeId,
          rules_started: true,
        }, { hold });
        if (hold) heldEffectsJobId = jobId;
        statusLines = await writeTaskStatusLines(tx, {
          org_id: user.org_id,
          task_id: taskId,
          project_id: updated.project_id,
          task_key: `${project?.prefix ?? ''}-${updated.number}`,
          actor_user_id: user.id,
          new_status: updateData.status,
        });
      }
      const ruleJobIds = await startTaskRules(tx, { orgId: user.org_id, actorUserId: user.id, hold, changes: ruleChanges });
      if (hold) heldRuleJobIds = ruleJobIds;
      return updated;
      },
    ).then((changed) => {
      // Nothing is noted of a change that was refused.
      if (order && changed) taskChangeOrder.note(who, order, taskId, orderedThings(parsed.data));
      return changed;
    }).finally(() => endTurn?.());
    // Once more, without what is outdated by now.
    if (overtaken) return changeTask(c);

    // The row lock makes the version check and update one atomic operation.
    // A concurrent writer cannot slip between them and be overwritten.
    if (audienceRefused) return audienceRefusal();
    if (assigneeRefused) {
      const refusal = keptOnly ?? await assigneeRefusal(parsed.data.assignee_id, user.org_id, { visibleTo: user.id });
      return c.json(refusal.body, refusal.status);
    }
    if (noChange) return c.json({ error: 'No fields to update', code: 'NO_CHANGE' }, 400);
    if (invalidStatusTransition.value) {
      return c.json({
        error: 'Invalid status transition',
        code: 'INVALID_TRANSITION',
        ...invalidStatusTransition.value,
      }, 400);
    }
    if (projectDeleted) return c.json(PROJECT_DELETED, 409);
    if (taskDeleted) {
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }
    if (!updatedTask) {
      const currentTask = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
      if (unexpectedNow) {
        // Who may see the task can have changed with it.
        if (!currentTask) return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
        return fieldChanged(unexpectedNow);
      }
      return c.json({
        error: 'Task changed after it was loaded',
        code: 'TASK_STALE',
        current_task: currentTask ? await withoutHiddenParent(currentTask, user.org_id, user.id) : null,
      }, 409);
    }
    if (nextTask?.nextTaskId) emitOrgTaskEvent(user.org_id, 'task:created', { id: nextTask.nextTaskId, project_id: existingTask.project_id });

    if (
      (updateData.status && ['done', 'cancelled'].includes(updateData.status))
      || assigneeActuallyChanged
      || parsed.data.due_date !== undefined
    ) {
      await resolveAttentionBySource({
        orgId: user.org_id,
        sourceType: 'task',
        sourceId: taskId,
        resolution: updateData.status === 'done'
          ? 'task_completed'
          : updateData.status === 'cancelled'
            ? 'task_cancelled'
            : assigneeActuallyChanged
              ? 'task_reassigned'
              : 'task_due_date_changed',
        actorUserId: user.id,
        // A job whose hold ran out may have told the assignee already.
        exceptSourceEventId: `notification:${statusNoticeId}`,
      });
    }

    // Task 6.4 — dispatch mention notifications on description edits. With
    // native mentions on, a description tags people with the picker and the
    // save tells them (above); the plain-text "@name" alert is off there: it
    // filed a mention the Inbox cannot show, alerted on every autosave and
    // matched partial names.
    if (!nativeMentionsEnabled()
      && parsed.data.description !== undefined && parsed.data.description !== existingTask.description) {
      try {
        const [author] = await db.select({ name: users.name })
          .from(users).where(eq(users.id, user.id)).limit(1);
        const [proj] = await db.select({ prefix: projects.prefix })
          .from(projects).where(eq(projects.id, existingTask.project_id)).limit(1);
        await dispatchMentionNotifications({
          content: parsed.data.description,
          taskId,
          orgId: user.org_id,
          authorId: user.id,
          authorName: author?.name ?? null,
          taskPrefix: proj?.prefix ?? '',
          taskNumber: existingTask.number,
          surface: 'description',
        });
      } catch (err) {
        console.error('Description mention dispatch error:');
      }
    }

    // Notify assignee (if changed)
    let agentDispatchOnUpdate: Awaited<ReturnType<typeof dispatchAgentEmployeeTask>> | null = null;
    if (assigneeActuallyChanged) {
      const newAssignee = updateData.assignee_id;
      if (newAssignee && newAssignee !== user.id) {
        try {
          const [assignerUser] = await db.select({ name: users.name }).from(users).where(eq(users.id, user.id)).limit(1);
          const taskId_str = `${project?.prefix || ''}-${updatedTask!.number}`;
          const notification = await createNotificationIfAllowed({
            org_id: user.org_id,
            user_id: newAssignee,
            type: 'task_assigned',
            title: `${await noticeSenderName(user.org_id, { id: user.id, name: assignerUser?.name }, newAssignee)} assigned you ${taskId_str}`,
            body: updatedTask!.title,
            link: `/tasks?task=${taskId_str}`,
            metadata: { task_id: updatedTask!.id },
          }, { channel: 'tasks' });
          if (notification) {
            emitToUser(notification.org_id, newAssignee, 'notification:new', notification);
          }
        } catch {}
      }

      // If the new assignee is an AI agent, enqueue the agent worker
      if (newAssignee) {
        agentDispatchOnUpdate = await dispatchAgentEmployeeTask({
          taskId,
          orgId: user.org_id,
          assigneeUserId: newAssignee,
          assignedBy: user.id,
          ...(committedAssignmentRevisionId
            ? { assignmentRevisionId: committedAssignmentRevisionId, persistedRevision: true }
            : {}),
        });
      }
    }

    if (heldEffectsJobId) {
      // The change is saved; without the release the job runs when its hold is over.
      await releaseTaskStatusEffects(heldEffectsJobId, agentDispatchOnUpdate?.queued)
        .catch(() => console.warn('[tasks] status effects not released early'));
    }
    await releaseTaskRules(user.org_id, heldRuleJobIds)
      .catch(() => console.warn('[tasks] task rules not released early'));

    // Whoever has the task open sees the new text.
    if (updateData.description !== undefined) {
      emitOrgTaskEvent(user.org_id, 'task:description_changed', { id: taskId, project_id: existingTask.project_id });
    }

    // Lists show every other field, the status too: one event for the whole change.
    // A new assignee also marks the metadata, which is no change of what was sent.
    const listFields = Object.keys(updateData).filter((field) => field !== 'description' && field !== 'updated_at'
      && (field !== 'metadata' || metadataPatch !== undefined));
    if (labelsChanged) listFields.push('labels');
    if (listFields.length > 0) {
      emitOrgTaskEvent(user.org_id, 'task:updated', { id: taskId, project_id: existingTask.project_id, changed_fields: listFields });
    }
    if (movedOn.length > 0) {
      emitOrgTaskEvent(user.org_id, 'task:bulk_updated', { task_ids: movedOn.map((task) => task.id), project_id: existingTask.project_id, changed_fields: ['sort_order'] });
    }
    // Sent before the answer, so open rooms show them before what the person posts next.
    for (const line of statusLines) {
      await emitCurrentMessageToSpaceViewers(getIO(), line.space_id, 'message:new', line)
        .catch(() => console.warn('[tasks] live status line not sent'));
    }

    const agentDispatchNoticeOnUpdate = await taskDispatchNotice(agentDispatchOnUpdate, { orgId: user.org_id, assignedBy: user.id, assigneeUserId: updatedTask.assignee_id });
    return c.json({
      ...(await withoutHiddenParent(updatedTask, user.org_id, user.id)),
      project_prefix: project?.prefix ?? null,
      project_name: project?.name ?? null,
      ...(movedOnSeen.length > 0 ? { moved: movedOnSeen } : {}),
      ...(unchangedFields.length > 0 ? { unchanged_fields: unchangedFields } : {}),
      ...(agentDispatchNoticeOnUpdate ? { agent_dispatch_notice: agentDispatchNoticeOnUpdate } : {}),
    });
  } catch (err) {
    if (err instanceof NativeCreateError) {
      return c.json({ error: err.message, code: err.code }, err.status);
    }
    console.error('Failed to update task:');
    return c.json({ error: 'Failed to update task', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/tasks/:id — soft delete
taskRoutes.delete('/:id', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');

    const existingTask = await getVisibleTaskForOrg(taskId, user.org_id, user.id, true);
    if (!existingTask) {
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }

    const [member] = await db.select({ role: orgMembers.role })
      .from(orgMembers)
      .where(and(eq(orgMembers.org_id, user.org_id), eq(orgMembers.user_id, user.id)))
      .limit(1);

    if (!canDeleteTask(user, existingTask, member?.role ?? null)) {
      return c.json({ error: 'Only the person who made this task, its assignee, or an owner or admin can delete it', code: 'FORBIDDEN' }, 403);
    }

    const { lost } = await deleteTasksKeepingSubtasks([taskId], user.org_id, user.id);
    if (lost.length > 0) return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);

    return c.json({ success: true });
  } catch (err) {
    if (err instanceof ProjectDeletedError) return c.json({ error: err.message, code: err.code }, err.status);
    console.error('Failed to delete task:');
    return c.json({ error: 'Failed to delete task', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/tasks/:id/duplicate — duplicate a task
taskRoutes.post('/:id/duplicate', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');

    const original = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!original) {
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }

    const refusal = await taskAddRefusal(user.org_id, user.id, original.project_id);
    if (refusal) return c.json(refusal, 403);

    const [project] = await db.select({ prefix: projects.prefix, name: projects.name })
      .from(projects).where(eq(projects.id, original.project_id)).limit(1);

    const assignmentRevisionId = original.assignee_id ? crypto.randomUUID() : null;
    // A copy of a restricted task is hidden from the same people.
    const restriction = await restrictionForCopy(original);
    const { dup, copiedLabels } = await db.transaction(async (tx) => {
      const taskNumber = await reserveNextTaskNumber({
        projectId: original.project_id,
        orgId: user.org_id,
        executor: tx,
      });
      let [copy] = await tx.insert(tasks).values({
        org_id: user.org_id,
        project_id: original.project_id,
        number: taskNumber,
        title: original.title + ' (copy)',
        description: original.description,
        status: 'backlog',
        priority: original.priority,
        estimation: original.estimation,
        assignee_id: original.assignee_id ? sql`case when ${personalWorkAllowedSql({
          kind: 'seat', orgId: user.org_id, actor: user.id, userId: original.assignee_id,
        })} then ${original.assignee_id}::text else null end` : null,
        created_by: user.id,
        sort_order: newTaskPlaceSql(user.org_id, original.project_id),
        metadata: assignmentRevisionId ? withTaskAssignmentRevision(restriction, assignmentRevisionId) : restriction,
      }).returning();

      // Someone else's personal agent is left out as assignee, so name it as a viewer on a restricted copy.
      // Asked of the original as it is now: not one that has left the workspace, or no longer has the task.
      const [leftOut] = restriction && original.assignee_id && !copy!.assignee_id
        ? await tx.select({ user_id: orgMembers.user_id }).from(orgMembers)
          .innerJoin(tasks, and(eq(tasks.id, original.id), eq(tasks.assignee_id, orgMembers.user_id)))
          .where(and(eq(orgMembers.org_id, user.org_id), eq(orgMembers.user_id, original.assignee_id), eq(orgMembers.is_active, true)))
          .limit(1)
        : [];
      if (leftOut) {
        [copy] = await tx.update(tasks)
          .set({ metadata: taskRestrictionMetadata(restriction, [leftOut.user_id]) })
          .where(and(eq(tasks.id, copy!.id), eq(tasks.org_id, user.org_id)))
          .returning();
      }

      // Copy labels
      const copiedLabels = await tx.select({ id: labels.id, name: labels.name, color: labels.color })
        .from(taskLabels)
        .innerJoin(labels, and(eq(taskLabels.label_id, labels.id), eq(labels.org_id, user.org_id)))
        .where(eq(taskLabels.task_id, taskId))
        .orderBy(sql`lower(${nameOrderSql(labels.name)})`, labels.id);
      if (copiedLabels.length > 0) {
        await tx.insert(taskLabels).values(copiedLabels.map((label) => ({ task_id: copy!.id, label_id: label.id }))).onConflictDoNothing();
      }

      await tx.insert(taskActivity).values({ org_id: user.org_id, task_id: copy!.id, user_id: user.id, action: 'created' });
      await startTaskRules(tx, { orgId: user.org_id, actorUserId: user.id, changes: newTaskChanges([copy!]) });
      return { dup: copy!, copiedLabels };
    });

    // Members reload task content through the audience-checked reads.
    emitOrgTaskEvent(user.org_id, 'task:created', { id: dup.id, project_id: dup.project_id });

    // An agent hears about its copy as about a new task. Someone else's
    // personal agent is left out of it, and the person is told.
    let notice: TaskDispatchNotice | null = null;
    if (dup.assignee_id && assignmentRevisionId) {
      const dispatch = await dispatchAgentEmployeeTask({
        taskId: dup.id, orgId: user.org_id, assigneeUserId: dup.assignee_id, assignedBy: user.id, assignmentRevisionId, persistedRevision: true,
      });
      notice = await taskDispatchNotice(dispatch, { orgId: user.org_id, assignedBy: user.id, assigneeUserId: dup.assignee_id });
    } else if (original.assignee_id) {
      const why = await personalAgentLine(user.org_id, user.id, original.assignee_id) ?? PERSONAL_AGENT_REFUSAL;
      notice = { queued: false, reason: 'invoke_not_allowed', message: `${why} The copy has no assignee.` };
    }

    return c.json({
      ...withoutTaskAssignmentMetadata(dup),
      project_prefix: project?.prefix,
      project_name: project?.name,
      labels: copiedLabels,
      ...(notice ? { agent_dispatch_notice: notice } : {}),
    }, 201);
  } catch (err) {
    if (err instanceof ProjectDeletedError) return c.json({ error: err.message, code: err.code }, err.status);
    console.error('Failed to duplicate task:');
    return c.json({ error: 'Failed to duplicate task', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ═══ DEPENDENCY ROUTES ═══

// GET /api/tasks/:id/dependencies — get all dependencies for a task
taskRoutes.get('/:id/dependencies', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');

    const task = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!task) {
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }

    // Tasks this task blocks (this task is the source, type='blocks')
    const blocksRows = await db.select({
      id: taskRelationships.id,
      type: taskRelationships.type,
      task_id: tasks.id,
      task_number: tasks.number,
      task_title: tasks.title,
      task_status: tasks.status,
      task_priority: tasks.priority,
      task_assignee_id: tasks.assignee_id,
      project_prefix: projects.prefix,
      assignee_name: users.name,
    })
      .from(taskRelationships)
      .innerJoin(tasks, eq(taskRelationships.target_task_id, tasks.id))
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .leftJoin(users, eq(tasks.assignee_id, users.id))
      .where(
        and(
          eq(taskRelationships.source_task_id, taskId),
          eq(tasks.org_id, user.org_id),
          eq(tasks.is_deleted, false),
          visibleTaskSql(user.id),
        )
      );

    // Tasks that block this task (this task is the target, type='blocks')
    const blockedByRows = await db.select({
      id: taskRelationships.id,
      type: taskRelationships.type,
      task_id: tasks.id,
      task_number: tasks.number,
      task_title: tasks.title,
      task_status: tasks.status,
      task_priority: tasks.priority,
      task_assignee_id: tasks.assignee_id,
      project_prefix: projects.prefix,
      assignee_name: users.name,
    })
      .from(taskRelationships)
      .innerJoin(tasks, eq(taskRelationships.source_task_id, tasks.id))
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .leftJoin(users, eq(tasks.assignee_id, users.id))
      .where(
        and(
          eq(taskRelationships.target_task_id, taskId),
          eq(tasks.org_id, user.org_id),
          eq(tasks.is_deleted, false),
          visibleTaskSql(user.id),
        )
      );

    // Separate into blocks/blocked_by/relates_to
    const blocks = blocksRows
      .filter((r) => r.type === 'blocks')
      .map((r) => ({
        relationship_id: r.id,
        task_id: r.task_id,
        number: r.task_number,
        title: r.task_title,
        status: r.task_status,
        priority: r.task_priority,
        assignee_name: r.assignee_name,
        project_prefix: r.project_prefix,
      }));

    const blocked_by = blockedByRows
      .filter((r) => r.type === 'blocks')
      .map((r) => ({
        relationship_id: r.id,
        task_id: r.task_id,
        number: r.task_number,
        title: r.task_title,
        status: r.task_status,
        priority: r.task_priority,
        assignee_name: r.assignee_name,
        project_prefix: r.project_prefix,
      }));

    const relates_to = [
      ...blocksRows.filter((r) => r.type === 'relates_to'),
      ...blockedByRows.filter((r) => r.type === 'relates_to'),
    ].map((r) => ({
      relationship_id: r.id,
      task_id: r.task_id,
      number: r.task_number,
      title: r.task_title,
      status: r.task_status,
      priority: r.task_priority,
      assignee_name: r.assignee_name,
      project_prefix: r.project_prefix,
    }));

    return c.json({ blocks, blocked_by, relates_to });
  } catch (err) {
    console.error('Failed to fetch dependencies:');
    return c.json({ error: 'Failed to fetch dependencies', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/tasks/:id/dependencies — create a dependency
taskRoutes.post('/:id/dependencies', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');
    const body = await c.req.json();
    const parsed = createDependencySchema.safeParse(body);

    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    const task = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!task) {
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }

    const refusal = await taskLinkRefusal(parsed.data.target_task_id, user.org_id, user.id);
    if (refusal) return c.json(refusal.body, refusal.status);

    // Prevent self-referencing
    if (taskId === parsed.data.target_task_id) {
      return c.json({ error: 'Cannot create dependency to self', code: 'VALIDATION_ERROR' }, 400);
    }

    let source_task_id = taskId;
    let target_task_id = parsed.data.target_task_id;
    let type = parsed.data.type as string;

    // Normalize: if type is 'blocked_by', flip the direction and store as 'blocks'
    if (type === 'blocked_by') {
      source_task_id = parsed.data.target_task_id;
      target_task_id = taskId;
      type = 'blocks';
    }

    // Task 2.7 — reject cycles in the blocks graph before inserting.
    // relates_to / duplicates are semantic pointers and cannot form cycles.
    if (type === 'blocks') {
      const cycle = await detectBlocksCycle(source_task_id, target_task_id, user.org_id);
      if (cycle) {
        return c.json(
          { error: 'Would create a circular dependency', code: 'DEPENDENCY_CYCLE' },
          400,
        );
      }
    }

    const rel = await addTaskLink({
      source_task_id,
      target_task_id,
      type: type as 'blocks' | 'blocked_by' | 'relates_to' | 'duplicates',
    });
    if (!rel) return c.json({ error: 'Dependency already exists', code: 'CONFLICT' }, 409);

    // The lists show what a task waits for.
    if (type === 'blocks') await tellLinkChanged(user.org_id, rel);
    return c.json(rel, 201);
  } catch (err) {
    console.error('Failed to create dependency:');
    return c.json({ error: 'Failed to create dependency', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/tasks/:id/dependencies/:relationId — remove a dependency
taskRoutes.delete('/:id/dependencies/:relationId', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');
    const relationId = c.req.param('relationId');

    const task = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!task) {
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }

    const match = and(eq(taskRelationships.id, relationId), or(
      eq(taskRelationships.source_task_id, taskId), eq(taskRelationships.target_task_id, taskId),
    ));
    const [link] = await db.select().from(taskRelationships).where(match).limit(1);
    if (!link) return c.json({ error: 'Dependency not found', code: 'NOT_FOUND' }, 404);
    const otherId = link.source_task_id === taskId ? link.target_task_id : link.source_task_id;
    if (await inDeletedProject([otherId], user.org_id, user.id)) return c.json(PROJECT_DELETED, 409);

    const deleted = await db.delete(taskRelationships).where(match).returning();
    if (deleted.length === 0) {
      return c.json({ error: 'Dependency not found', code: 'NOT_FOUND' }, 404);
    }

    if (link.type === 'blocks') await tellLinkChanged(user.org_id, link);
    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to delete dependency:');
    return c.json({ error: 'Failed to delete dependency', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/tasks/:id/attachments — list files attached to a task, each with whether the caller may remove it
taskRoutes.get('/:id/attachments', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');

    const task = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!task) return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);

    const linkedResults = await db.select({
      id: files.id,
      filename: files.filename,
      mime_type: files.mime_type,
      size_bytes: files.size_bytes,
      storage_key: files.storage_key,
      created_at: files.created_at,
      uploaded_by: files.uploaded_by,
      /** The safety check refused it: nobody can open it. */
      refused: sql<boolean>`${files.processing_status} = 'blocked'`,
    }).from(taskAttachments)
      .innerJoin(files, and(
        eq(taskAttachments.file_id, files.id),
        eq(taskAttachments.org_id, files.org_id),
      ))
      .where(and(
        eq(taskAttachments.task_id, taskId),
        eq(taskAttachments.org_id, user.org_id),
      ))
      .orderBy(asc(taskAttachments.position), asc(taskAttachments.created_at));

    const linkedIds = new Set(linkedResults.map((file) => file.id));
    const legacyResults = await db.select({
      id: files.id,
      filename: files.filename,
      mime_type: files.mime_type,
      size_bytes: files.size_bytes,
      storage_key: files.storage_key,
      created_at: files.created_at,
      uploaded_by: files.uploaded_by,
      refused: sql<boolean>`${files.processing_status} = 'blocked'`,
    }).from(files)
      .where(and(eq(files.task_id, taskId), eq(files.org_id, user.org_id)))
      .orderBy(desc(files.created_at));

    const results = [
      ...linkedResults,
      ...legacyResults.filter((file) => !linkedIds.has(file.id)),
    ];

    const mayRemove = await taskAttachmentRemovalCheck(user, taskId);
    return c.json(results.map(({ uploaded_by, ...file }) => ({ ...file, can_remove: mayRemove(uploaded_by) })));
  } catch (err) {
    console.error('Failed to fetch task attachments:');
    return c.json({ error: 'Failed to fetch attachments', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/tasks/:id/attachments/:fileId — remove a file from this task:
// whoever added it, or a workspace owner or admin (lib/task-attachments.ts)
taskRoutes.delete('/:id/attachments/:fileId', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');

    const result = await removeTaskAttachment(user, taskId, c.req.param('fileId'));
    if (!result.removed) {
      return c.json({ error: result.missing === 'task' ? 'Task not found' : 'File not found', code: 'NOT_FOUND' }, 404);
    }

    emitOrgTaskEvent(user.org_id, 'task:updated', { id: taskId, project_id: result.projectId, changed_fields: ['attachments'] });

    if (result.storageKey) {
      try {
        await localFileStore.delete(result.storageKey);
      } catch {
        // The row is gone, so nobody can open the file; the bytes are left for an operator to clean.
        console.warn('Task file removed but its stored bytes still need cleanup:');
      }
    }
    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to remove task attachment:');
    return c.json({ error: 'Failed to remove file', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/tasks/:id/wiki-links — get wiki pages linked to this task
taskRoutes.get('/:id/wiki-links', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');

    const task = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!task) return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);

    const links = await db.select({
      citation_id: wikiCitations.id,
      page_id: wikiPages.id,
      slug: wikiPages.slug,
      title: wikiPages.title,
      type: wikiPages.type,
      summary: wikiPages.summary,
      confidence: wikiPages.confidence,
    }).from(wikiCitations)
      .innerJoin(wikiPages, eq(wikiCitations.page_id, wikiPages.id))
      .where(and(
        eq(wikiCitations.source_type, 'task'),
        eq(wikiCitations.source_id, taskId),
        eq(wikiPages.org_id, user.org_id),
        eq(wikiPages.is_deleted, false),
        visibleWikiPageCondition(user.id),
      ));
    return c.json({ wiki_links: links });
  } catch (err) {
    console.error('Failed to fetch task wiki links:');
    return c.json({ error: 'Failed to fetch wiki links', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/tasks/:id/wiki-links — link task to a wiki page
taskRoutes.post('/:id/wiki-links', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');
    const parsed = z.object({ slug: z.string().regex(/\S/) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'slug required', code: 'VALIDATION_ERROR' }, 400);
    const { slug } = parsed.data;

    const task = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!task) return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    if (slug.includes('\0')) return c.json({ error: 'Wiki page not found', code: 'NOT_FOUND' }, 404);

    // Hold the task, check it and the page again, and insert the link in one transaction.
    const refused = await db.transaction(async (tx) => {
      await holdAccount(tx, user.id);
      await tx.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.id, taskId), eq(tasks.org_id, user.org_id))).for('share');
      const open = (await tasksStillOpen(tx, user.org_id, user.id, [taskId])).get(taskId);
      if (!open) return { status: 404 as const, body: { error: 'Task not found', code: 'NOT_FOUND' } };
      if (open.project_deleted) return { status: 409 as const, body: PROJECT_DELETED };

      // Find a wiki page visible to this caller.
      const [page] = await tx.select({ id: wikiPages.id, scope: wikiPages.scope }).from(wikiPages)
        .where(and(
          eq(wikiPages.org_id, user.org_id),
          eq(wikiPages.slug, slug),
          eq(wikiPages.is_deleted, false),
          visibleWikiPageCondition(user.id),
        ))
        .limit(1);
      if (!page) return { status: 404 as const, body: { error: 'Wiki page not found', code: 'NOT_FOUND' } };
      if (!canWriteMemoryScope(open.role ?? user.role, page.scope)) {
        return { status: 403 as const, body: { error: GUEST_ORG_MEMORY_ERROR, code: GUEST_ORG_MEMORY_CODE } };
      }

      // Create citation (task → wiki page)
      await tx.insert(wikiCitations).values({
        org_id: user.org_id,
        page_id: page.id,
        source_type: 'task',
        source_id: taskId,
      }).onConflictDoNothing();
      return null;
    });
    if (refused) return c.json(refused.body, refused.status);

    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to link task to wiki:');
    return c.json({ error: 'Failed to link', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/tasks/:id/wiki-links/:citationId — unlink task from wiki page
taskRoutes.delete('/:id/wiki-links/:citationId', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');
    const citationId = c.req.param('citationId');

    const task = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!task) {
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }

    const [link] = await db.select({ id: wikiCitations.id, scope: wikiPages.scope })
      .from(wikiCitations)
      .innerJoin(wikiPages, eq(wikiCitations.page_id, wikiPages.id))
      .where(and(
        eq(wikiCitations.id, citationId),
        eq(wikiCitations.source_type, 'task'),
        eq(wikiCitations.source_id, taskId),
        eq(wikiPages.org_id, user.org_id),
        eq(wikiPages.is_deleted, false),
        visibleWikiPageCondition(user.id),
      ))
      .limit(1);
    if (!link) return c.json({ error: 'Link not found', code: 'NOT_FOUND' }, 404);
    if (!canWriteMemoryScope(user.role, link.scope)) {
      return c.json({ error: GUEST_ORG_MEMORY_ERROR, code: GUEST_ORG_MEMORY_CODE }, 403);
    }

    await db.delete(wikiCitations).where(eq(wikiCitations.id, link.id));
    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to unlink task from wiki:');
    return c.json({ error: 'Failed to unlink', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/tasks/:id/subtree — recursive subtask tree
taskRoutes.get('/:id/subtree', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');

    const task = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!task) return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);

    const result = await db.execute(sql`
      WITH RECURSIVE subtree AS (
        SELECT id, title, status, priority, parent_task_id, 0 as depth
        FROM tasks WHERE parent_task_id = ${taskId} AND id <> ${taskId} AND org_id = ${user.org_id} AND is_deleted = false AND is_template = false
        UNION ALL
        SELECT t.id, t.title, t.status, t.priority, t.parent_task_id, s.depth + 1
        FROM tasks t
        JOIN subtree s ON t.parent_task_id = s.id
        WHERE t.id <> ${taskId} AND t.org_id = ${user.org_id} AND t.is_deleted = false AND t.is_template = false AND s.depth < 5
      )
      SELECT subtree.* FROM subtree
      JOIN tasks subtree_task ON subtree_task.id = subtree.id
      WHERE ${visibleTaskSql(user.id, taskAliasColumns('subtree_task'))}
      ORDER BY subtree.depth, ${nameOrderSql(sql`subtree.title`)}, subtree.id
    `);
    const rows: Array<{ id: string; title: string; parent_task_id: string | null; depth: number }> =
      Array.isArray((result as any).rows ?? result) ? ((result as any).rows ?? result) : [];
    // A row under a task hidden from a guest (left out above) hangs from the
    // root task instead, with its depth counted over shown tasks
    // only, so no hidden task can be named or inferred (lib/task-visibility.ts).
    // For anyone else every parent is the root or another row: unchanged.
    const shown = new Set([taskId, ...rows.map((row) => row.id)]);
    let subtasks = rows;
    if (!rows.every((row) => row.parent_task_id !== null && shown.has(row.parent_task_id))) {
      const depthOf = new Map<string, number>([[taskId, -1]]);
      subtasks = rows.map((row) => {
        // Rows come ordered by depth, so a shown parent is placed before its children.
        const parent = row.parent_task_id && shown.has(row.parent_task_id) ? row.parent_task_id : taskId;
        const depth = (depthOf.get(parent) ?? -1) + 1;
        depthOf.set(row.id, depth);
        return { ...row, parent_task_id: parent, depth };
      }).sort((a, b) => a.depth - b.depth || String(a.title).localeCompare(String(b.title)));
    }
    return c.json({ subtasks: await withAdditionalAssignees(subtasks, { orgId: user.org_id, userId: user.id, context: c }) });
  } catch (err) {
    console.error('Failed to fetch subtree:');
    return c.json({ error: 'Failed to fetch subtree', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ═══ TASK REACTIONS (Task 6.3) ═══

const reactionSchema = z.object({
  emoji: postgresTextSchema.min(1).max(32),
});

// GET /api/tasks/:id/reactions — list reactions grouped by emoji, with
// counts + the caller's selection flag so the client can toggle highlighted
// buttons without a follow-up fetch.
taskRoutes.get('/:id/reactions', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');
    const task = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!task) return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);

    const rows = await db.select({
      emoji: taskReactions.emoji,
      user_id: taskReactions.user_id,
      user_name: users.name,
    })
      .from(taskReactions)
      .leftJoin(users, eq(taskReactions.user_id, users.id))
      .where(eq(taskReactions.task_id, taskId))
      .orderBy(asc(taskReactions.created_at));

    const byEmoji = new Map<string, { emoji: string; count: number; mine: boolean; users: { id: string; name: string | null }[] }>();
    for (const r of rows) {
      const entry = byEmoji.get(r.emoji) ?? { emoji: r.emoji, count: 0, mine: false, users: [] };
      entry.count += 1;
      if (r.user_id === user.id) entry.mine = true;
      entry.users.push({ id: r.user_id, name: r.user_name });
      byEmoji.set(r.emoji, entry);
    }
    return c.json(Array.from(byEmoji.values()));
  } catch (err) {
    console.error('Failed to list task reactions:');
    return c.json({ error: 'Failed to list reactions', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/tasks/:id/reactions — upsert (task, user, emoji). The unique
// index makes duplicates a no-op; we return the current reaction summary.
taskRoutes.post('/:id/reactions', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');
    const body = await c.req.json();
    const parsed = reactionSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    const task = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!task) return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);

    await db.execute(sql`
      INSERT INTO task_reactions (id, org_id, task_id, user_id, emoji)
      VALUES (${crypto.randomUUID()}, ${user.org_id}, ${taskId}, ${user.id}, ${parsed.data.emoji})
      ON CONFLICT (task_id, user_id, emoji) DO NOTHING
    `);

    try {
      emitOrgTaskEvent(user.org_id, 'task:reaction_changed', { task_id: taskId });
    } catch { /* ignore */ }

    return c.json({ ok: true }, 201);
  } catch (err) {
    console.error('Failed to add task reaction:');
    return c.json({ error: 'Failed to add reaction', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/tasks/:id/reactions/:emoji — remove the caller's reaction.
taskRoutes.delete('/:id/reactions/:emoji', async (c) => {
  try {
    const user = c.get('user');
    const taskId = c.req.param('id');
    const emoji = decodeURIComponent(c.req.param('emoji'));

    const task = await getVisibleTaskForOrg(taskId, user.org_id, user.id);
    if (!task) return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);

    await db.delete(taskReactions).where(and(
      eq(taskReactions.task_id, taskId),
      eq(taskReactions.user_id, user.id),
      eq(taskReactions.emoji, emoji),
    ));

    try {
      emitOrgTaskEvent(user.org_id, 'task:reaction_changed', { task_id: taskId });
    } catch { /* ignore */ }

    return c.json({ ok: true });
  } catch (err) {
    console.error('Failed to remove task reaction:');
    return c.json({ error: 'Failed to remove reaction', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ═══ SAVED VIEWS ═══

