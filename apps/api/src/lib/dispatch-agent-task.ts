import { taskDescriptionText } from '@deft/shared/rich-text';
import { logId } from './log-metadata.js';
/**
 * dispatchAgentEmployeeTask — wake an agent employee on task assignment.
 *
 * Looks up the assignee user; if it's a shadow user backing an agent
 * employee, enqueues an `agent-employee-task` job. The handler at
 * `workers/handlers/agent-employee-task.ts` runs the agent in background
 * mode against the task's title/description and posts results as a task
 * comment + status → in_review.
 *
 * Use from every site that sets `tasks.assignee_id`:
 *   - POST /api/tasks (creation)
 *   - PATCH /api/tasks/:id (re-assign)
 *   - agent tools that mutate assignment (create_task, assign_task)
 *
 * Best-effort: errors are logged, never thrown — a failed enqueue must
 * not roll back the task write.
 */
import crypto from 'node:crypto';
import { THREAD_TURN_LIMIT } from './thread-turns.js';
import { and, desc, eq, gte, inArray, ne, sql } from 'drizzle-orm';
import { extractNativeMentions, NativeMentionLimitError } from '@deft/shared';
import { db } from './db.js';
import { agentChannelEvents, agentEmployees, projects, taskComments, tasks, users } from '@deft/db/schema';
import { employeeNotPostingOnlyCondition, isPostMessagesOnly } from './agent-posting-only.js';
import { DEFTY_EMAIL, DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { enqueue, QUEUE_NAMES, type QueueExecutor } from './queues.js';
import { publishAgentChannelEvent, type AgentChannelEventKind } from './agent-channel.js';
import { employeeCanAccessProject } from './mcp-tools/employee-project-access.js';
import { canSeePerson, peopleViewer, visiblePersonIds } from './people-visibility.js';
import { visibleTaskSql } from './task-visibility.js';
import { conversationText, plainHandles } from './conversation-text.js';
import { parseMentions } from './mentions.js';
import { removeLegacyMentionTokens } from './legacy-mention-tokens.js';
import { normalizePlainAgentMentions } from './agent-mention-normalization.js';
import { loadOrgMentionCollisionContext } from './agent-mention-context.js';
import { canActorInvokeEmployee } from './agent-access-policy.js';
import { hasExplicitNonDeftyHandleMention } from './defty-thread-follow.js';
import { commentFollowUserId } from './employee-thread-follow.js';
import { persistTaskAssignmentRevision } from './task-assignment-revision.js';

export type AgentTaskDispatchResult =
  | { queued: true; employeeId: string }
  | {
      queued: false;
      reason:
        | 'not_agent'
        | 'paused'
        | 'posting_only'
        | 'project_not_allowed'
        | 'invoke_not_allowed'
        | 'stale_assignee'
        | 'enqueue_failed';
    };

export async function dispatchAgentEmployeeTask(params: {
  taskId: string;
  orgId: string;
  assigneeUserId: string;
  assignedBy: string;
  /** Same key, same assignment: a repeated dispatch enqueues nothing new. */
  dedupeKey?: string;
  /** Distinguishes a new assignment to the same employee from a retry of an existing job. */
  assignmentRevisionId?: string;
  /** True when the caller already persisted `assignmentRevisionId` onto `tasks.metadata` in the same DB write. */
  persistedRevision?: boolean;
  /** Stable identifier for this task occurrence (defaults to taskId). */
  occurrenceId?: string;
}): Promise<AgentTaskDispatchResult> {
  const { taskId, orgId, assigneeUserId, assignedBy } = params;
  const assignmentRevisionId = params.assignmentRevisionId?.trim()
    || (params.dedupeKey?.trim() ? `dedupe:${params.dedupeKey.trim()}` : crypto.randomUUID());
  const occurrenceId = params.occurrenceId?.trim() || taskId;
  try {
    const [assigneeUser] = await db
      .select({
        is_agent: users.is_agent,
        agent_employee_id: users.agent_employee_id,
      })
      .from(users)
      .where(eq(users.id, assigneeUserId))
      .limit(1);

    if (assigneeUser?.is_agent && assigneeUser?.agent_employee_id) {
      const employeeId = assigneeUser.agent_employee_id;
      // A "Post messages only" employee gets no task work (lib/agent-posting-only.ts).
      const [employee] = await db
        .select({
          is_active: agentEmployees.is_active,
          disabled_tools: agentEmployees.disabled_tools,
          created_by: agentEmployees.created_by,
          heartbeat_overrides: agentEmployees.heartbeat_overrides,
          project_ids: agentEmployees.project_ids,
        })
        .from(agentEmployees)
        .where(and(eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, orgId), eq(agentEmployees.is_deleted, false)))
        .limit(1);
      if (!employee) return { queued: false, reason: 'not_agent' };
      if (employee.is_active === false) return { queued: false, reason: 'paused' };
      if (isPostMessagesOnly(employee.disabled_tools)) return { queued: false, reason: 'posting_only' };
      const actorUserId = assignedBy?.trim();
      if (!actorUserId || !(await canActorInvokeEmployee(orgId, { ...employee, id: employeeId }, actorUserId))) {
        return { queued: false, reason: 'invoke_not_allowed' };
      }

      if (params.persistedRevision) {
        const [task] = await db
          .select({
            project_id: tasks.project_id,
            assignee_id: tasks.assignee_id,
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
        if (!task || !(await employeeCanAccessProject({
          org_id: orgId,
          employee_id: employeeId,
        }, task.project_id))) {
          return { queued: false, reason: 'project_not_allowed' };
        }
        if (
          (task.assignee_id !== undefined && task.assignee_id !== assigneeUserId)
          || task.status === 'done'
          || task.status === 'cancelled'
        ) {
          return { queued: false, reason: 'stale_assignee' };
        }
        await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-employee-task', {
          taskId,
          orgId,
          employeeId,
          assignedBy,
          assignmentRevisionId,
          occurrenceId,
        }, params.dedupeKey ? { dedupeKey: params.dedupeKey } : undefined);
        return { queued: true, employeeId };
      }

      // Lock the task row, verify it still belongs to `assigneeUserId`, write
      // the replacement revision, and insert the queue job inside ONE atomic
      // transaction so:
      //  - The job and its new revision become visible together (no worker can
      //    pick up the job and see the previous revision).
      //  - A failed queue insert rolls back the revision update, preserving
      //    any prior waiting assignment.
      //  - An intervening reassignment or completion aborts cleanly without
      //    overwriting the newer owner's revision.
      const runTransactionalDispatch = async (
        tx: Pick<typeof db, 'select' | 'update'> & { execute?: QueueExecutor['execute'] },
      ): Promise<AgentTaskDispatchResult> => {
        const taskQuery = tx
          .select({
            project_id: tasks.project_id,
            assignee_id: tasks.assignee_id,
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
        const [task] = typeof (taskQuery as { for?: unknown }).for === 'function'
          ? await (taskQuery as { for: (strength: 'update', config?: { of: typeof tasks }) => Promise<Array<{ project_id: string; assignee_id?: string | null; status?: string }>> }).for('update', { of: tasks })
          : await taskQuery;
        if (!task || !(await employeeCanAccessProject({
          org_id: orgId,
          employee_id: employeeId,
        }, task.project_id, tx))) {
          return { queued: false, reason: 'project_not_allowed' };
        }
        if (
          (task.assignee_id !== undefined && task.assignee_id !== assigneeUserId)
          || task.status === 'done'
          || task.status === 'cancelled'
        ) {
          return { queued: false, reason: 'stale_assignee' };
        }
        await persistTaskAssignmentRevision({
          taskId,
          orgId,
          assignmentRevisionId,
          executor: tx,
        });
        await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-employee-task', {
          taskId,
          orgId,
          employeeId,
          assignedBy,
          assignmentRevisionId,
          occurrenceId,
        }, {
          ...(params.dedupeKey ? { dedupeKey: params.dedupeKey } : {}),
          ...(typeof tx.execute === 'function' ? { executor: tx as QueueExecutor } : {}),
        });
        return { queued: true, employeeId };
      };

      if (typeof (db as { transaction?: unknown }).transaction === 'function') {
        return await db.transaction(async (tx) => runTransactionalDispatch(tx));
      }
      return await runTransactionalDispatch(db);
    }
    // Non-agent assignment called directly without a pre-committed revision:
    // advance the task revision ONLY if the task is still assigned to this user,
    // so a delayed creation callback for a human owner can never overwrite a
    // newer agent assignment's revision.
    if (!params.persistedRevision) {
      await persistTaskAssignmentRevision({
        taskId,
        orgId,
        assignmentRevisionId,
        expectedAssigneeUserId: assigneeUserId,
      });
    }
    return { queued: false, reason: 'not_agent' };
  } catch (err) {
    console.error('[dispatch-agent-task] enqueue failed:');
    return { queued: false, reason: 'enqueue_failed' };
  }
}

