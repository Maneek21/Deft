import { writableTaskCondition } from '../../lib/deleted-project.js';
import { logId, logNumber } from '../../lib/log-metadata.js';
// Handler: find overdue/stalled tasks and send nudges
import type { JobData } from '../types.js';
import { db } from '../../lib/db.js';
import {
  agentActions,
  agentEmployees,
  tasks,
  projects,
  notifications,
  agentNudges,
  users,
  orgMembers,
  taskComments,
} from '@deft/db/schema';
import { eq, and, lt, sql, gte, inArray, isNotNull, isNull, type SQL } from 'drizzle-orm';
import { employeeNotPostingOnlyCondition } from '../../lib/agent-posting-only.js';
import { personalWorkAllowedSql } from '../../lib/agent-personal-work.js';
import { acceptsTriggerSql } from '../../lib/agent-trigger-authority.js';
import { triggerTaskSql } from '../../lib/agent-work-lease.js';
import { emitOrgTaskEvent, emitToUser } from '../../socket.js';
import { enqueue, QUEUE_NAMES } from '../../lib/queues.js';
import type { TriggerInvocation } from './employee-trigger.js';
import { daysUntilDue, dueDay, isOverdue, resolveViewerTimezone } from '../../lib/task-dates.js';
import { createNotificationIfAllowed } from '../../lib/notification-policy.js';
import { buildTaskNudgeDigest } from '../../lib/notification-digests.js';
import { unrestrictedTaskCondition, visibleTaskSql } from '../../lib/task-visibility.js';
import { noticeNamesGuestHiddenTaskSql } from '../../lib/native-mention-visibility.js';

// Phase 6 — per-kind trigger routing. Stalled tasks and overdue tasks are
// separate kinds so an employee can subscribe to just one. If the org has
// a subscribed employee for a given kind, we hand the nudge off to the
// `employee-trigger` dispatcher and skip the built-in notification path
// for that (kind, task) pair.
const NUDGE_STALLED_KIND = 'event:task-stalled';
const NUDGE_OVERDUE_KIND = 'event:task-overdue';

/**
 * The employee that is asked about this kind of trigger: of those subscribed,
 * the one that has been there longest. With a task, only one that may see it,
 * in the projects it is kept to (none named: all of them). For an employee
 * that is a guest of the workspace these are the tasks of its projects and the
 * tasks that name it (task-visibility.ts). A restricted task's nudge never
 * goes to an employee: the trigger's title and goal are stored on an agent
 * action that the workspace's agent activity lists. For any other task the
 * nudge goes to the person instead, as when no employee is subscribed.
 */
export async function findNudgeEmployee(orgId: string, triggerKind: string, taskId?: string) {
  const [row] = await db
    .select()
    .from(agentEmployees)
    .where(
      and(
        eq(agentEmployees.org_id, orgId),
        eq(agentEmployees.is_active, true),
        employeeNotPostingOnlyCondition(),
        acceptsTriggerSql({
          kind: triggerKind,
          ...(taskId ? { context: sql`jsonb_build_object('task_id', ${taskId}::text)` } : {}),
        }),
        sql`${triggerKind} = ANY(${agentEmployees.trigger_subscriptions})`,
        taskId ? sql`exists (select from ${tasks} where ${tasks.id} = ${taskId} and ${tasks.org_id} = ${agentEmployees.org_id}
          and ${unrestrictedTaskCondition()} and ${visibleTaskSql(agentEmployees.user_id)}
          and (cardinality(coalesce(${agentEmployees.project_ids}, ARRAY[]::text[])) = 0 or ${tasks.project_id} = any(${agentEmployees.project_ids})))` : undefined,
      ),
    )
    .orderBy(agentEmployees.created_at, agentEmployees.id)
    .limit(1);
  return row ?? null;
}

