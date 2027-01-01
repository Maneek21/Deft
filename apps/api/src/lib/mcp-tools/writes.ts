import { isConversationMessageSql, isNotHiddenMessageSql } from '../thread-turns.js';
import { emitCurrentMessageToSpaceViewers } from '../agent-message-run-details.js';
/**
 * Phase 4 — task_create, task_update, message_post MCP tools.
 *
 * All three share the same trust-gating pattern:
 *   1. getApprovalTier(toolName) → static tier
 *   2. shouldAutoExecute(toolName, ctx.trust_level) → bool
 *   3. if auto-exec: call the matching `execute*` inner function which does
 *      the actual write + cache invalidation + returns a ToolResult.
 *   4. if queued: INSERT into agent_actions with approval_status='pending' and
 *      return asPseudoResult(actionId, "...pending human review...").
 *
 * Phase 6.5 refactor: the execute* inner functions are exported so that the
 * agent-approval-resolver can re-use them when a user approves a queued
 * action. They deliberately DO NOT re-check shouldAutoExecute — that's the
 * caller's job. They also DO NOT queue on failure; any error bubbles up as
 * an error ToolResult for the resolver to stash in agent_actions.error.
 *
 * Phase 7 will wrap the write handlers with receipt generation — the hook
 * point is the end of each execute* function.
 */
import { sql, eq, and, inArray, type SQL } from 'drizzle-orm';
import { holdRoom } from '../space-membership.js';
import { canSeePerson, peopleViewer, visiblePersonIds } from '../people-visibility.js';
import { db } from '../db.js';
import { nativeMentionRecipients, saveAgentMentions, type AgentMentionResult } from '../native-mentions.js';
import { employeeMentionWriteError } from './native-mention-write-guard.js';
import { agentMentionWriteRefs } from '../native-mention-agent-writes.js';
import { buildConditionalTaskAssignmentRevisionMetadataSql } from '../task-assignment-revision.js';
import { clearAdditionalAssigneeForPrimary } from '../task-additional-assignees.js';
import { recordManualAnswer } from '../agent-delivery-line.js';
import {
  tasks,
  taskComments,
  messages,
  agentActions,
  agentChannelEvents,
  agentEmployees,
  projects,
  spaces,
  spaceMembers,
  taskActivity,
  users,
  orgMembers,
} from '@deft/db/schema';
import type { ToolContext, ToolResult } from './types.js';
import { errorResult, textResult } from './types.js';
import { isMessageTooLong, isTaskCommentTooLong, MESSAGE_TOO_LONG_ERROR, TASK_COMMENT_TOO_LONG_ERROR } from '@deft/shared';
import {
  shouldAutoExecute,
  getApprovalTier,
  asPseudoResult,
  isDestructiveAction,
} from '../agent-approval.js';
import { invalidatePlatformContextCacheFor } from './context.js';
import { generateReceipt } from '../receipts.js';
import {
  checkEmployeeChatPost,
  employeeChatPostToolError,
  type EmployeeChatPoster,
} from '../employee-chat-post-guard.js';
import { getProjectResolvedConfig } from '../project-resolved-config.js';
import { allowedNextStatuses, isValidTransition } from '../task-status-machine.js';
import { isRecurrenceTerminalStatus, spawnNextRecurringTaskIfNeeded, type SpawnNextRecurringTaskResult } from '../task-recurrence-service.js';
import { runWithHeldAccounts } from '../task-held.js';
import { enqueue, QUEUE_NAMES } from '../queues.js';
import { canAddTasksToProjectSql } from '../project-visibility.js';
import { projectVisibleToAudienceSql, taskVisibleToAudienceSql } from '../defty-audience.js';
import { assigneeRefusal, resolveAssignableAssigneeId, resolveAssigneeWithMatches } from '../resolve-assignee.js';
import { NAME_OF_ANOTHER_TOO, nameTheProject, PROJECT_SAID_TWICE, projectForTask, saysProject, type TaskProject } from '../resolve-project-target.js';
import { startTaskRules } from '../task-rules.js';
import { createTaskBundle, validateTaskBundleSubtasks, type TaskBundleSubtaskInput } from '../task-bundle.js';
import { isTaskStatus, taskPriorityError } from '../task-priority.js';
import { refusedMoveCopy } from '../agent-approval-copy.js';
import { visibleTaskCondition } from '../task-visibility.js';
import { employeeCanAccessSpace } from './employee-space-access.js';
import { threadRootId } from '../thread-root.js';
import { isPostMessagesOnly, postingOnlyWriteAllowedSql } from '../agent-posting-only.js';
import { citedMessageError, verifiedCitedMessage } from './cited-message.js';
import { agentMayActOnEventSql, currentEmployeeSpaceAuthoritySql } from '../agent-channel-authority.js';
import { DEFTY_SYSTEM_EMPLOYEE_SLUG } from '../ensure-defty-membership.js';
import { raiseApprovalAttention } from '../speed-inbox-refresh.js';
import { editedSince, taskBasisValues, taskEditedRefusal, type TaskBasis, type TaskReview } from '../task-proposal-basis.js';
import {
  employeeProjectAccessAllows,
  loadEmployeeProjectAccess,
  employeeProjectsSql,
  noTaskProjectMessage,
} from './employee-project-access.js';

/**
 * Phase 7 — Insert an "auto-executed" agent_actions row up front so that
 * the inner execute* functions have a real action_id to attach their
 * receipt to. The row is approved+executed in the same write so the
 * action log UI sees a completed row whether or not receipt generation
 * succeeds downstream. Returns the action id or null on failure.
 */
async function insertAutoExecActionRow(
  toolName: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  /** The message this call was made for (`deliveredId` of `verifiedCitedMessage`): its room shows the receipt. */
  citedMessageId: string | null | undefined,
): Promise<string | null> {
  try {
    const shadowUserId = await getShadowUserId(ctx.employee_id);
    if (!shadowUserId) return null;
    const now = new Date();
    const [row] = await db
      .insert(agentActions)
      .values({
        org_id: ctx.org_id,
        user_id: shadowUserId,
        agent_employee_id: ctx.employee_id,
        channel_event_id: ctx.channel_event_id,
        runtime_request_key: ctx.runtime_request_key,
        ...(citedMessageId ? { message_id: citedMessageId } : {}),
        source: 'mcp',
        action: toolName,
        params: args,
        approval_tier: getApprovalTier(toolName),
        approval_status: 'approved',
        approved_at: now,
        executed_at: now,
      })
      .returning({ id: agentActions.id });
    return row?.id ?? null;
  } catch (err) {
    console.error('[writes] insertAutoExecActionRow failed:');
    return null;
  }
}

/**
 * Phase 7 — best-effort: stash the tool result on the agent_actions row so
 * the action log UI can surface what the auto-exec produced. Swallows errors.
 */
async function patchActionResult(
  actionId: string | null,
  result: unknown,
): Promise<void> {
  if (!actionId) return;
  try {
    await db
      .update(agentActions)
      .set({ result: result as any })
      .where(eq(agentActions.id, actionId));
  } catch (err) {
    console.error('[writes] patchActionResult failed:');
  }
}

const QUEUE_MESSAGE =
  'Action requires human approval. Tell the user the action is pending review and will execute asynchronously if approved.';

// ─── employee-own chat messages (W1h, owner decision 2026-11-10) ──────────
//
// A BYOA agent employee's OWN chat messages post without approval at every
// trust level: approving each message would make talking to an employee
// unusable. This is a named exemption at the MCP handler level only. The
// tier table in agent-approval.ts stays truthful ('full') for every other
// caller: Defty chat and plans (`post_message`, `post_thread_reply`),
// executeActionDirect, the approval resolver and the legacy /mcp/call route
// are all unchanged.
//
// The exemption is deliberately narrow. It never applies to:
//   - any tool other than send_message / message_post;
//   - an argument shape beyond plain posting (any unexpected key, or a
//     destructive `mode`), which keeps the existing trust gate;
//   - the canonical Defty system employee or any defty_system runtime row
//     (Defty in chat stays approval-only);
//   - an employee that is inactive or deleted (refused by the shared guard).
// An employee that was stopped (`unhealthy`) is refused at every trust level.
// Every guard rail lives in the shared
// lib/employee-chat-post-guard.ts (also used by the Agent Channel reply and
// the legacy /mcp/call post): reply-storm detector, health, active/deleted,
// and the daily action cap (for MCP v1 charged in mcp-server-v1
// dispatchTool before the handler runs). Space visibility is enforced by
// the execute* functions (employeeCanAccessSpace + the insert-time authority
// SQL), which also write the auto-executed action-log row + receipt.
const EMPLOYEE_OWN_CHAT_MESSAGE_ARG_KEYS: Readonly<Record<'send_message' | 'message_post', ReadonlySet<string>>> = {
  send_message: new Set(['caller_employee_slug', 'target', 'space_id', 'thread_id', 'user_id', 'content', 'source_message_id']),
  message_post: new Set(['caller_employee_slug', 'space_id', 'content', 'parent_id', 'source_message_id']),
};