export type AgentChannelTaskSnapshot = {
  id: string;
  project_id: string;
  number: number;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  assignee_id: string | null;
};

function containsId(
  ids: readonly string[] | ReadonlySet<string> | undefined,
  target: string,
): boolean {
  if (!ids) return false;
  return ids instanceof Set ? ids.has(target) : (ids as readonly string[]).includes(target);
}

/**
 * Extract explicitly mentioned user IDs from a task comment across structured
 * `<@userId|Label>` markers, TipTap mention chips, native mention tokens/atoms,
 * plain `@slug` / one-token `@name` BYOA handles, and optional caller-resolved IDs.
 */
export async function extractMentionedAgentUserIds(params: {
  orgId: string;
  content: string;
  actorUserId: string;
  extraUserIds?: readonly string[];
}): Promise<string[]> {
  const extraIds = new Set(params.extraUserIds);
  const userIds = new Set<string>();
  const content = conversationText(params.content ?? '');
  if (!content) {
    extraIds.delete(params.actorUserId);
    return Array.from(extraIds);
  }

  for (const id of parseMentions(content).userIds) {
    userIds.add(id);
  }
  try {
    for (const ref of extractNativeMentions(content)) {
      if (ref.resource_type === 'person') userIds.add(ref.resource_id);
    }
  } catch (err) {
    if (!(err instanceof NativeMentionLimitError)) throw err;
  }

  const plainMentionScan = removeLegacyMentionTokens(content);
  if (plainHandles(plainMentionScan).length) {
    try {
      const { activeEmployees, competingHumanNames } = await loadOrgMentionCollisionContext(
        params.orgId, params.actorUserId, plainMentionScan,
      );
      // A display name found by the notification lookup must not add a second
      // agent for a handle we already resolved (or deliberately left ambiguous).
      for (const employee of activeEmployees) extraIds.delete(employee.userId);
      const plain = normalizePlainAgentMentions(plainMentionScan, activeEmployees, competingHumanNames);
      for (const id of plain.resolvedUserIds) userIds.add(id);
    } catch (err) {
      // Do not let the older name lookup choose a substitute on a lookup failure.
      extraIds.clear();
      console.error('[dispatch-agent-task] failed to resolve plain agent mentions:');
    }
  }

  for (const id of extraIds) userIds.add(id);
  userIds.delete(params.actorUserId);
  if (userIds.size > 0) {
    try {
      const visible = await visiblePersonIds(await peopleViewer(params.orgId, params.actorUserId));
      for (const id of Array.from(userIds)) {
        if (!canSeePerson(visible, id)) userIds.delete(id);
      }
    } catch {
      // Fail closed if actor people-visibility cannot be verified.
      return [];
    }
  }
  return Array.from(userIds);
}