// Task 3.11 — proactive agent comment on a task, authored by the given
// employee's shadow user. Dedups within 7d: we only post one agent comment
// per task per week across any proactive-comment source. Silently no-ops on
// DB errors so a failed comment never blocks the rest of the nudge pass.
const PROACTIVE_COMMENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function buildProactiveCommentBody(
  nudgeType: 'stalled' | 'overdue' | 'workload_imbalance',
  taskIdentifier: string,
): string {
  switch (nudgeType) {
    case 'stalled':
      return `Noticed ${taskIdentifier} has been In Progress for 48h without updates — is there a blocker?`;
    case 'overdue':
      return `Heads up: ${taskIdentifier} is past its due date. Can we push it forward or replan?`;
    case 'workload_imbalance':
      return `Flagging ${taskIdentifier} — the assignee's queue looks heavy this week. Consider reassigning or deferring.`;
  }
}

export async function postProactiveAgentComment(params: {
  orgId: string;
  taskId: string;
  agentUserId: string;
  body: string;
}): Promise<void> {
  const { orgId, taskId, agentUserId, body } = params;
  try {
    const [task] = await db.select({ id: tasks.id }).from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.org_id, orgId), writableTaskCondition(),
        // A nudge may be delivered for the owner's task. Never impersonate
        // their personal program with a server-authored comment.
        personalWorkAllowedSql({ kind: 'seat', orgId, userId: agentUserId, actor: null }))).limit(1);
    if (!task) return;
    const since = new Date(Date.now() - PROACTIVE_COMMENT_WINDOW_MS);
    const existing = await db
      .select({ id: taskComments.id })
      .from(taskComments)
      .where(
        and(
          eq(taskComments.task_id, taskId),
          eq(taskComments.user_id, agentUserId),
          eq(taskComments.is_deleted, false),
          gte(taskComments.created_at, since),
        ),
      )
      .limit(1);
    if (existing.length > 0) return;

    await db.insert(taskComments).values({
      org_id: orgId,
      task_id: taskId,
      user_id: agentUserId,
      content: body,
    });
    emitOrgTaskEvent(orgId, 'task:updated', { id: taskId, changed_fields: ['comments'] });
  } catch (err) {
    console.error(`[nudge-check] Failed to post proactive comment on task ${logId(taskId)}:`
    );
  }
}

/**
 * Who hears that a task waits: the person who has it. An agent reads no
 * reminders, and somebody who has left gets none: then the person who made the
 * task, else the lead of its project.
 */
const personToldSql = sql<string | null>`(SELECT person.id FROM ${orgMembers} seat JOIN ${users} person ON person.id = seat.user_id
  WHERE seat.org_id = ${tasks.org_id} AND seat.is_active = true AND person.kind = 'human'
    AND person.id IN (${tasks.assignee_id}, ${tasks.created_by}, ${projects.lead_id})
  ORDER BY coalesce(person.id = ${tasks.assignee_id}, false) DESC, person.id = ${tasks.created_by} DESC LIMIT 1)`;