function employeeOwnChatMessageAutoExecutes(
  toolName: 'send_message' | 'message_post',
  args: Record<string, unknown>,
  ctx: ToolContext,
  guard: { poster: EmployeeChatPoster },
): boolean {
  // Defty keeps its unchanged trust gate (Defty in chat stays approval-only).
  if (guard.poster.isDefty) return shouldAutoExecute(toolName, ctx.trust_level);
  if (shouldAutoExecute(toolName, ctx.trust_level)) return true;
  const allowedKeys = EMPLOYEE_OWN_CHAT_MESSAGE_ARG_KEYS[toolName];
  if (Object.keys(args).some((key) => !allowedKeys.has(key))) return false;
  if (isDestructiveAction(toolName, args)) return false;
  return true;
}

/** Same DM rule as the human DM route (routes/spaces.ts): the other person
 * must be an active member of this workspace. */
async function isActiveOrgMember(orgId: string, userId: string): Promise<boolean> {
  const [member] = await db
    .select({ id: orgMembers.id })
    .from(orgMembers)
    .where(and(
      eq(orgMembers.org_id, orgId),
      eq(orgMembers.user_id, userId),
      eq(orgMembers.is_active, true),
    ))
    .limit(1);
  return Boolean(member);
}

// ─── shared helper: insert a pending agent_actions row for a queued write ──

async function queueAction(
  toolName: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  messageId: string | null = null,
  said = QUEUE_MESSAGE,
): Promise<ToolResult> {
  const shadowUserId = await getShadowUserId(ctx.employee_id);
  if (!shadowUserId) {
    return errorResult(`queueAction: no shadow user for employee ${ctx.employee_id}`);
  }
  const [row] = await db
    .insert(agentActions)
    .values({
      org_id: ctx.org_id,
      user_id: shadowUserId,
      agent_employee_id: ctx.employee_id,
      channel_event_id: ctx.channel_event_id,
      runtime_request_key: ctx.runtime_request_key,
      ...(messageId ? { message_id: messageId } : {}),
      source: 'mcp',
      action: toolName,
      params: args,
      ...await taskBasisValues(db, toolName, args, ctx.org_id),
      approval_tier: getApprovalTier(toolName),
      approval_status: 'pending',
    })
    .returning({ id: agentActions.id });
  if (!row?.id) return errorResult(`queueAction: insert returned no row`);
  await raiseApprovalAttention(ctx.org_id, row.id);
  return asPseudoResult(row.id, said);
}

/** Look up agent_employees.user_id for FK-satisfying inserts. */
async function getShadowUserId(employeeId: string): Promise<string | null> {
  const [row] = await db
    .select({ user_id: agentEmployees.user_id })
    .from(agentEmployees)
    .where(eq(agentEmployees.id, employeeId))
    .limit(1);
  return row?.user_id ?? null;
}

// ─── cross-tenant scope guards (Phase 12 code-review fix) ─────────────────

function taskProjectCondition(room?: ToolContext['room']) {
  return and(projectVisibleToAudienceSql(room?.audience),
    ...(room?.requesterIds ?? []).map(userId => canAddTasksToProjectSql(userId)));
}

/** The same for a project the agent does not work in: the people there count, not the projects agents were given. */
function besideProjectCondition(room?: ToolContext['room']) {
  return taskProjectCondition(room && { ...room, audience: room.audience && { ...room.audience, agentProjectScopes: [] } });
}

/** Resolves a project_id only if it belongs to the caller's org. */
async function projectInOrg(
  projectId: string,
  orgId: string,
  room?: ToolContext['room'],
): Promise<TaskProject | undefined> {
  const [row] = await db
    .select({ id: projects.id, name: projects.name, prefix: projects.prefix })
    .from(projects)
    .where(and(
      eq(projects.id, projectId),
      eq(projects.org_id, orgId),
      eq(projects.is_archived, false),
      taskProjectCondition(room),
      eq(projects.is_deleted, false),
    ))
    .limit(1);
  return row;
}

type AccessibleTaskSnapshot = {
  id: string;
  title: string;
  description: string | null;
  status: (typeof tasks.$inferSelect)['status'];
  priority: (typeof tasks.$inferSelect)['priority'];
  assignee_id: string | null;
  due_date: Date | null;
  project_id: string;
  recurrence: string | null;
  updated_at: Date;
};

export async function loadAccessibleTaskForEmployee(
  taskId: string,
  ctx: ToolContext,
  executor: Pick<typeof db, 'select'> = db,
): Promise<{ task: AccessibleTaskSnapshot; userId: string } | null> {
  const access = await loadEmployeeProjectAccess(ctx, executor);
  if (!access.resolved) return null;
  const [task] = await executor
    .select({
      id: tasks.id,
      title: tasks.title,
      description: tasks.description,
      status: tasks.status,
      priority: tasks.priority,
      assignee_id: tasks.assignee_id,
      due_date: tasks.due_date,
      project_id: tasks.project_id,
      recurrence: tasks.recurrence,
      updated_at: tasks.updated_at,
    })
    .from(tasks)
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .where(and(
      eq(tasks.id, taskId),
      eq(tasks.org_id, ctx.org_id),
      eq(tasks.is_deleted, false),
      eq(projects.org_id, ctx.org_id),
      eq(projects.is_deleted, false),
      visibleTaskCondition(access.userId),
      taskVisibleToAudienceSql(ctx.room?.audience),
      access.unrestricted ? undefined : inArray(tasks.project_id, access.projectIds),
    ))
    .limit(1);
  return task ? { task, userId: access.userId } : null;
}

async function taskVisibleToUser(
  taskId: string,
  userId: string,
  orgId: string,
  executor: Pick<typeof db, 'select'> = db,
): Promise<boolean> {
  const [row] = await executor
    .select({ id: tasks.id })
    .from(tasks)
    .innerJoin(projects, and(eq(tasks.project_id, projects.id), eq(projects.org_id, orgId)))
    .where(and(eq(tasks.id, taskId), eq(tasks.org_id, orgId), visibleTaskCondition(userId)))
    .limit(1);
  return Boolean(row);
}

/** Verifies a parent message exists, is in the caller's org, and is in
 * the same space as the proposed reply (prevents cross-space thread hijack). */
export async function verifyParentMessageMatches(
  parentId: string,
  spaceId: string,
  orgId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.id, parentId),
        eq(messages.org_id, orgId),
        eq(messages.space_id, spaceId),
        isNotHiddenMessageSql(messages.metadata),
      ),
    )
    .limit(1);
  return !!row;
}

/** Verifies a source message belongs to this org and is readable by the actor. */
async function verifyMessageVisibleToUser(
  messageId: string,
  userId: string,
  orgId: string,
  executor: Pick<typeof db, 'select'> = db,
): Promise<boolean> {
  const [row] = await executor
    .select({ id: messages.id })
    .from(messages)
    .innerJoin(spaceMembers, and(
      eq(spaceMembers.space_id, messages.space_id),
      eq(spaceMembers.user_id, userId),
    ))
    .innerJoin(spaces, and(
      eq(spaces.id, messages.space_id),
      eq(spaces.org_id, orgId),
      eq(spaces.is_archived, false),
    ))
    .where(and(
      eq(messages.id, messageId),
      eq(messages.org_id, orgId),
      eq(messages.is_deleted, false),
    ))
    .limit(1);
  return !!row;
}

// ─── task_create ──────────────────────────────────────────────────────────

