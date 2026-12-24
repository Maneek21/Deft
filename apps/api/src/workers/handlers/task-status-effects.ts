// Handler: task-status-effects. What follows a task's status change, after the
// person who made it has their answer: the assignee's notice, the agent's
// event, the workflow rules and the line in linked spaces.
//
// Delivery is at least once. The notice, the agent's event, the rule jobs and
// the messages commit together with the job's `applied` mark, so a repeated run
// does not make them again; the Inbox copy of a notice is made once per notice.
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { attentionItems, jobQueue, messages, notifications, projects, projectSpaces, taskActivity, tasks, users, workflowRules } from '@deft/db/schema';
import { emitCurrentMessageToSpaceViewers } from '../../lib/agent-message-run-details.js';
import { programPolls } from '../../lib/agent-personal-program.js';
import { syncNotificationToAttention, transitionAttentionItem } from '../../lib/attention.js';
import { db } from '../../lib/db.js';
import { writableTaskCondition } from '../../lib/deleted-project.js';
import { publishTaskChannelEventForAssignee } from '../../lib/dispatch-agent-task.js';
import { emitVisibleNotification } from '../../lib/notification-delivery.js';
import { createNotificationIfAllowed } from '../../lib/notification-policy.js';
import { noticeSenderName } from '../../lib/people-visibility.js';
import { enqueue, QUEUE_NAMES, RetryLaterJobError } from '../../lib/queues.js';
import { activeInOrgSql } from '../../lib/resolve-assignee.js';
import type { TaskStatusEffects } from '../../lib/task-status-effects.js';
import { visibleTaskSql } from '../../lib/task-visibility.js';
import { getIO } from '../../socket.js';
import { jobOrgId } from '../job-org.js';
import type { JobData } from '../types.js';

const STATUS_LABELS: Record<string, string> = {
  backlog: 'Backlog', todo: 'To Do', in_progress: 'In Progress', in_review: 'In Review', done: 'Done', cancelled: 'Cancelled',
};