export async function handleNudgeCheck(job: JobData): Promise<void> {
  console.log('[nudge-check] Checking for overdue and stalled tasks');

  const now = new Date();
  const fortyEightHoursAgo = new Date(now.getTime() - 48 * 60 * 60 * 1000);
  const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const twentyFourHoursFromNow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  // A due day is judged where the person told is (lib/task-dates.ts). The SQL
  // windows are widened to cover every time zone, then filtered exactly in JS.
  const twoDaysFromNow = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
  // Memoized, so a person's time zone is read once, not for every task.
  const tzByPerson = new Map<string, string>();
  const getTz = async (task: { org_id: string; told_id: string | null; created_by: string }): Promise<string> => {
    const userId = task.told_id ?? task.created_by;
    const key = `${task.org_id}:${userId}`;
    let tz = tzByPerson.get(key);
    if (tz === undefined) {
      tz = await resolveViewerTimezone({ userId, orgId: task.org_id });
      tzByPerson.set(key, tz);
    }
    return tz;
  };

  try {
    // 1. Query stalled tasks: in_progress and not updated in 48h
    const stalledTasks = await db
      .select({
        id: tasks.id,
        org_id: tasks.org_id,
        title: tasks.title,
        number: tasks.number,
        status: tasks.status,
        assignee_id: tasks.assignee_id,
        told_id: personToldSql,
        created_by: tasks.created_by,
        updated_at: tasks.updated_at,
        project_prefix: projects.prefix,
      })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .where(
        and(
          writableTaskCondition(),
          eq(tasks.status, 'in_progress'),
          lt(tasks.updated_at, fortyEightHoursAgo),
        ),
      );

    // 2. Query overdue tasks: the due day has ended for the person told. The
    //    SQL bound is (now + 24h) to cover any tz offset, then isOverdue()
    //    decides.
    const overdueCandidates = await db
      .select({
        id: tasks.id,
        org_id: tasks.org_id,
        title: tasks.title,
        number: tasks.number,
        status: tasks.status,
        assignee_id: tasks.assignee_id,
        told_id: personToldSql,
        created_by: tasks.created_by,
        due_date: tasks.due_date,
        project_prefix: projects.prefix,
      })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .where(
        and(
          writableTaskCondition(),
          lt(tasks.due_date, twentyFourHoursFromNow),
          sql`${tasks.status} NOT IN ('done', 'cancelled')`,
        ),
      );
    const overdueTasks: typeof overdueCandidates = [];
    for (const t of overdueCandidates) {
      if (isOverdue(t.due_date, await getTz(t), now)) overdueTasks.push(t);
    }

    // Phase 6 — per-org memoized subscription lookups. We resolve each
    // (org_id, trigger_kind) pair at most once per nudge pass so we don't
    // spam the DB with the same query for every task in a large org.
    const stalledEmpByOrg = new Map<string, Awaited<ReturnType<typeof findNudgeEmployee>>>();
    const overdueEmpByOrg = new Map<string, Awaited<ReturnType<typeof findNudgeEmployee>>>();

    const candidateTaskIds = Array.from(new Set([
      ...stalledTasks.map((t) => t.id),
      ...overdueTasks.map((t) => t.id),
    ]));
    const recentNudgeRows = candidateTaskIds.length > 0
      ? await db.select({
          task_id: agentNudges.task_id,
          nudge_type: agentNudges.nudge_type,
          user_id: agentNudges.user_id,
        }).from(agentNudges).where(and(
          inArray(agentNudges.task_id, candidateTaskIds),
          inArray(agentNudges.nudge_type, ['stalled', 'overdue']),
          gte(agentNudges.created_at, twentyFourHoursAgo),
        ))
      : [];
    const recentNudgesByTaskType = new Map<string, Set<string>>();
    for (const row of recentNudgeRows) {
      if (!row.task_id) continue;
      const key = `${row.task_id}:${row.nudge_type}`;
      let set = recentNudgesByTaskType.get(key);
      if (!set) { set = new Set(); recentNudgesByTaskType.set(key, set); }
      set.add(row.user_id);
    }

    // Process stalled tasks
    for (const task of stalledTasks) {
      if (job.signal?.aborted) break;
      if (!stalledEmpByOrg.has(task.org_id)) {
        stalledEmpByOrg.set(task.org_id, await findNudgeEmployee(task.org_id, NUDGE_STALLED_KIND));
      }
      const subscribed = stalledEmpByOrg.get(task.org_id) && await findNudgeEmployee(task.org_id, NUDGE_STALLED_KIND, task.id);
      if (subscribed) {
        // Once in 24 hours, as for a person.
        if (recentNudgesByTaskType.get(`${task.id}:stalled`)?.has(subscribed.user_id)) continue;
        const invocation: TriggerInvocation = {
          employee_id: subscribed.id,
          org_id: task.org_id,
          trigger_kind: NUDGE_STALLED_KIND,
          context: {
            task_id: task.id,
            task_identifier: `${task.project_prefix}-${task.number}`,
            title: task.title,
            assignee_id: task.assignee_id,
            updated_at: task.updated_at,
          },
          goal:
            `Task ${task.project_prefix}-${task.number} ("${task.title}") has been stalled since ${task.updated_at.toISOString()}. ` +
            'Ask the assignee for a status update or suggest an unblock path.',
        };
        await enqueue(
          QUEUE_NAMES.AGENT_JOBS,
          'employee-trigger',
          invocation as unknown as Record<string, unknown>,
        );
        await db.insert(agentNudges).values({
          org_id: task.org_id,
          user_id: subscribed.user_id,
          task_id: task.id,
          nudge_type: 'stalled',
          message: invocation.goal,
        });
        // Task 3.11 — drop a proactive, agent-authored comment on the task
        // so the assignee sees the nudge in-context (not just via DM). The
        // helper dedups within 7d so repeated cron passes do not spam.
        await postProactiveAgentComment({
          orgId: task.org_id,
          taskId: task.id,
          agentUserId: subscribed.user_id,
          body: buildProactiveCommentBody(
            'stalled',
            `${task.project_prefix}-${task.number}`,
          ),
        });
        if (!await leftByAgent(subscribed.id, NUDGE_STALLED_KIND, task)) continue;
      }
      await processNudge({
        taskId: task.id,
        orgId: task.org_id,
        targetUserId: task.told_id,
        nudgeType: 'stalled',
        taskIdentifier: `${task.project_prefix}-${task.number}`,
        message: buildStalledMessage(task.project_prefix, task.number, task.updated_at),
        since: twentyFourHoursAgo,
      });
    }

    // Process overdue tasks
    for (const task of overdueTasks) {
      if (job.signal?.aborted) break;
      if (!overdueEmpByOrg.has(task.org_id)) {
        overdueEmpByOrg.set(task.org_id, await findNudgeEmployee(task.org_id, NUDGE_OVERDUE_KIND));
      }
      const subscribed = overdueEmpByOrg.get(task.org_id) && await findNudgeEmployee(task.org_id, NUDGE_OVERDUE_KIND, task.id);
      if (subscribed) {
        // Once in 24 hours, as for a person.
        if (recentNudgesByTaskType.get(`${task.id}:overdue`)?.has(subscribed.user_id)) continue;
        const invocation: TriggerInvocation = {
          employee_id: subscribed.id,
          org_id: task.org_id,
          trigger_kind: NUDGE_OVERDUE_KIND,
          context: {
            task_id: task.id,
            task_identifier: `${task.project_prefix}-${task.number}`,
            title: task.title,
            assignee_id: task.assignee_id,
            due_date: task.due_date,
          },
          goal:
            `Task ${task.project_prefix}-${task.number} ("${task.title}") is overdue (due ${task.due_date ? dueDay(task.due_date) : 'unset'}). ` +
            'DM the assignee and alert the project lead.',
        };
        await enqueue(
          QUEUE_NAMES.AGENT_JOBS,
          'employee-trigger',
          invocation as unknown as Record<string, unknown>,
        );
        await db.insert(agentNudges).values({
          org_id: task.org_id,
          user_id: subscribed.user_id,
          task_id: task.id,
          nudge_type: 'overdue',
          message: invocation.goal,
        });
        // Task 3.11 — proactive, in-task comment on the overdue card so
        // the assignee gets context where they work. 7d dedup via helper.
        await postProactiveAgentComment({
          orgId: task.org_id,
          taskId: task.id,
          agentUserId: subscribed.user_id,
          body: buildProactiveCommentBody(
            'overdue',
            `${task.project_prefix}-${task.number}`,
          ),
        });
        if (!await leftByAgent(subscribed.id, NUDGE_OVERDUE_KIND, task)) continue;
      }
      await processNudge({
        taskId: task.id,
        orgId: task.org_id,
        targetUserId: task.told_id,
        nudgeType: 'overdue',
        taskIdentifier: `${task.project_prefix}-${task.number}`,
        message: buildOverdueMessage(task.project_prefix, task.number, -daysUntilDue(task.due_date!, await getTz(task), now)),
        since: twentyFourHoursAgo,
      });
    }

    // 3. Upcoming due date reminders — tasks due tomorrow that haven't been nudged
    const upcomingCandidates = await db
      .select({
        id: tasks.id,
        title: tasks.title,
        number: tasks.number,
        due_date: tasks.due_date,
        assignee_id: tasks.assignee_id,
        told_id: personToldSql,
        created_by: tasks.created_by,
        project_prefix: projects.prefix,
        org_id: tasks.org_id,
      })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .where(
        and(
          gte(tasks.due_date, twentyFourHoursAgo),
          lt(tasks.due_date, twoDaysFromNow),
          sql`${tasks.status} NOT IN ('done', 'cancelled')`,
          writableTaskCondition(),
          isNotNull(tasks.assignee_id),
        ),
      );

    const upcomingTasks: typeof upcomingCandidates = [];
    for (const t of upcomingCandidates) {
      if (daysUntilDue(t.due_date!, await getTz(t), now) === 1) upcomingTasks.push(t);
    }

    // Process upcoming due date tasks
    for (const task of upcomingTasks) {
      await processNudge({
        taskId: task.id,
        orgId: task.org_id,
        targetUserId: task.told_id,
        nudgeType: 'upcoming_due',
        taskIdentifier: `${task.project_prefix}-${task.number}`,
        message: `${task.project_prefix}-${task.number} is due tomorrow`,
        since: twentyFourHoursAgo,
      });
    }

    // 4. Workload imbalance detection
    await checkWorkloadImbalance();

    console.log(`[nudge-check] Processed ${logNumber(stalledTasks.length)} stalled, ${logNumber(overdueTasks.length)} overdue, and ${logNumber(upcomingTasks.length)} upcoming due tasks`
    );
  } catch (err) {
    console.error('[nudge-check] Error during nudge check:');
    throw err;
  }
}