export type PublishTaskCommentMentionsParams = {
  orgId: string;
  task: AgentChannelTaskSnapshot;
  commentId: string;
  content: string;
  mentionedUserIds: readonly string[];
  actorUserId: string;
  projectPrefix?: string | null;
  extraPayload?: Record<string, unknown>;
  /** When true, skip `task.assignee_id` (e.g. if assignee notification already ran). */
  skipAssignee?: boolean;
};

export type PublishTaskCommentMentionsResult = {
  publishedEmployeeIds: string[];
  publishedUserIds: string[];
};

/**
 * The agent a comment without a mention continues with, or null.
 * An agent the task is assigned to hears every comment already.
 */
async function agentToFollow(params: PublishTaskCommentMentionsParams): Promise<string | null> {
  try {
    const recent = await db.select({
      id: taskComments.id, createdAt: taskComments.created_at, userId: taskComments.user_id, text: taskComments.content,
    })
      .from(taskComments)
      .innerJoin(users, eq(users.id, taskComments.user_id))
      .where(and(
        eq(taskComments.org_id, params.orgId), eq(taskComments.task_id, params.task.id),
        eq(taskComments.is_deleted, false), ne(taskComments.id, params.commentId), ne(users.email, DEFTY_EMAIL),
        // Not the ones written after it: a comment sent again continues with the same agent.
        sql`NOT EXISTS (SELECT 1 FROM task_comments this WHERE this.id = ${params.commentId} AND this.created_at < ${taskComments.created_at})`,
      ))
      .orderBy(desc(taskComments.created_at), desc(taskComments.id))
      .limit(THREAD_TURN_LIMIT);
    if (!recent.length) return null;
    // Tasks store a typed handle verbatim. Use its original delivery, never a new
    // interpretation of the handle after an agent was renamed or replaced.
    const typed = recent.find((comment) => hasExplicitNonDeftyHandleMention(comment.text));
    const asked = !typed ? [] : await db.select({ userId: agentEmployees.user_id }).from(agentChannelEvents)
      .innerJoin(agentEmployees, eq(agentEmployees.id, agentChannelEvents.agent_employee_id))
      .where(and(eq(agentChannelEvents.org_id, params.orgId), eq(agentEmployees.org_id, params.orgId),
        eq(agentChannelEvents.kind, 'task.commented'), eq(agentChannelEvents.source_id, params.task.id),
        eq(agentChannelEvents.actor_user_id, typed.userId), gte(agentChannelEvents.created_at, typed.createdAt),
        sql`${agentChannelEvents.payload}->>'comment_id' = ${typed.id}`,
        sql`${agentChannelEvents.payload}->>'mentioned_explicitly' = 'true'`));
    const earlier = recent.reverse().map((comment) => comment === typed
      ? { ...comment, askedUserIds: asked.map((agent) => agent.userId) } : comment);
    const target = await commentFollowUserId({
      orgId: params.orgId, actorUserId: params.actorUserId, text: params.content, earlier,
    });
    return target === params.task.assignee_id ? null : target;
  } catch {
    console.error('[dispatch-agent-task] could not tell whether a comment continues with an agent');
    return null;
  }
}