/** A task_create argument error (an unknown priority, a malformed subtask), or null. */
function taskCreateArgsError(args: TaskCreateArgs): string | null {
  const priorityError = taskPriorityError(args.priority);
  if (priorityError) return `task_create: ${priorityError}`;
  try {
    validateTaskBundleSubtasks(Array.isArray(args.subtasks) ? args.subtasks : null);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return null;
}

export type TaskCreateArgs = {
  caller_employee_slug: string;
  title: string;
  description?: string;
  project_id?: string;
  project_name?: string;
  space_id?: string;
  assignee_id?: string;
  assignee_name?: string;
  priority?: string;
  size?: string;
  due_date?: string;
  start_date?: string;
  estimation?: string;
  source_message_id?: string;
  subtasks?: TaskBundleSubtaskInput[];
};

/**
 * Inner executor for task_create. No trust-gating check — the caller is
 * expected to have already decided whether the action should run (either
 * via shouldAutoExecute at handler time or via user approval).
 */
export async function executeTaskCreate(
  args: TaskCreateArgs,
  ctx: ToolContext,
  opts?: {
    skipReceipt?: boolean;
    actionId?: string | null;
    sourceReaderUserId?: string | null;
    citedMessageId?: string | null;
  },
): Promise<ToolResult> {
  if (!args.title?.trim()) return errorResult('task_create requires title');
  const argsError = taskCreateArgsError(args);
  if (argsError) return errorResult(argsError);
  const referenceError = await employeeMentionWriteError('task_create', args, ctx);
  if (referenceError) return errorResult(referenceError);

  try {
    // A card keeps the id alone, so a project renamed since is still the one that was approved. An older card kept the
    // name too, and its id may have been a guess: when they are two projects, the agent has to ask again.
    const place = await projectForNewTask(ctx, args);
    // The answer to an approval is kept, and others than the agent read it: no project is named there.
    if ('refusal' in place) return errorResult(opts?.actionId && (!args.project_id || args.project_name) ? 'task_create: the project is not clear. Ask the agent to propose the task again with its project.' : place.refusal);
    const { projectId, userId: shadowUserId } = place;

    const priority = args.priority ?? 'p2';

    if (args.source_message_id?.trim()) {
      // A capture action reads its source message as the message author only.
      const sourceReaderIds = [opts?.sourceReaderUserId || shadowUserId]
        .filter((value): value is string => typeof value === 'string' && value.length > 0);
      let canReadSource = false;
      for (const readerUserId of sourceReaderIds) {
        canReadSource = await verifyMessageVisibleToUser(
          args.source_message_id,
          readerUserId,
          ctx.org_id,
        );
        if (canReadSource) break;
      }
      if (!canReadSource) {
        return errorResult(
          `task_create: source_message_id ${args.source_message_id} is not readable in caller's org`,
        );
      }
    }

    // Whoever asked for the task, or approved it, assigns it.
    const assigning = { assignedBy: opts?.sourceReaderUserId, askedBy: ctx.room?.askedBy };
    const assigningAs = { ...assigning, visibleTo: shadowUserId, audience: ctx.room?.audience, approvedIn: opts?.actionId };
    let assigneeId: string | null = null;
    if (args.assignee_id?.trim()) {
      const resolved = await resolveAssigneeWithMatches(args.assignee_id, ctx.org_id, assigningAs);
      if (!resolved.ok) {
        return errorResult(
          `task_create: ${resolved.refusal ?? `assignee_id ${args.assignee_id} not found in caller's org`}`,
        );
      }
      assigneeId = resolved.value.id;
    } else if (args.assignee_name?.trim()) {
      const resolved = await resolveAssigneeWithMatches(args.assignee_name, ctx.org_id, assigningAs);
      if (!resolved.ok) {
        if (resolved.refusal) return errorResult(`task_create: ${resolved.refusal}`);
        if (resolved.ambiguous) {
          return errorResult(
            `task_create: ambiguous assignee "${args.assignee_name}". Matches: ${resolved.matches
              .map((m) => m.name)
              .join(', ')}`,
          );
        }
        return errorResult(
          `task_create: assignee "${args.assignee_name}" not found in caller's org`,
        );
      }
      assigneeId = resolved.value.id;
    }

    const [project] = await db
      .select({ prefix: projects.prefix, name: projects.name })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.org_id, ctx.org_id)))
      .limit(1);
    if (!project) return errorResult('task_create: project not found');

    const bundle = await createTaskBundle({
      orgId: ctx.org_id,
      projectId,
      projectPrefix: project.prefix,
      projectName: project.name,
      createdBy: shadowUserId,
      ...assigning,
      title: args.title.trim(),
      description: args.description,
      priority,
      assigneeId,
      dueDate: args.due_date ?? null,
      startDate: args.start_date ?? null,
      estimation: args.estimation ?? args.size ?? null,
      sourceMessageId: args.source_message_id ?? null,
      sourceChannelEventId: ctx.channel_event_id ?? null,
      actionId: opts?.actionId ?? null,
      actingAgentEmployeeId: ctx.employee_id,
      audience: ctx.room?.audience,
      subtasks: Array.isArray(args.subtasks) ? args.subtasks : null,
    });
    const task = bundle.parent;

    try {
      const { emitOrgTaskEvent } = await import('../../socket.js');
      for (const createdTask of bundle.allTasks) {
        emitOrgTaskEvent(ctx.org_id, 'task:created', { id: createdTask.id, project_id: createdTask.project_id });
      }
    } catch {
      // Socket broadcast is best-effort in tests and headless workers.
    }

    try {
      await enqueue(QUEUE_NAMES.AGENT_JOBS, 'duplicate-detect', {
        taskId: task.id,
        title: task.title,
        projectId,
        orgId: ctx.org_id,
      });
    } catch (err) {
      console.error('[mcp task_create] Failed to enqueue duplicate-detect:');
    }

    invalidatePlatformContextCacheFor(ctx.employee_id);

    const resultPayload = {
      id: task.id,
      task_id: task.id,
      project_id: task.project_id,
      project_name: project.name,
      number: task.number,
      identifier: task.identifier,
      title: task.title,
      status: task.status,
      priority: task.priority,
      assignee_id: task.assignee_id,
      source_message_id: task.source_message_id,
      created_at: task.created_at,
      subtasks: bundle.subtasks.map(({ assignment_revision_id: _rev, ...rest }) => rest),
      ...(bundle.skipped_mention_names ? { skipped_mention_names: bundle.skipped_mention_names } : {}),
    };

    if (!opts?.skipReceipt) {
      const actionId = await insertAutoExecActionRow(
        'task_create',
        args as Record<string, unknown>,
        ctx,
        opts?.citedMessageId,
      );
      await patchActionResult(actionId, resultPayload);
      if (actionId) {
        await generateReceipt({
          actionId,
          orgId: ctx.org_id,
          employeeId: ctx.employee_id,
          proposer: 'employee',
          proposerId: ctx.employee_id,
          decision: 'auto_executed',
          actionName: 'task_create',
          actionParams: args as unknown,
          resultJson: resultPayload,
        });
      }
    }

    return textResult(resultPayload);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return errorResult(`task_create failed: ${msg}`);
  }
}

/**
 * The project a new task of this agent goes to: the one it names, when it may
 * add tasks there, or the only one there is (`projectForTask`). Settled before
 * a proposal is stored, so the project the card names is the one the task
 * lands in. Access is checked again then. `userId` is the agent's own account.
 */
export async function projectForNewTask(
  ctx: ToolContext, asked: { project_id?: unknown; project_name?: unknown },
): Promise<{ projectId: string; projectName: string; userId: string } | { refusal: string }> {
  const access = await loadEmployeeProjectAccess(ctx);
  const id = typeof asked.project_id === 'string' ? asked.project_id : null;
  const named = access.resolved && id && employeeProjectAccessAllows(access, id) ? await projectInOrg(id, ctx.org_id, ctx.room) : undefined;
  if (named && !saysProject(named, { name: asked.project_name })) return { refusal: `task_create: ${PROJECT_SAID_TWICE}` };
  if (named) return { projectId: named.id, projectName: named.name, userId: access.userId! };
  if (!access.resolved || asked.project_id) return { refusal: 'task_create: project not found' };
  const { project, possible, shared } = await projectForTask(ctx.org_id, {
    name: asked.project_name, limit: employeeProjectsSql(access), here: taskProjectCondition(ctx.room), beside: besideProjectCondition(ctx.room),
  });
  if (project) return { projectId: project.id, projectName: project.name, userId: access.userId };
  // The agent hears about it now, and nothing that could only fail after someone approved it reaches the Inbox.
  if (shared) return { refusal: `task_create: ${NAME_OF_ANOTHER_TOO}` };
  return { refusal: possible.length > 0 ? `task_create: ${nameTheProject(possible)}` : noTaskProjectMessage(access) };
}

/**
 * Public MCP tool handler — does the trust-gating check, then either
 * dispatches to the inner executor or queues an approval.
 */
export async function taskCreate(
  args: TaskCreateArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!args.title?.trim()) return errorResult('task_create requires title');
  const argsError = taskCreateArgsError(args);
  if (argsError) return errorResult(argsError);
  const cited = await verifiedCitedMessage(ctx, args.source_message_id);
  if ('refusal' in cited) return citedMessageError(cited.refusal, 'task_create');

  const project = await projectForNewTask(ctx, args);
  if ('refusal' in project) return errorResult(project.refusal);
  const { project_name: _name, ...settled } = { ...args, project_id: project.projectId };

  if (!shouldAutoExecute('task_create', ctx.trust_level)) {
    return queueAction('task_create', settled as Record<string, unknown>, ctx, cited.messageId, `${QUEUE_MESSAGE} The task goes to the project ${project.projectName}.`);
  }

  return executeTaskCreate(settled, ctx, { citedMessageId: cited.deliveredId });
}

// ─── task_update ──────────────────────────────────────────────────────────


export type TaskUpdateArgs = {
  caller_employee_slug: string;
  task_id: string;
  source_message_id?: string | null;
  patch: {
    title?: string;
    description?: string;
    status?: string;
    priority?: string;
    assignee_id?: string | null;
    due_date?: string | null;
    comment?: string;
  };
};

function parseDueDate(value: string | null | undefined): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value.trim() === '') return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed;
}