interface NudgeParams {
  taskId: string;
  orgId: string;
  targetUserId: string | null;
  nudgeType: 'stalled' | 'overdue' | 'upcoming_due';
  taskIdentifier: string;
  message: string;
  since: Date;
}

/** Whether the agent took up nothing for a day of what it was asked about this task in the last week. Then nobody has heard of it, so the person is told as well. */
async function leftByAgent(employeeId: string, triggerKind: string, task: { id: string; org_id: string }): Promise<boolean> {
  const [row] = await db.select({ id: agentActions.id }).from(agentActions)
    .where(and(eq(agentActions.org_id, task.org_id), eq(agentActions.agent_employee_id, employeeId), eq(agentActions.action, 'trigger_dispatch'),
      isNull(agentActions.runtime_request_key), inArray(agentActions.approval_status, ['pending', 'expired']),
      sql`${agentActions.params}->>'trigger_kind' = ${triggerKind}`, sql`${triggerTaskSql} = ${task.id}`,
      sql`${agentActions.created_at} BETWEEN now() - interval '7 days' AND now() - interval '23 hours'`))
    .limit(1);
  return Boolean(row);
}

/** Whether this kind of nudge for the task went out since then, to `whom`. */
async function nudgedSince(taskId: string, nudgeType: NudgeParams['nudgeType'], since: Date, whom: SQL): Promise<boolean> {
  const [row] = await db.select({ id: agentNudges.id }).from(agentNudges)
    .where(and(eq(agentNudges.task_id, taskId), eq(agentNudges.nudge_type, nudgeType), gte(agentNudges.created_at, since), whom))
    .limit(1);
  return Boolean(row);
}