/**
 * Publish `task.commented` channel events to explicitly mentioned active,
 * non-deleted, non-posting-only BYOA agent employees who have both live
 * project access and task visibility, without mutating `tasks.assignee_id`.
 *
 * Uses the same deterministic `task.commented:comment:${commentId}:employee:${employee.id}`
 * idempotency key family as `publishTaskChannelEventForAssignee` and returns
 * the notified employee/user IDs so assignee follow-up dispatch never duplicates.
 * A comment that mentions nobody goes to the agent it continues with, if any.
 */
export async function publishTaskCommentMentionsForEmployees(
  params: PublishTaskCommentMentionsParams,
): Promise<PublishTaskCommentMentionsResult> {
  const publishedEmployeeIds: string[] = [];
  const publishedUserIds: string[] = [];

  const followed = params.mentionedUserIds.length === 0 ? await agentToFollow(params) : null;
  const candidateUserIds = [...new Set(
    (followed ? [followed] : params.mentionedUserIds)
      .map((id) => id.trim())
      .filter((id) => (
        id.length > 0
        && id !== params.actorUserId
        && (!params.skipAssignee || id !== params.task.assignee_id)
      )),
  )];
  if (candidateUserIds.length === 0) {
    return { publishedEmployeeIds, publishedUserIds };
  }

  let visibleCandidateUserIds: string[];
  try {
    const visible = await visiblePersonIds(await peopleViewer(params.orgId, params.actorUserId));
    visibleCandidateUserIds = candidateUserIds.filter((id) => canSeePerson(visible, id));
  } catch {
    // Fail closed if actor people-visibility cannot be verified.
    return { publishedEmployeeIds, publishedUserIds };
  }
  if (visibleCandidateUserIds.length === 0) {
    return { publishedEmployeeIds, publishedUserIds };
  }

  try {
    const [activeTask] = await db
      .select({ project_prefix: projects.prefix })
      .from(tasks)
      .innerJoin(projects, and(
        eq(projects.id, tasks.project_id),
        eq(projects.org_id, tasks.org_id),
      ))
      .where(and(
        eq(tasks.id, params.task.id),
        eq(tasks.org_id, params.orgId),
        eq(tasks.project_id, params.task.project_id),
        eq(tasks.is_deleted, false),
        eq(projects.is_deleted, false),
      ))
      .limit(1);
    if (!activeTask) {
      return { publishedEmployeeIds, publishedUserIds };
    }

    const matchedEmployees = await db
      .select({
        id: agentEmployees.id,
        user_id: agentEmployees.user_id,
        is_active: agentEmployees.is_active,
        is_deleted: agentEmployees.is_deleted,
        runtime_kind: agentEmployees.runtime_kind,
        disabled_tools: agentEmployees.disabled_tools,
        created_by: agentEmployees.created_by,
        heartbeat_overrides: agentEmployees.heartbeat_overrides,
        project_ids: agentEmployees.project_ids,
      })
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.org_id, params.orgId),
        inArray(agentEmployees.user_id, visibleCandidateUserIds),
        eq(agentEmployees.is_active, true),
        eq(agentEmployees.is_deleted, false),
        ne(agentEmployees.runtime_kind, DEFTY_SYSTEM_RUNTIME_KIND),
        employeeNotPostingOnlyCondition(),
      ));

    const eligibleEmployees = matchedEmployees.filter((employee) => (
      employee.user_id !== params.actorUserId
      && employee.is_active !== false
      && employee.is_deleted !== true
      && employee.runtime_kind !== DEFTY_SYSTEM_RUNTIME_KIND
      && !isPostMessagesOnly(employee.disabled_tools)
      && (!params.skipAssignee || employee.user_id !== params.task.assignee_id)
    ));
    if (eligibleEmployees.length === 0) {
      return { publishedEmployeeIds, publishedUserIds };
    }

    const prefix = params.projectPrefix === undefined
      ? activeTask.project_prefix
      : params.projectPrefix;
    const [actor] = await db
      .select({ name: users.name })
      .from(users)
      .where(and(eq(users.id, params.actorUserId), eq(users.kind, 'human'), eq(users.is_agent, false)))
      .limit(1);
    if (!actor) return { publishedEmployeeIds, publishedUserIds };

    for (const employee of eligibleEmployees) {
      try {
        if (!(await canActorInvokeEmployee(params.orgId, employee, params.actorUserId))) {
          continue;
        }
        const canAccessProject = await employeeCanAccessProject({
          org_id: params.orgId,
          employee_id: employee.id,
        }, params.task.project_id);
        if (!canAccessProject) continue;

        const [visibleTask] = await db
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(
            eq(tasks.id, params.task.id),
            eq(tasks.org_id, params.orgId),
            eq(tasks.project_id, params.task.project_id),
            eq(tasks.is_deleted, false),
            visibleTaskSql(employee.user_id),
          ))
          .limit(1);
        if (!visibleTask) continue;

        const result = await publishAgentChannelEvent({
          orgId: params.orgId,
          employeeId: employee.id,
          kind: 'task.commented',
          sourceKind: 'task',
          sourceId: params.task.id,
          actorUserId: params.actorUserId,
          idempotencyKey: `task.commented:comment:${params.commentId}:employee:${employee.id}`,
          payload: {
            task_id: params.task.id,
            task_key: prefix ? `${prefix}-${params.task.number}` : null,
            project_id: params.task.project_id,
            title: params.task.title,
            description: params.task.description == null ? null : taskDescriptionText(params.task.description),
            status: params.task.status,
            priority: params.task.priority,
            assignee_user_id: params.task.assignee_id,
            actor_user_id: params.actorUserId,
            actor_name: actor?.name ?? null,
            ...params.extraPayload,
            comment_id: params.commentId,
            content: params.content,
            mentioned_explicitly: followed === null,
            ...(followed ? { followed: true } : {}),
            is_assignee: employee.user_id === params.task.assignee_id,
            preserve_assignee: true,
          },
        });
        if (result?.event) {
          publishedEmployeeIds.push(employee.id);
          publishedUserIds.push(employee.user_id);
        }
      } catch (err) {
        console.error(`[dispatch-agent-task] failed to publish comment mention for ${logId(params.task.id)}:`);
      }
    }
  } catch (err) {
    console.error(`[dispatch-agent-task] failed to publish comment mentions for ${logId(params.task.id)}:`);
  }

  return { publishedEmployeeIds, publishedUserIds };
}