/** Inner executor for task_update. No trust-gating. */
export async function executeTaskUpdate(
  args: TaskUpdateArgs,
  ctx: ToolContext,
  opts?: {
    skipReceipt?: boolean; actionId?: string | null; commentId?: string; sourceReaderUserId?: string | null; citedMessageId?: string | null;
    /** The values an approved proposal was based on: a field edited since is not overwritten. */
    basis?: TaskBasis | null;
    review?: TaskReview;
  },
): Promise<ToolResult> {
  if (!args.task_id) return errorResult('task_update requires task_id');
  if (!args.patch || Object.keys(args.patch).length === 0) {
    return errorResult('task_update requires a non-empty patch');
  }
  if (typeof args.patch.comment === 'string' && isTaskCommentTooLong(args.patch.comment.trim())) {
    return errorResult(TASK_COMMENT_TOO_LONG_ERROR);
  }
  const updatePriorityError = taskPriorityError(args.patch.priority);
  if (updatePriorityError) return errorResult(`task_update: ${updatePriorityError}`);
  const referenceError = await employeeMentionWriteError('task_update', args, ctx);
  if (referenceError) return errorResult(referenceError);

  try {
    const patch = { ...args.patch };
    const update: Record<string, unknown> = {};
    let createdCommentId: string | null = null;
    const activityEntries: {
      action: string;
      field: string;
      old_value: string | null;
      new_value: string | null;
    }[] = [];

    const accessible = await loadAccessibleTaskForEmployee(args.task_id, ctx);
    // A capture action changes only a task its source message author can see.
    if (!accessible || (opts?.sourceReaderUserId
      && !(await taskVisibleToUser(accessible.task.id, opts.sourceReaderUserId, ctx.org_id)))) {
      return errorResult(ctx.room ? 'Task not found' : `task_update: task ${args.task_id} not found`);
    }
    const sourceMessageId = (args as { source_message_id?: unknown }).source_message_id;
    if (opts?.sourceReaderUserId && typeof sourceMessageId === 'string' && sourceMessageId.trim()
      && !(await verifyMessageVisibleToUser(sourceMessageId, opts.sourceReaderUserId, ctx.org_id))) {
      return errorResult(`task_update: source_message_id ${sourceMessageId} is not readable in caller's org`);
    }
    const { task: existingTask, userId: shadowUserId } = accessible;
    // Whoever asked for the change, or approved it, gives the work in it.
    const giver = { visibleTo: shadowUserId, assignedBy: opts?.sourceReaderUserId, askedBy: ctx.room?.askedBy, approvedIn: opts?.actionId };
    // Compare and write the same user id, including when the proposal used a name or email.
    if (patch.assignee_id) {
      const resolved = await resolveAssigneeWithMatches(patch.assignee_id, ctx.org_id, {
        ...giver, audience: ctx.room?.audience, matchEmail: true, keeps: existingTask.assignee_id,
      });
      if (!resolved.ok) return errorResult(`task_update: ${resolved.refusal ?? `assignee_id ${patch.assignee_id} not found in caller's org`}`);
      patch.assignee_id = resolved.value.id;
    }
    const refuseIfEdited = async (current: typeof existingTask): Promise<ToolResult | null> => {
      const fields = editedSince(opts?.basis, current, patch, opts?.review);
      if (fields.length === 0) return null;
      if (!opts?.review) return errorResult('This task was edited. Review it before approving.');
      // Without access to the task the reviewer reads that it was edited, not what it holds now.
      const opens = await taskVisibleToUser(current.id, opts.review.reviewerId, ctx.org_id);
      const refusal = await taskEditedRefusal(ctx.org_id, opens ? fields : [], current, patch, opts.review);
      return { ...errorResult(refusal.message), structuredContent: refusal };
    };
    const editedAlready = await refuseIfEdited(existingTask);
    if (editedAlready) return editedAlready;

    const refuseMove = (refused: { current_status: string; requested_status: string; allowed_next_statuses: string[] }) => errorResult(opts?.review
      ? refusedMoveCopy(refused.requested_status)
      : JSON.stringify({ error: 'task_update: invalid status transition', code: 'INVALID_TRANSITION', ...refused }));

    if (patch.status !== undefined && !isTaskStatus(patch.status)) {
      const resolvedConfig = await getProjectResolvedConfig(existingTask.project_id);
      return refuseMove({
        current_status: existingTask.status,
        requested_status: patch.status,
        allowed_next_statuses: allowedNextStatuses(existingTask.status, resolvedConfig),
      });
    }
    let resolvedStatusConfig: Awaited<ReturnType<typeof getProjectResolvedConfig>> | null = null;
    if (patch.status && isTaskStatus(patch.status)) {
      if (patch.status !== existingTask.status) {
        resolvedStatusConfig = await getProjectResolvedConfig(existingTask.project_id);
        if (!isValidTransition(existingTask.status, patch.status, resolvedStatusConfig)) {
          return refuseMove({
            current_status: existingTask.status,
            requested_status: patch.status,
            allowed_next_statuses: allowedNextStatuses(existingTask.status, resolvedStatusConfig),
          });
        }
        update.status = patch.status;
        activityEntries.push({
          action: 'status_changed',
          field: 'status',
          old_value: existingTask.status,
          new_value: patch.status,
        });
      }
    }
    if (patch.priority) {
      if (patch.priority !== existingTask.priority) {
        update.priority = patch.priority;
        activityEntries.push({
          action: 'priority_changed',
          field: 'priority',
          old_value: existingTask.priority,
          new_value: patch.priority,
        });
      }
    }
    if (patch.assignee_id !== undefined) {
      const assigneeId = patch.assignee_id || null;
      if (assigneeId !== existingTask.assignee_id) {
        update.assignee_id = assigneeId;
        // Advance the assignment revision atomically ONLY if the live DB row's
        // current assignee_id is distinct from `assigneeId` (including NULL), so
        // an overlapping human assignment to the same agent is never invalidated.
        // Employee MCP writes intentionally remain saved-only (no automatic
        // agent-to-agent task dispatch loop).
        update.metadata = buildConditionalTaskAssignmentRevisionMetadataSql(
          assigneeId,
          globalThis.crypto.randomUUID(),
        );
        activityEntries.push({
          action: 'assigned',
          field: 'assignee_id',
          old_value: existingTask.assignee_id ?? null,
          new_value: assigneeId,
        });
      }
    }
    if (patch.due_date !== undefined) {
      const dueDate = parseDueDate(patch.due_date);
      if (dueDate === undefined) {
        return errorResult(`task_update: invalid due_date ${patch.due_date}`);
      }
      const oldDue = existingTask.due_date?.toISOString() ?? null;
      const newDue = dueDate?.toISOString() ?? null;
      if (oldDue !== newDue) {
        update.due_date = dueDate;
        activityEntries.push({
          action: 'due_date_changed',
          field: 'due_date',
          old_value: oldDue,
          new_value: newDue,
        });
      }
    }
    if (typeof patch.title === 'string' && patch.title !== existingTask.title) {
      update.title = patch.title;
      activityEntries.push({
        action: 'title_changed',
        field: 'title',
        old_value: existingTask.title,
        new_value: patch.title,
      });
    }
    if (
      typeof patch.description === 'string' &&
      patch.description !== (existingTask.description ?? '')
    ) {
      update.description = patch.description;
      activityEntries.push({
        action: 'description_changed',
        field: 'description',
        old_value: existingTask.description ?? null,
        new_value: patch.description,
      });
    }

    if (Object.keys(update).length === 0) {
      const comment = typeof patch.comment === 'string' ? patch.comment.trim() : '';
      const validField = typeof patch.title === 'string' || typeof patch.description === 'string'
        || patch.status !== undefined || patch.priority !== undefined || patch.due_date !== undefined || patch.assignee_id !== undefined;
      if (!comment && !validField) {
        return errorResult('task_update: no valid fields in patch');
      }
    }

    const write = (executor: Pick<typeof db, 'update'>) => executor.update(tasks)
      .set(update)
      .where(and(eq(tasks.id, args.task_id), eq(tasks.org_id, ctx.org_id), eq(tasks.is_deleted, false),
        ctx.channel_event_id ? agentMayActOnEventSql(sql`${ctx.channel_event_id}`) : sql`true`))
      .returning();
    let notices: AgentMentionResult = {};
    let statusActuallyChanged = false;
    let committedNextStatus: string | null = null;
    let nextTask: SpawnNextRecurringTaskResult | undefined;
    const invalidStatusTransition: { value: { current_status: string; requested_status: string; allowed_next_statuses: string[] } | null } = { value: null };
    let updatedRow: typeof tasks.$inferSelect | null = null;
    let row: (typeof tasks.$inferSelect | typeof existingTask) | null = null;
    const editedMeanwhile: { task: typeof tasks.$inferSelect | null } = { task: null };
    let assigneeRefused: string | null = null;
    let accessLost = false;

    if (typeof update.description === 'string' || typeof update.status === 'string' || 'assignee_id' in update || (opts?.basis && Object.keys(update).length > 0)) {
      const recurrenceAssigneeId = typeof update.status === 'string' && isRecurrenceTerminalStatus(update.status) && existingTask.recurrence
        ? existingTask.assignee_id
        : null;
      const mentionRecipientIds = typeof update.description === 'string' ? nativeMentionRecipients(update.description) : [];
      const txResult = await runWithHeldAccounts(
        (fn) => db.transaction(fn),
        [shadowUserId, typeof update.assignee_id === 'string' ? update.assignee_id : null, recurrenceAssigneeId, ...mentionRecipientIds],
        async (tx, held, needAccounts) => {
          const lockQuery = tx.select().from(tasks)
            .where(and(eq(tasks.id, args.task_id), eq(tasks.org_id, ctx.org_id), eq(tasks.is_deleted, false)));
          const [before] = typeof (lockQuery as { for?: unknown }).for === 'function'
            // The next repeating task waits for its project below, and whoever holds that may be adding a subtask here.
            ? await (lockQuery as { for: (mode: 'no key update') => Promise<Array<typeof tasks.$inferSelect>> }).for('no key update')
            : await lockQuery;
          if (!before || before.is_deleted) return { row: null, updated: null };
          if (typeof update.status === 'string' && isRecurrenceTerminalStatus(update.status) && before.recurrence
            && !('assignee_id' in update) && before.assignee_id && !held.has(before.assignee_id)) {
            needAccounts([before.assignee_id]);
          }
          const liveAccessible = await loadAccessibleTaskForEmployee(args.task_id, ctx, tx);
          if (!liveAccessible
            || (opts?.sourceReaderUserId && !(await taskVisibleToUser(before.id, opts.sourceReaderUserId, ctx.org_id, tx)))
            || (opts?.sourceReaderUserId && typeof sourceMessageId === 'string' && sourceMessageId.trim()
              && !(await verifyMessageVisibleToUser(sourceMessageId, opts.sourceReaderUserId, ctx.org_id, tx)))) {
            accessLost = true;
            return { row: null, updated: null };
          }
        // An edit that was being saved while this waited for the row.
        if (editedSince(opts?.basis, before, patch, opts?.review).length > 0) {
          editedMeanwhile.task = before;
          return { row: null, updated: null };
        }

        if (typeof update.status === 'string') {
          const requestedStatus = update.status;
          if (requestedStatus === before.status) {
            delete update.status;
            statusActuallyChanged = false;
            const statusIdx = activityEntries.findIndex((entry) => entry.action === 'status_changed' && entry.field === 'status');
            if (statusIdx >= 0) activityEntries.splice(statusIdx, 1);
          } else if (resolvedStatusConfig && !isValidTransition(before.status, requestedStatus, resolvedStatusConfig)) {
            invalidStatusTransition.value = {
              current_status: before.status,
              requested_status: requestedStatus,
              allowed_next_statuses: allowedNextStatuses(before.status, resolvedStatusConfig),
            };
            return { row: null, updated: null };
          } else {
            statusActuallyChanged = true;
            committedNextStatus = requestedStatus;
            const statusEntry = activityEntries.find((entry) => entry.action === 'status_changed' && entry.field === 'status');
            if (statusEntry) statusEntry.old_value = before.status;
          }
        }
        // A teammate may have made the same edit while this write waited for the row.
        for (const field of ['title', 'description', 'priority', 'due_date'] as const) {
          if (!(field in update)) continue;
          const previous = before[field];
          const oldValue = previous instanceof Date ? previous.toISOString() : previous;
          const next = update[field];
          const newValue = next instanceof Date ? next.toISOString() : next;
          const entry = activityEntries.find((item) => item.field === field);
          if ((oldValue ?? '') === (newValue ?? '')) {
            delete update[field];
            if (entry) activityEntries.splice(activityEntries.indexOf(entry), 1);
          } else if (entry) {
            entry.old_value = oldValue;
          }
        }
        if ('assignee_id' in update) {
          if (update.assignee_id === before.assignee_id) {
            delete update.assignee_id;
            delete update.metadata;
            const assignedIdx = activityEntries.findIndex((entry) => entry.action === 'assigned' && entry.field === 'assignee_id');
            if (assignedIdx >= 0) activityEntries.splice(assignedIdx, 1);
          } else {
            if (typeof update.assignee_id === 'string' && update.assignee_id
              && !(await resolveAssignableAssigneeId(update.assignee_id, ctx.org_id, giver, tx))) {
              assigneeRefused = update.assignee_id;
              return { row: null, updated: null };
            }
            const assignedEntry = activityEntries.find((entry) => entry.action === 'assigned' && entry.field === 'assignee_id');
            if (assignedEntry) assignedEntry.old_value = before.assignee_id ?? null;
          }
        }
        if (Object.keys(update).length === 0) {
          return { row: before, updated: null };
        }
        const saved = await write(tx);
        if (!saved[0]) return { row: null, updated: null };
        if (typeof update.assignee_id === 'string' && update.assignee_id) {
          await clearAdditionalAssigneeForPrimary(tx, ctx.org_id, saved[0].id, update.assignee_id);
        }
        // Finishing a repeating task and making the next one: both, or neither.
        if (statusActuallyChanged) {
          nextTask = await spawnNextRecurringTaskIfNeeded({ task: saved[0], nextStatus: committedNextStatus, actorUserId: shadowUserId, finishedBy: giver }, tx);
        }
        await startTaskRules(tx, {
          orgId: ctx.org_id, actorUserId: shadowUserId,
          changes: [
            ...(statusActuallyChanged && committedNextStatus ? [{ taskId: saved[0].id, start: 'task.status_changed' as const, status: committedNextStatus }] : []),
            ...(update.assignee_id ? [{ taskId: saved[0].id, start: 'task.assigned' as const }] : []),
          ],
        });
        if (typeof update.description === 'string') {
          notices = await saveAgentMentions(tx, ctx.org_id, ctx.employee_id, [{
            kind: 'task', id: saved[0].id, previous: before.description, content: saved[0].description,
          }]);
        }
        return { row: saved[0], updated: saved[0] };
        },
      );
      const refused = editedMeanwhile.task && await refuseIfEdited(editedMeanwhile.task);
      if (refused) return refused;
      if (accessLost) return errorResult(ctx.room ? 'Task not found' : `task_update: task ${args.task_id} not found`);
      if (assigneeRefused) {
        const { body } = await assigneeRefusal(assigneeRefused, ctx.org_id, giver, `assignee_id ${assigneeRefused} not found in caller's org`);
        return errorResult(`task_update: ${body.error}`);
      }
      if (invalidStatusTransition.value) return refuseMove(invalidStatusTransition.value);
      row = txResult.row;
      updatedRow = txResult.updated;
      if (nextTask?.nextTaskId && row) {
        const { emitOrgTaskEvent } = await import('../../socket.js');
        emitOrgTaskEvent(ctx.org_id, 'task:created', { id: nextTask.nextTaskId, project_id: row.project_id });
      }
    } else if (Object.keys(update).length > 0) {
      const updatedRows = await write(db);
      updatedRow = updatedRows[0] ?? null;
      row = updatedRow;
    } else {
      row = existingTask;
    }

    if (!row) return errorResult(ctx.room ? 'Task not found' : `task_update: task ${args.task_id} not found`);

    // One event for the whole change, the comment included; a new text has its own.
    const { id: changedId, project_id: changedProjectId } = row;
    const announce = async () => {
      const fields = activityEntries.map(({ field }) => (field === 'comment' ? 'comments' : field)).filter((field) => field !== 'description');
      if (fields.length === 0) return;
      const { emitOrgTaskEvent } = await import('../../socket.js');
      emitOrgTaskEvent(ctx.org_id, 'task:updated', { id: changedId, project_id: changedProjectId, changed_fields: fields });
    };

    const comment = typeof patch.comment === 'string' ? patch.comment.trim() : '';
    if (comment) {
      const commentId = opts?.commentId ?? crypto.randomUUID();
      const inserted = await db.execute<{ id: string }>(sql`insert into task_comments (id, org_id, task_id, user_id, content)
        select ${commentId}, ${ctx.org_id}, ${args.task_id}, ${shadowUserId}, ${comment}
        where exists (select 1 from tasks t where t.id = ${args.task_id} and t.org_id = ${ctx.org_id} and t.is_deleted = false)
          and ${ctx.channel_event_id ? agentMayActOnEventSql(sql`${ctx.channel_event_id}`) : sql`true`}
        returning id`);
      const commentRow = inserted.rows[0];
      if (!commentRow) {
        await announce();
        return errorResult('task_update: source is no longer accessible');
      }
      createdCommentId = commentRow?.id ?? null;
      activityEntries.push({
        action: 'commented',
        field: 'comment',
        old_value: null,
        new_value: createdCommentId,
      });
    }

    if (activityEntries.length > 0) {
      await db.insert(taskActivity).values(
        activityEntries.map((entry) => ({
          org_id: ctx.org_id,
          task_id: args.task_id,
          user_id: shadowUserId,
          action: entry.action,
          field: entry.field,
          old_value: entry.old_value,
          new_value: entry.new_value,
          agent_action_id: opts?.actionId ?? null,
          acting_agent_employee_id: ctx.employee_id,
        })),
      );
    }
    await announce();

    if (updatedRow && typeof update.description === 'string') {
      const { emitOrgTaskEvent } = await import('../../socket.js');
      emitOrgTaskEvent(ctx.org_id, 'task:description_changed', { id: updatedRow.id, project_id: updatedRow.project_id });
    }

    invalidatePlatformContextCacheFor(ctx.employee_id);

    const resultConfig = await getProjectResolvedConfig(row.project_id);
    const resultPayload = {
      id: row.id,
      title: row.title,
      status: row.status,
      priority: row.priority,
      assignee_id: row.assignee_id,
      due_date: row.due_date,
      ...notices,
      comment_id: createdCommentId,
      updated_at: row.updated_at,
      allowed_next_statuses: allowedNextStatuses(row.status, resultConfig),
    };

    if (!opts?.skipReceipt) {
      const actionId = await insertAutoExecActionRow(
        'task_update',
        args as Record<string, unknown>,
        ctx,
        opts?.citedMessageId,
      );
      await patchActionResult(actionId, resultPayload);
      if (actionId) {
        await generateReceipt({
          actionId,
          orgId: ctx.org_id,
          employeeId: ctx.employee_id,
          proposer: 'employee',
          proposerId: ctx.employee_id,
          decision: 'auto_executed',
          actionName: 'task_update',
          actionParams: args as unknown,
          resultJson: resultPayload,
        });
      }
    }

    return textResult(resultPayload);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return errorResult(`task_update failed: ${msg}`);
  }
}

export async function taskReplyCommentRefusal(
  args: { task_id?: unknown; patch?: unknown }, ctx: ToolContext,
): Promise<ToolResult | null> {
  // The channel posts the reply itself through executeTaskUpdate. A second
  // comment here would either appear twice or become a duplicate approval.
  const comment = (args.patch as { comment?: unknown } | undefined)?.comment;
  if (ctx.channel_event_id && typeof args.task_id === 'string' && typeof comment === 'string' && comment.trim()) {
    const [reply] = await db.select({ id: agentChannelEvents.id }).from(agentChannelEvents).where(and(
      eq(agentChannelEvents.org_id, ctx.org_id),
      eq(agentChannelEvents.agent_employee_id, ctx.employee_id),
      eq(agentChannelEvents.id, ctx.channel_event_id),
      eq(agentChannelEvents.source_kind, 'task'),
      eq(agentChannelEvents.source_id, args.task_id),
      inArray(agentChannelEvents.kind, ['task.assigned', 'task.commented']),
    )).limit(1);
    if (reply) return errorResult('Deft posts your reply as the comment on this task. Put the comment in your final reply. Send any other changes again without the comment.');
  }
  return null;
}

// Trust-gating verified by apps/api/test/task-update-trust.test.ts
export async function taskUpdate(
  args: TaskUpdateArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!args.task_id) return errorResult('task_update requires task_id');
  if (!args.patch || Object.keys(args.patch).length === 0) {
    return errorResult('task_update requires a non-empty patch');
  }
  if (typeof args.patch.comment === 'string' && isTaskCommentTooLong(args.patch.comment.trim())) {
    return errorResult(TASK_COMMENT_TOO_LONG_ERROR);
  }
  const updatePriorityError = taskPriorityError(args.patch.priority);
  if (updatePriorityError) return errorResult(`task_update: ${updatePriorityError}`);
  const cited = await verifiedCitedMessage(ctx, args.source_message_id);
  if ('refusal' in cited) return citedMessageError(cited.refusal, 'task_update');

  if (!(await loadAccessibleTaskForEmployee(args.task_id, ctx))) {
    return errorResult(ctx.room ? 'Task not found' : `task_update: task ${args.task_id} not found`);
  }

  const duplicate = await taskReplyCommentRefusal(args, ctx);
  if (duplicate) return duplicate;

  if (!shouldAutoExecute('task_update', ctx.trust_level)) {
    return queueAction('task_update', args as Record<string, unknown>, ctx, cited.messageId);
  }

  return executeTaskUpdate(args, ctx, { citedMessageId: cited.deliveredId });
}