async function processNudge(params: NudgeParams): Promise<void> {
  const { taskId, orgId, targetUserId, nudgeType, taskIdentifier, message, since } = params;
  if (!targetUserId) return;

  try {
    // Check if a nudge was already sent for this task in the last 24h. What a
    // subscribed agent was asked reminded nobody else.
    if (await nudgedSince(taskId, nudgeType, since, sql`(${agentNudges.user_id} = ${targetUserId}
      OR NOT EXISTS (SELECT 1 FROM users asked WHERE asked.id = ${agentNudges.user_id} AND asked.kind = 'agent'))`)) return;

    // The tasks were read at the start of the pass. When it is somebody else's to hear by now, the next pass tells them.
    const [now] = await db.select({ told_id: personToldSql, assignee_id: tasks.assignee_id }).from(tasks).innerJoin(projects, eq(tasks.project_id, projects.id))
      .where(and(eq(tasks.id, taskId), writableTaskCondition())).limit(1);
    if (now?.told_id !== targetUserId) return;
    // That it is due tomorrow is for whoever does the work, so nobody else hears it.
    if (nudgeType === 'upcoming_due' && now.assignee_id !== targetUserId) return;

    const [existingNotification] = await db
      .select({
        id: notifications.id,
        metadata: notifications.metadata,
      })
      .from(notifications)
      .where(and(
        eq(notifications.org_id, orgId),
        eq(notifications.user_id, targetUserId),
        eq(notifications.type, 'agent_suggestion'),
        eq(notifications.is_read, false),
        gte(notifications.created_at, since),
        sql`${notifications.metadata}->>'nudge_type' = ${nudgeType}`,
        // A digest naming a task now hidden from a guest recipient is not
        // extended (task-visibility.ts); a fresh notice is made instead.
        sql`NOT ${noticeNamesGuestHiddenTaskSql(targetUserId, sql`${notifications.metadata}`, sql`${notifications.org_id}`, sql`${notifications.link}`)}`,
      ))
      .orderBy(sql`${notifications.created_at} DESC`)
      .limit(1);

    const digest = buildTaskNudgeDigest({
      nudgeType,
      taskId,
      taskIdentifier,
      existingMetadata: existingNotification?.metadata as Record<string, unknown> | null | undefined,
    });

    const notification = existingNotification
      ? (await db.update(notifications)
          .set({
            title: digest.title,
            body: digest.body,
            link: digest.link,
            metadata: digest.metadata,
            updated_at: new Date(),
          })
          .where(eq(notifications.id, existingNotification.id))
          .returning())[0] ?? null
      : await createNotificationIfAllowed({
          org_id: orgId,
          user_id: targetUserId,
          type: 'agent_suggestion',
          title: digest.title,
          body: digest.body,
          link: digest.link,
          metadata: digest.metadata,
        }, { channel: 'tasks' });

    // Insert nudge record
    await db.insert(agentNudges).values({
      org_id: orgId,
      user_id: targetUserId,
      task_id: taskId,
      nudge_type: nudgeType,
      message,
    });

    // Emit notification to user via Socket.io
    if (notification && !existingNotification) {
      emitToUser(notification.org_id, targetUserId, 'notification:new', notification);
    }

    console.log(`[nudge-check] Sent <redacted> nudge for <redacted> to user ${logId(targetUserId)}`);
  } catch (err) {
    console.error(`[nudge-check] Error processing nudge for task ${logId(taskId)}:`);
    // Don't throw — continue processing other tasks
  }
}