/**
 * Publish follow-up task activity through the same durable channel as REST writes.
 * Answers with the agent employee whose new event this wrote, if any.
 */
export async function publishTaskChannelEventForAssignee(params: {
  orgId: string;
  task: AgentChannelTaskSnapshot;
  actorUserId: string;
  kind: AgentChannelEventKind;
  idempotencyKey: string;
  projectPrefix?: string | null;
  payload: Record<string, unknown>;
  /** Skip publishing if the assignee employee was already notified (e.g. via explicit comment mention). */
  skipEmployeeIds?: readonly string[] | ReadonlySet<string>;
  /** Skip publishing if the assignee user was already notified (e.g. via explicit comment mention). */
  skipUserIds?: readonly string[] | ReadonlySet<string>;
  /**
   * The caller's transaction: every read and the event itself run on it, a
   * failure is thrown, and the caller wakes the employee after its commit.
   */
  executor?: Pick<typeof db, 'select' | 'insert'>;
}): Promise<string | null> {
  const exec = params.executor ?? db;
  const actorUserId = params.actorUserId?.trim();
  if (!actorUserId) return null;
  if (!params.task.assignee_id || params.task.assignee_id === actorUserId) return null;
  if (containsId(params.skipUserIds, params.task.assignee_id)) return null;

  try {
    const [activeTask] = await exec
      .select({ project_prefix: projects.prefix })
      .from(tasks)
      .innerJoin(projects, and(
        eq(projects.id, tasks.project_id),
        eq(projects.org_id, tasks.org_id),
      ))
      .where(and(
        eq(tasks.id, params.task.id),
        eq(tasks.org_id, params.orgId),
        eq(tasks.project_id, params.task.project_id),
        eq(tasks.is_deleted, false),
        eq(projects.is_deleted, false),
      ))
      .limit(1);
    if (!activeTask) return null;

    const [employee] = await exec
      .select({
        id: agentEmployees.id,
        user_id: agentEmployees.user_id,
        is_active: agentEmployees.is_active,
        is_deleted: agentEmployees.is_deleted,
        runtime_kind: agentEmployees.runtime_kind,
        disabled_tools: agentEmployees.disabled_tools,
        created_by: agentEmployees.created_by,
        heartbeat_overrides: agentEmployees.heartbeat_overrides,
        project_ids: agentEmployees.project_ids,
      })
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.org_id, params.orgId),
        eq(agentEmployees.user_id, params.task.assignee_id),
        eq(agentEmployees.is_active, true),
        eq(agentEmployees.is_deleted, false),
        ne(agentEmployees.runtime_kind, DEFTY_SYSTEM_RUNTIME_KIND),
        employeeNotPostingOnlyCondition(),
      ))
      .limit(1);
    if (
      !employee
      || employee.user_id === actorUserId
      || employee.is_active === false
      || employee.is_deleted === true
      || employee.runtime_kind === DEFTY_SYSTEM_RUNTIME_KIND
      || isPostMessagesOnly(employee.disabled_tools)
      || containsId(params.skipEmployeeIds, employee.id)
    ) {
      return null;
    }

    if (!(await canActorInvokeEmployee(params.orgId, employee, actorUserId, exec))) {
      return null;
    }

    const prefix = params.projectPrefix === undefined
      ? activeTask.project_prefix
      : params.projectPrefix;
    const [actor] = await exec
      .select({ name: users.name })
      .from(users)
      .where(and(eq(users.id, actorUserId), params.kind === 'task.commented'
        ? and(eq(users.kind, 'human'), eq(users.is_agent, false)) : undefined))
      .limit(1);
    if (params.kind === 'task.commented' && !actor) return null;

    const { created } = await publishAgentChannelEvent({
      executor: params.executor,
      orgId: params.orgId,
      employeeId: employee.id,
      kind: params.kind,
      sourceKind: 'task',
      sourceId: params.task.id,
      actorUserId,
      idempotencyKey: `${params.kind}:${params.idempotencyKey}:employee:${employee.id}`,
      payload: {
        task_id: params.task.id,
        task_key: prefix ? `${prefix}-${params.task.number}` : null,
        project_id: params.task.project_id,
        title: params.task.title,
        description: params.task.description == null ? null : taskDescriptionText(params.task.description),
        status: params.task.status,
        priority: params.task.priority,
        assignee_user_id: params.task.assignee_id,
        actor_user_id: actorUserId,
        actor_name: actor?.name ?? null,
        ...params.payload,
      },
    });
    return created ? employee.id : null;
  } catch (err) {
    console.error(`[dispatch-agent-task] failed to publish <redacted> for ${logId(params.task.id)}:`);
    if (params.executor) throw err;
    return null;
  }
}