export async function handleTaskStatusEffects(job: JobData): Promise<void> {
  const change = job.data as TaskStatusEffects & { applied?: boolean };
  const orgId = jobOrgId(job);
  if (!orgId || !change.task_id || !change.new_status) return;

  // The changes of one task are told in the order they were made. The claim
  // already keeps that order (dequeueJob); this is the safety net.
  const { rows: [self] } = await db.execute<{ waits: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM job_queue earlier
      WHERE earlier.queue = self.queue AND earlier.name = self.name AND earlier.org_id = self.org_id
        AND earlier.status IN ('pending', 'running')
        AND earlier.data->>'task_id' = self.data->>'task_id'
        AND (earlier.created_at, earlier.id) < (self.created_at, self.id)) AS waits
    FROM job_queue self WHERE self.id = ${job.id}`);
  if (self?.waits) throw new RetryLaterJobError('an earlier change of this task comes first', 1_000);

  if (!change.applied) await apply(job, change, orgId);
  await copyNoticeToInbox(change, orgId);
}

async function apply(job: JobData, change: TaskStatusEffects, orgId: string): Promise<void> {
  const assigneeId = change.assignee_id && change.assignee_id !== change.actor_user_id ? change.assignee_id : null;
  const told = await db.transaction(async (tx) => {
    // Only the current owner of the job applies it, and only once.
    const marked = await tx.execute(sql`
      UPDATE job_queue SET data = data || '{"applied": true}'::jsonb
      WHERE id = ${job.id} AND lock_token = ${job.lockToken ?? null} AND status = 'running'
        AND lock_expires_at > now() AND NOT data ? 'applied'
      RETURNING id`);
    if (marked.rows.length === 0) throw new Error('task-status-effects lost its job lease');

    // As it is now: a task deleted since tells nobody, and an assignee who has
    // left or may no longer see it is not told.
    const [current] = await tx.select({
      task: {
        id: tasks.id, project_id: tasks.project_id, number: tasks.number, title: tasks.title,
        description: tasks.description, priority: tasks.priority,
      },
      prefix: projects.prefix,
      tell_assignee: assigneeId
        ? sql<boolean>`(${visibleTaskSql(assigneeId)} AND ${activeInOrgSql(orgId, assigneeId)})` : sql<boolean>`false`,
    }).from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.project_id))
      .where(and(eq(tasks.id, change.task_id), eq(tasks.org_id, orgId), writableTaskCondition()))
      .limit(1);
    if (!current) return null;

    const { task, prefix } = current;
    const taskKey = `${prefix}-${task.number}`;
    const tellAssignee = current.tell_assignee ? assigneeId : null;

    const employeeId = tellAssignee && !change.handed_over ? await publishTaskChannelEventForAssignee({
      orgId,
      task: { ...task, status: change.new_status, assignee_id: tellAssignee },
      projectPrefix: prefix,
      actorUserId: change.actor_user_id,
      kind: 'task.status_changed',
      idempotencyKey: `activity:${change.activity_id}`,
      payload: { old_status: change.old_status, new_status: change.new_status },
      executor: tx,
    }) : null;

    const [actor] = await tx.select({ name: users.name }).from(users).where(eq(users.id, change.actor_user_id)).limit(1);

    const notice = tellAssignee ? await createNotificationIfAllowed({
      id: change.notice_id,
      org_id: orgId,
      user_id: tellAssignee,
      type: 'task_updated',
      title: `${await noticeSenderName(orgId, { id: change.actor_user_id, name: actor?.name }, tellAssignee, tx)} moved ${taskKey} to ${STATUS_LABELS[change.new_status] ?? change.new_status}`,
      body: task.title,
      link: `/tasks?task=${taskKey}`,
      metadata: { task_id: task.id },
    }, { channel: 'tasks' }, tx) : null;

    // Task 5.7: the rules on this status change (trigger_config.to_status).
    const rules = await tx.select({ id: workflowRules.id, trigger_config: workflowRules.trigger_config })
      .from(workflowRules)
      .where(and(
        eq(workflowRules.org_id, orgId),
        eq(workflowRules.trigger_type, 'task.status_changed'),
        eq(workflowRules.is_active, true),
      ));
    for (const rule of rules) {
      const toStatus = (rule.trigger_config as Record<string, unknown> | null)?.to_status;
      if (toStatus && toStatus !== change.new_status) continue;
      await enqueue(QUEUE_NAMES.AGENT_JOBS, 'workflow-execute', {
        workflow_id: rule.id,
        task_id: task.id,
        actor_user_id: change.actor_user_id,
        org_id: orgId,
      }, { executor: tx });
    }

    const linkedSpaces = await tx.select({ space_id: projectSpaces.space_id })
      .from(projectSpaces)
      .where(eq(projectSpaces.project_id, task.project_id));
    const posted = linkedSpaces.length > 0 ? await tx.insert(messages).values(linkedSpaces.map(({ space_id }) => ({
      org_id: orgId,
      space_id,
      user_id: change.actor_user_id,
      // The time of the change, so the line stands before anything written after it.
      created_at: sql`(SELECT created_at FROM ${jobQueue} WHERE id = ${job.id})`,
      content: `${actor?.name ?? 'Someone'} changed ${taskKey} status to ${change.new_status.replace(/_/g, ' ')}`,
    }))).returning() : [];

    return { employeeId, notice, posted, actorName: actor?.name ?? null };
  });
  if (!told) return;

  // Live updates only: what they show is already stored.
  const { employeeId, notice, posted, actorName } = told;
  if (employeeId) programPolls.notify(orgId, employeeId);
  if (notice) {
    await emitVisibleNotification({ id: notice.id, org_id: notice.org_id, user_id: notice.user_id })
      .catch(() => console.warn('[task-status-effects] live notice not sent'));
  }
  const io = getIO();
  if (!io) return;
  for (const message of posted) {
    await emitCurrentMessageToSpaceViewers(io, message.space_id, 'message:new', {
      ...message,
      user_name: actorName,
      user_avatar: null,
      reactions: [],
      reply_count: 0,
      latest_reply_at: null,
    }).catch(() => console.warn('[task-status-effects] live message not sent'));
  }
}

/**
 * The notice's Inbox item. A task closed, given away or deleted since has
 * nothing left to open: its notice counts as read, so the Inbox does not pick
 * it up later either, and an item that is already there is closed.
 */
async function copyNoticeToInbox(change: TaskStatusEffects, orgId: string): Promise<void> {
  const [notice] = await db.select().from(notifications)
    .where(and(eq(notifications.id, change.notice_id), eq(notifications.org_id, orgId))).limit(1);
  if (!notice) return;
  let overtaken = await overtakenBy(change, orgId);
  let item: Pick<typeof attentionItems.$inferSelect, 'id' | 'user_id' | 'version'> | null | undefined;
  if (overtaken) {
    await db.update(notifications).set({ is_read: true })
      .where(and(eq(notifications.id, notice.id), eq(notifications.org_id, orgId)));
    [item] = await db.select({ id: attentionItems.id, user_id: attentionItems.user_id, version: attentionItems.version })
      .from(attentionItems)
      .where(and(eq(attentionItems.org_id, orgId), eq(attentionItems.user_id, notice.user_id),
        eq(attentionItems.source_event_id, `notification:${notice.id}`)))
      .limit(1);
  } else {
    item = await syncNotificationToAttention(notice);
    // Closed while the item was being made: that request found no item to close.
    if (item) overtaken = await overtakenBy(change, orgId);
  }
  if (!item || !overtaken) return;
  await transitionAttentionItem({
    orgId,
    userId: item.user_id,
    itemId: item.id,
    state: 'resolved',
    resolution: overtaken,
    actorUserId: change.actor_user_id,
    expectedVersion: item.version,
  });
}

/** How the task was closed, given away, moved to another due date or deleted since this change, if it was. */
async function overtakenBy(change: TaskStatusEffects, orgId: string): Promise<string | null> {
  // Its activity also shows a task closed or given away and put back since.
  const later = (what: SQL) => sql<boolean>`EXISTS (
    SELECT 1 FROM ${taskActivity} later JOIN ${taskActivity} own ON own.id = ${change.activity_id}
    WHERE later.org_id = ${orgId} AND later.task_id = ${change.task_id} AND later.created_at > own.created_at AND ${what})`;
  const [task] = await db.select({
    status: tasks.status,
    assignee_id: tasks.assignee_id,
    closed_again: later(sql`later.action = 'status_changed' AND later.new_value IN ('done', 'cancelled')`),
    given_away: later(sql`later.action = 'assigned'`),
    due_again: later(sql`later.action = 'due_date_changed'`),
  }).from(tasks)
    .where(and(eq(tasks.id, change.task_id), eq(tasks.org_id, orgId), writableTaskCondition())).limit(1);
  if (!task) return 'task_deleted';
  if (task.closed_again || (task.status !== change.new_status && ['done', 'cancelled'].includes(task.status))) {
    return task.status === 'cancelled' ? 'task_cancelled' : 'task_completed';
  }
  if (task.given_away || task.assignee_id !== change.assignee_id) return 'task_reassigned';
  return task.due_again ? 'task_due_date_changed' : null;
}