function buildStalledMessage(prefix: string, number: number, updatedAt: Date): string {
  const now = new Date();
  const diffMs = now.getTime() - updatedAt.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
  return `${prefix}-${number} has been in progress for ${diffDays} day${diffDays !== 1 ? 's' : ''} with no updates`;
}

function buildOverdueMessage(prefix: string, number: number, diffDays: number): string {
  return `${prefix}-${number} is overdue by ${diffDays} day${diffDays !== 1 ? 's' : ''}`;
}

export async function checkWorkloadImbalance(): Promise<void> {
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  try {
    // Query open tasks grouped by assignee and org
    const workloadRows = await db
      .select({
        org_id: tasks.org_id,
        assignee_id: tasks.assignee_id,
        assignee_name: users.name,
        count: sql<number>`count(*)`,
      })
      .from(tasks)
      .innerJoin(users, eq(tasks.assignee_id, users.id))
      .where(
        and(
          writableTaskCondition(),
          sql`${tasks.assignee_id} IS NOT NULL`,
          sql`${tasks.status} IN ('todo', 'in_progress', 'in_review')`,
          // The counts go to every owner and admin, so a task restricted to
          // named people is not counted (lib/task-visibility.ts).
          unrestrictedTaskCondition(),
        ),
      )
      .groupBy(tasks.org_id, tasks.assignee_id, users.name);

    // Group by org
    const orgWorkloads = new Map<
      string,
      { assignee_id: string; assignee_name: string; count: number }[]
    >();
    for (const row of workloadRows) {
      if (!orgWorkloads.has(row.org_id)) {
        orgWorkloads.set(row.org_id, []);
      }
      orgWorkloads.get(row.org_id)!.push({
        assignee_id: row.assignee_id!,
        assignee_name: row.assignee_name,
        count: Number(row.count),
      });
    }

    for (const [orgId, members] of orgWorkloads) {
      if (members.length < 2) continue; // Need at least 2 people to compare

      const totalTasks = members.reduce((sum, m) => sum + m.count, 0);
      const avg = totalTasks / members.length;

      // Find anyone with 3x or more than average
      const overloaded = members.filter((m) => m.count >= avg * 3 && m.count >= 3);

      if (overloaded.length === 0) continue;

      // Find ALL org owners/admins to notify (per-admin dedup below)
      const orgAdmins = await db
        .select({ user_id: orgMembers.user_id })
        .from(orgMembers)
        .where(
          and(
            eq(orgMembers.org_id, orgId),
            eq(orgMembers.is_active, true),
            sql`${orgMembers.role} IN ('owner', 'admin')`,
          ),
        );

      if (orgAdmins.length === 0) continue;

      for (const person of overloaded) {
        for (const admin of orgAdmins) {
          // Dedup per (admin, overloaded_user) pair: skip if this admin has
          // already been notified about THIS overloaded user in the last 7d.
          // Key: notifications.user_id = admin, metadata.overloaded_user_id =
          // overloaded user, metadata.nudge_type = 'workload_imbalance',
          // metadata.admin_user_id = admin.
          const existingNotification = await db
            .select({ id: notifications.id })
            .from(notifications)
            .where(
              and(
                eq(notifications.org_id, orgId),
                eq(notifications.user_id, admin.user_id),
                gte(notifications.created_at, sevenDaysAgo),
                sql`${notifications.metadata}->>'nudge_type' = 'workload_imbalance'`,
                sql`${notifications.metadata}->>'overloaded_user_id' = ${person.assignee_id}`,
                sql`${notifications.metadata}->>'admin_user_id' = ${admin.user_id}`,
              ),
            )
            .limit(1);

          if (existingNotification.length > 0) continue;

          const message = `Workload imbalance: ${person.assignee_name} has ${person.count} open tasks while the team average is ${Math.round(avg)}. Consider redistributing.`;

          // Create notification — one per (admin, overloaded user) pair.
          const notification = await createNotificationIfAllowed({
            org_id: orgId,
            user_id: admin.user_id,
            type: 'agent_suggestion',
            title: 'Workload Imbalance',
            body: message,
            link: '/tasks',
            metadata: {
              nudge_type: 'workload_imbalance',
              overloaded_user_id: person.assignee_id,
              admin_user_id: admin.user_id,
              task_count: person.count,
              team_average: Math.round(avg),
            },
          }, { channel: 'tasks' });

          if (notification) {
            emitToUser(notification.org_id, admin.user_id, 'notification:new', notification);
          }

          console.log(`[nudge-check] Sent workload imbalance alert for <redacted> to admin ${logId(admin.user_id)} in org ${logId(orgId)}`
          );
        }

        // Separately keep an agent_nudges row per overloaded user (org-wide
        // audit trail). Dedup on (org_id, user_id=overloaded, nudge_type,
        // 7d window) so we don't spam this side-channel — the admin-facing
        // notification dedup above is the load-bearing one.
        const existingNudgeRow = await db
          .select({ id: agentNudges.id })
          .from(agentNudges)
          .where(
            and(
              eq(agentNudges.org_id, orgId),
              eq(agentNudges.nudge_type, 'workload_imbalance'),
              eq(agentNudges.user_id, person.assignee_id),
              gte(agentNudges.created_at, sevenDaysAgo),
            ),
          )
          .limit(1);

        if (existingNudgeRow.length === 0) {
          const [firstTask] = await db
            .select({ id: tasks.id })
            .from(tasks)
            .where(
              and(
                eq(tasks.org_id, orgId),
                eq(tasks.assignee_id, person.assignee_id),
                writableTaskCondition(),
                sql`${tasks.status} IN ('todo', 'in_progress', 'in_review')`,
              ),
            )
            .limit(1);

          if (firstTask) {
            await db.insert(agentNudges).values({
              org_id: orgId,
              user_id: person.assignee_id,
              task_id: firstTask.id,
              nudge_type: 'workload_imbalance',
              message: `Workload imbalance: ${person.assignee_name} has ${person.count} open tasks while the team average is ${Math.round(avg)}. Consider redistributing.`,
            });
          }
        }
      }
    }
  } catch (err) {
    console.error('[nudge-check] Error during workload imbalance check:');
    // Don't throw — this is a supplementary check
  }
}