// ─── message_post ─────────────────────────────────────────────────────────

export type MessagePostArgs = {
  caller_employee_slug: string;
  space_id: string;
  content: string;
  parent_id?: string;
  source_message_id?: string | null;
};

type MessageAuthor = { name: string | null; avatar_url: string | null };
async function messageAuthor(userId: string): Promise<MessageAuthor | undefined> {
  const [author] = await db
    .select({ name: users.name, avatar_url: users.avatar_url })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return author;
}

/** Shows a message an employee just posted: whole, with who wrote it, and its thread's new counts. Never rolls back the write. */
async function announceEmployeeMessage(row: typeof messages.$inferSelect, author: MessageAuthor | undefined, ctx: ToolContext): Promise<void> {
  try {
    const { getIO } = await import('../../socket.js');
    const io = getIO();
    if (!io) return;
    await emitCurrentMessageToSpaceViewers(io, row.space_id, 'message:new', {
      ...row,
      user_name: author?.name ?? ctx.employee_slug,
      user_avatar: author?.avatar_url ?? null,
      reactions: [],
      reply_count: 0,
      latest_reply_at: null,
    });
    if (!row.parent_id) return;
    const [replyStats] = await db
      .select({
        count: sql<number>`count(*)::int`,
        latest: sql<string>`to_char(max(${messages.created_at}), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
      })
      .from(messages)
      .where(and(eq(messages.org_id, row.org_id), eq(messages.parent_id, row.parent_id), eq(messages.is_deleted, false), isConversationMessageSql(messages.metadata), isNotHiddenMessageSql(messages.metadata)));
    io.to(`space:${row.space_id}`).emit('thread:updated', {
      parent_id: row.parent_id,
      reply_count: replyStats?.count ?? 1,
      latest_reply_at: replyStats?.latest ?? row.created_at,
    });
  } catch {
    // Best effort: Socket.io might not be initialized in tests.
  }
}

/** Runs the insert of an employee's message, which asks for their authority itself, while its room is held. */
const insertInHeldRoom = (spaceId: string, authorId: string, insert: SQL) => db.transaction(async (tx) => {
  await holdRoom(tx, spaceId, authorId);
  return tx.execute(insert);
});

/** Inner executor for message_post. No trust-gating. */
export async function executeMessagePost(
  args: MessagePostArgs,
  ctx: ToolContext,
  opts?: { manual?: boolean; skipReceipt?: boolean; citedMessageId?: string | null },
): Promise<ToolResult> {
  if (!args.space_id) return errorResult('message_post requires space_id');
  if (!args.content?.trim()) return errorResult('message_post requires content');
  const referenceError = await employeeMentionWriteError('message_post', args, ctx);
  if (referenceError) return errorResult(referenceError);

  try {
    const shadowUserId = await getShadowUserId(ctx.employee_id);
    if (!shadowUserId) {
      return errorResult(
        `message_post: no shadow user for employee ${ctx.employee_id}`,
      );
    }

    if (!(await employeeCanAccessSpace(ctx.employee_id, ctx.org_id, args.space_id))) {
      return errorResult(
        `message_post: space ${args.space_id} is not accessible to this employee`,
      );
    }
    if (args.parent_id) {
      if (
        !(await verifyParentMessageMatches(
          args.parent_id,
          args.space_id,
          ctx.org_id,
        ))
      ) {
        return errorResult(
          `message_post: parent ${args.parent_id} is not in space ${args.space_id}`,
        );
      }
    }
    const parentId = args.parent_id
      ? await threadRootId(args.parent_id, ctx.org_id) : null;

    // A "Post messages only" employee's channel rule is checked again inside
    // the insert, on the live rows (lib/agent-posting-only.ts).
    const messageId = crypto.randomUUID();
    const inserted = await insertInHeldRoom(args.space_id, shadowUserId, sql`insert into messages (id, org_id, space_id, user_id, content, parent_id)
      select ${messageId}, ${ctx.org_id}, ${args.space_id}, ${shadowUserId}, ${args.content}, ${parentId}
      where ${currentEmployeeSpaceAuthoritySql(sql`${ctx.org_id}`, sql`${ctx.employee_id}`, sql`${args.space_id}`)}
        and ${ctx.channel_event_id ? agentMayActOnEventSql(sql`${ctx.channel_event_id}`) : sql`true`}
        and ${postingOnlyWriteAllowedSql(sql`${ctx.org_id}`, sql`${ctx.employee_id}`, sql`${args.space_id}`)}
      returning id`);
    const insertedRows = Array.isArray(inserted) ? inserted : (inserted as { rows?: unknown[] }).rows ?? [];
    if (insertedRows.length === 0) {
      return errorResult(`message_post: space ${args.space_id} is not accessible to this employee`);
    }
    const [row] = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1);

    if (row) await announceEmployeeMessage(row, await messageAuthor(shadowUserId).catch(() => undefined), ctx);

    invalidatePlatformContextCacheFor(ctx.employee_id);

    const resultPayload = {
      id: row!.id,
      space_id: row!.space_id,
      user_id: row!.user_id,
      content: row!.content,
      parent_id: row!.parent_id,
      created_at: row!.created_at,
    };

    if (!opts?.skipReceipt) {
      const actionId = await insertAutoExecActionRow(
        'message_post',
        args as Record<string, unknown>,
        ctx,
        opts?.citedMessageId,
      );
      await patchActionResult(actionId, resultPayload);
      if (actionId) {
        await generateReceipt({
          actionId,
          orgId: ctx.org_id,
          employeeId: ctx.employee_id,
          proposer: 'employee',
          proposerId: ctx.employee_id,
          decision: 'auto_executed',
          actionName: 'message_post',
          actionParams: args as unknown,
          resultJson: resultPayload,
        });
      }
    }

    if (opts?.manual) await recordManualAnswer(ctx, row!.id, args.source_message_id);
    return textResult(resultPayload);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return errorResult(`message_post failed: ${msg}`);
  }
}

export async function messagePost(
  args: MessagePostArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  console.warn('[mcp] message_post is deprecated; use send_message');
  if (!args.space_id) return errorResult('message_post requires space_id');
  if (isMessageTooLong(args.content)) return errorResult(MESSAGE_TOO_LONG_ERROR);
  if (typeof args.content !== 'string' || !args.content.trim()) return errorResult('message_post requires content');
  const postingOnlyRefusal = await postingOnlyTargetRefusal('message_post', args as Record<string, unknown>, ctx);
  if (postingOnlyRefusal) return errorResult(postingOnlyRefusal);
  const cited = await verifiedCitedMessage(ctx, args.source_message_id);
  if ('refusal' in cited) return citedMessageError(cited.refusal, 'message_post');

  // Shared guard rails (storm detector for thread replies, active/deleted,
  // circuit breaker). The daily action cap was charged by dispatchTool.
  const guard = await checkEmployeeChatPost({
    orgId: ctx.org_id,
    employeeId: ctx.employee_id,
    parentId: args.parent_id ?? null,
  });
  if (!guard.ok) return errorResult(employeeChatPostToolError(guard));

  if (!employeeOwnChatMessageAutoExecutes('message_post', args as Record<string, unknown>, ctx, guard)) {
    return queueAction('message_post', args as Record<string, unknown>, ctx, cited.messageId);
  }

  return executeMessagePost(args, ctx, { manual: !ctx.runtime_request_key, citedMessageId: cited.deliveredId });
}

/**
 * The "Post messages only" target rule (lib/agent-posting-only.ts), read from
 * the employee's current row. Returns a refusal for a posting-only employee's
 * post that names a person, cites a message, or targets a channel (or a
 * thread in one) outside its list; null otherwise, and always null for an
 * employee without the marker. dispatchTool runs it before the daily cap is
 * charged, and the tool runs it again before any side effect; the insert
 * checks once more (postingOnlyWriteAllowedSql).
 */
export async function postingOnlyTargetRefusal(
  tool: 'send_message' | 'message_post',
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string | null> {
  const [employee] = await db
    .select({ disabled_tools: agentEmployees.disabled_tools })
    .from(agentEmployees)
    .where(and(eq(agentEmployees.id, ctx.employee_id), eq(agentEmployees.org_id, ctx.org_id)))
    .limit(1);
  if (!employee || !isPostMessagesOnly(employee.disabled_tools)) return null;

  if (args.source_message_id !== undefined && args.source_message_id !== null) {
    return `${tool}: citing a message is not allowed for this employee`;
  }
  // Native references ([[deft:task:...]] and the like) are resolved against
  // the workspace, so whether one is accepted would tell it what exists.
  let referenceCount: number;
  try { referenceCount = agentMentionWriteRefs(tool, args).length; } catch { referenceCount = 1; }
  if (referenceCount > 0) return `${tool}: references are not allowed for this employee`;
  const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
  let spaceId: string | null;
  if (tool === 'message_post') {
    spaceId = str(args.space_id);
  } else {
    const parsedTarget = parseSendMessageTarget(args);
    if ('error' in parsedTarget) {
      return parsedTarget.error === SEND_MESSAGE_SINGLE_TARGET_ERROR ? parsedTarget.error : null;
    }
    if ('space_id' in parsedTarget.target) {
      spaceId = parsedTarget.target.space_id;
    } else if ('thread_id' in parsedTarget.target) {
      const threadId = parsedTarget.target.thread_id;
      const [parent] = await db
        .select({ space_id: messages.space_id })
        .from(messages)
        .where(and(eq(messages.id, threadId), eq(messages.org_id, ctx.org_id), eq(messages.is_deleted, false), isNotHiddenMessageSql(messages.metadata)))
        .limit(1);
      // A thread outside its channels is answered exactly like a missing one,
      // so the answer names no room and says nothing about the message.
      if (!parent || !(await employeeCanAccessSpace(ctx.employee_id, ctx.org_id, parent.space_id))) {
        return `${tool}: thread_id not found`;
      }
      return null;
    } else {
      return `${tool}: direct messages are not accessible to this employee`;
    }
  }
  if (!spaceId) return null;
  if (!(await employeeCanAccessSpace(ctx.employee_id, ctx.org_id, spaceId))) {
    return `${tool}: space ${spaceId} is not accessible to this employee`;
  }
  return null;
}

// ─── send_message (Phase 3 unified tool) ─────────────────────────────────

export type SendMessageTarget =
  | { space_id: string }
  | { thread_id: string }
  | { user_id: string };

export type SendMessageArgs = {
  caller_employee_slug: string;
  target?: SendMessageTarget;
  space_id?: string;
  thread_id?: string;
  user_id?: string;
  content: string;
  source_message_id?: string | null;
};

/**
 * Phase 3 of agent-chat unification — unified message-send tool.
 * Target is one of:
 *   - { space_id }   — post in an existing space
 *   - { thread_id }  — reply in a thread (parent message id)
 *   - { user_id }    — DM target user; creates DM space if missing
 *
 * Tier 'full', but the employee's own plain post runs without approval at
 * every trust level (employeeOwnChatMessageAutoExecutes); Defty and
 * unexpected arguments keep the trust gate, and a stopped employee is refused.
 */
export const SEND_MESSAGE_SINGLE_TARGET_ERROR =
  'send_message: name only one place (space_id, thread_id, or user_id)';
const SEND_MESSAGE_TARGET_SHAPE_ERROR =
  'send_message: target must be an object like { space_id }, { thread_id }, or { user_id }';

function nonEmptyTargetId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function parseSendMessageTarget(
  args: Record<string, unknown>,
): { target: SendMessageTarget } | { error: string } {
  const topLevel: SendMessageTarget[] = [];
  const topSpace = nonEmptyTargetId(args.space_id);
  const topThread = nonEmptyTargetId(args.thread_id);
  const topUser = nonEmptyTargetId(args.user_id);
  if (topSpace) topLevel.push({ space_id: topSpace });
  if (topThread) topLevel.push({ thread_id: topThread });
  if (topUser) topLevel.push({ user_id: topUser });

  if (args.target !== undefined) {
    if (!args.target || typeof args.target !== 'object' || Array.isArray(args.target)) {
      return { error: SEND_MESSAGE_TARGET_SHAPE_ERROR };
    }
    const rawTarget = args.target as Record<string, unknown>;
    const nested: SendMessageTarget[] = [];
    const spaceId = nonEmptyTargetId(rawTarget.space_id);
    const threadId = nonEmptyTargetId(rawTarget.thread_id);
    const userId = nonEmptyTargetId(rawTarget.user_id);
    if (spaceId) nested.push({ space_id: spaceId });
    if (threadId) nested.push({ thread_id: threadId });
    if (userId) nested.push({ user_id: userId });
    if (!nested.length) return { error: SEND_MESSAGE_TARGET_SHAPE_ERROR };
    if (nested.length > 1 || topLevel.length > 0) return { error: SEND_MESSAGE_SINGLE_TARGET_ERROR };
    return { target: nested[0]! };
  }

  if (topLevel.length > 1) return { error: SEND_MESSAGE_SINGLE_TARGET_ERROR };
  if (topLevel.length === 1) return { target: topLevel[0]! };
  return { error: 'send_message: target must include space_id, thread_id, or user_id' };
}

export async function sendMessage(
  args: SendMessageArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (isMessageTooLong(args.content)) return errorResult(MESSAGE_TOO_LONG_ERROR);
  if (typeof args.content !== 'string' || !args.content.trim()) return errorResult('send_message requires content');

  const { content } = args;
  const parsedTarget = parseSendMessageTarget(args as Record<string, unknown>);
  if ('error' in parsedTarget) {
    return errorResult(parsedTarget.error);
  }
  const target = parsedTarget.target;
  const postingOnlyRefusal = await postingOnlyTargetRefusal('send_message', args as Record<string, unknown>, ctx);
  if (postingOnlyRefusal) return errorResult(postingOnlyRefusal);
  const cited = await verifiedCitedMessage(ctx, args.source_message_id);
  if ('refusal' in cited) return citedMessageError(cited.refusal, 'send_message');

  // Shared guard rails before any side effect (a DM space is created below):
  // storm detector for thread replies, active/deleted, circuit breaker. The
  // daily action cap was charged by dispatchTool.
  const guard = await checkEmployeeChatPost({
    orgId: ctx.org_id,
    employeeId: ctx.employee_id,
    parentId: 'thread_id' in target ? target.thread_id : null,
  });
  if (!guard.ok) return errorResult(employeeChatPostToolError(guard));

  // Resolve target → { spaceId, parentId? } so the rest is uniform.
  let spaceId: string;
  let parentId: string | null = null;

  if ('space_id' in target) {
    spaceId = target.space_id;
  } else if ('thread_id' in target) {
    const [parent] = await db
      .select({ id: messages.id, space_id: messages.space_id })
      .from(messages)
      .where(and(eq(messages.id, target.thread_id), eq(messages.org_id, ctx.org_id), isNotHiddenMessageSql(messages.metadata)))
      .limit(1);
    // A thread in a space this employee cannot access is reported exactly
    // like a missing one (no space id).
    if (!parent || !(await employeeCanAccessSpace(ctx.employee_id, ctx.org_id, parent.space_id))) {
      return errorResult('send_message: thread_id not found');
    }
    spaceId = parent.space_id;
    parentId = parent.id;
  } else if ('user_id' in target) {
    const chat = await directChatWith(target.user_id, ctx);
    if ('refusal' in chat) return errorResult(chat.refusal);
    spaceId = chat.spaceId;
  } else {
    return errorResult('send_message: target must include space_id, thread_id, or user_id');
  }

  // Org-scope guard
  if (!(await employeeCanAccessSpace(ctx.employee_id, ctx.org_id, spaceId))) {
    return errorResult(`send_message: space ${spaceId} is not accessible to this employee`);
  }

  if (!employeeOwnChatMessageAutoExecutes('send_message', args as Record<string, unknown>, ctx, guard)) {
    return queueAction(
      'send_message',
      { ...args, resolved_space_id: spaceId, parent_id: parentId } as Record<string, unknown>,
      ctx,
      cited.messageId,
    );
  }

  return executeSendMessage({ orgId: ctx.org_id, spaceId, content, parentId, ctx }, {
    citedMessageId: cited.deliveredId, manual: !ctx.runtime_request_key, source: args.source_message_id,
  });
}

/** The direct chat of this employee with somebody it may write to, made when the two have none. */
async function directChatWith(personId: string, ctx: ToolContext): Promise<{ spaceId: string } | { refusal: string }> {
  const shadowUserId = await getShadowUserId(ctx.employee_id);
  if (!shadowUserId) return { refusal: `send_message: no shadow user for employee ${ctx.employee_id}` };
  // An agent an owner made a guest may message only people who share a
  // space with it; anyone else is answered like an unknown id.
  if (!(await isActiveOrgMember(ctx.org_id, personId))
    || !canSeePerson(await visiblePersonIds(await peopleViewer(ctx.org_id, shadowUserId)), personId)) {
    return { refusal: 'send_message: user_id is not an active member of this workspace' };
  }
  return { spaceId: await findOrCreateDmSpace(ctx.org_id, shadowUserId, personId) };
}

/**
 * The chat of a message that waited for approval. One to a person goes to the
 * chat with that person, looked up now by the rule of a new message. The chat
 * kept with the action counts only when it names no person.
 */
export async function approvedMessageChat(
  params: Record<string, unknown>,
  keptSpaceId: string,
  ctx: ToolContext,
): Promise<{ spaceId: string } | { refusal: string }> {
  const target = params.target && typeof params.target === 'object' ? params.target as Record<string, unknown> : {};
  const personId = nonEmptyTargetId(target.user_id) ?? nonEmptyTargetId(params.user_id);
  if (!personId) return { spaceId: keptSpaceId };
  // The text too, before a chat is made for it: whom it names may have left since.
  const refusal = await postingOnlyTargetRefusal('send_message', params, ctx)
    ?? await employeeMentionWriteError('send_message', { content: params.content }, ctx);
  if (refusal) return { refusal };
  return directChatWith(personId, ctx);
}

export async function executeSendMessage(opts: {
  orgId: string;
  spaceId: string;
  content: string;
  parentId: string | null;
  ctx: ToolContext;
  messageId?: string;
}, execOpts?: { manual?: boolean; source?: string | null; skipReceipt?: boolean; citedMessageId?: string | null }): Promise<ToolResult> {
  const { orgId, spaceId, content, ctx } = opts;
  let parentId = opts.parentId;
  const referenceError = await employeeMentionWriteError('send_message', { content }, ctx);
  if (referenceError) return errorResult(referenceError);
  try {
    if (!(await employeeCanAccessSpace(ctx.employee_id, orgId, spaceId))) {
      return errorResult(`send_message: space ${spaceId} is not accessible to this employee`);
    }
    // A thread reply must stay in its thread's space (the Agent Channel reply
    // accepts a runtime-supplied thread id).
    if (parentId && !(await verifyParentMessageMatches(parentId, spaceId, orgId))) {
      return errorResult(`send_message: thread ${parentId} is not in space ${spaceId}`);
    }
    if (parentId) parentId = await threadRootId(parentId, orgId);

    const shadowUserId = await getShadowUserId(ctx.employee_id);
    if (!shadowUserId) {
      return errorResult(`send_message: no shadow user for employee ${ctx.employee_id}`);
    }

    const messageId = opts.messageId ?? crypto.randomUUID();
    const inserted = await insertInHeldRoom(spaceId, shadowUserId, sql`insert into messages (id, org_id, space_id, user_id, content, parent_id)
      select ${messageId}, ${orgId}, ${spaceId}, ${shadowUserId}, ${content}, ${parentId}
      where (${currentEmployeeSpaceAuthoritySql(sql`${orgId}`, sql`${ctx.employee_id}`, sql`${spaceId}`)}
        or exists (select 1 from agent_employees internal_employee join spaces internal_space
          on internal_space.id = ${spaceId} and internal_space.org_id = internal_employee.org_id
          where internal_employee.id = ${ctx.employee_id} and internal_employee.org_id = ${orgId}
            and internal_employee.is_active = true and internal_employee.runtime_kind = 'defty_system'
            and internal_employee.slug = ${DEFTY_SYSTEM_EMPLOYEE_SLUG} and internal_employee.is_byoa = false
            and internal_space.type = 'public' and internal_space.is_archived = false))
        and ${ctx.channel_event_id ? agentMayActOnEventSql(sql`${ctx.channel_event_id}`) : sql`true`}
        and ${postingOnlyWriteAllowedSql(sql`${orgId}`, sql`${ctx.employee_id}`, sql`${spaceId}`)}
      returning id`);
    const insertedRows = Array.isArray(inserted) ? inserted : (inserted as { rows?: unknown[] }).rows ?? [];
    if (insertedRows.length === 0) return errorResult('send_message: source or destination is no longer accessible');
    const [row] = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1);

    const author = await messageAuthor(shadowUserId);
    if (row) await announceEmployeeMessage(row, author, ctx);

    invalidatePlatformContextCacheFor(ctx.employee_id);

    const resultPayload = {
      message_id: row!.id,
      space_id: row!.space_id,
      user_id: row!.user_id,
      content: row!.content,
      parent_id: row!.parent_id,
      created_at: row!.created_at,
    };

    if (!execOpts?.skipReceipt) {
      const actionId = await insertAutoExecActionRow(
        'send_message',
        { space_id: spaceId, content, parent_id: parentId } as Record<string, unknown>,
        ctx,
        execOpts?.citedMessageId,
      );
      await patchActionResult(actionId, resultPayload);
      if (actionId) {
        await generateReceipt({
          actionId,
          orgId,
          employeeId: ctx.employee_id,
          proposer: 'employee',
          proposerId: ctx.employee_id,
          decision: 'auto_executed',
          actionName: 'send_message',
          actionParams: { space_id: spaceId, content, parent_id: parentId },
          resultJson: resultPayload,
        });
      }
    }

    if (execOpts?.manual) await recordManualAnswer(ctx, row!.id, execOpts.source);
    return textResult(resultPayload);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return errorResult(`send_message failed: ${msg}`);
  }
}

/**
 * Find an existing 1:1 DM space between two users in the same org,
 * or create one if it doesn't exist.
 */
async function findOrCreateDmSpace(
  orgId: string,
  userIdA: string,
  userIdB: string,
): Promise<string> {
  const existing = await db.execute(sql`
    SELECT s.id FROM spaces s
    WHERE s.org_id = ${orgId}
      AND s.type = 'dm'
      AND EXISTS (SELECT 1 FROM space_members WHERE space_id = s.id AND user_id = ${userIdA})
      AND EXISTS (SELECT 1 FROM space_members WHERE space_id = s.id AND user_id = ${userIdB})
      AND (SELECT COUNT(*) FROM space_members WHERE space_id = s.id) = ${userIdA === userIdB ? 1 : 2}
    LIMIT 1
  `);
  if (existing.rows.length > 0) {
    return (existing.rows[0] as { id: string }).id;
  }

  const [space] = await db
    .insert(spaces)
    .values({
      org_id: orgId,
      name: 'DM',
      type: 'dm',
      created_by: userIdA,
    })
    .returning();
  await db
    .insert(spaceMembers)
    .values([
      { space_id: space!.id, user_id: userIdA },
      { space_id: space!.id, user_id: userIdB },
    ])
    .onConflictDoNothing();
  return space!.id;
}
