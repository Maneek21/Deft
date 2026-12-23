// Handler: task-status-effects. What follows a task's status change, after the
// person who made it has their answer: the assignee's notice, the agent's
// event, the workflow rules and the line in linked spaces.
//
// Delivery is at least once. The notice, the rule jobs and the messages commit
// together with the job's `applied` mark, so a repeated run does not make them
// again; the agent's event has its own idempotency key, and the Inbox copy of
// a notice is made once per notice.
import { and, eq, sql } from 'drizzle-orm';
import { messages, notifications, projects, projectSpaces, tasks, users, workflowRules } from '@deft/db/schema';
import { emitCurrentMessageToSpaceViewers } from '../../lib/agent-message-run-details.js';
import { syncNotificationToAttention, transitionAttentionItem } from '../../lib/attention.js';
import { db } from '../../lib/db.js';
import { writableTaskCondition } from '../../lib/deleted-project.js';
import { publishTaskChannelEventForAssignee } from '../../lib/dispatch-agent-task.js';
import { createNotificationIfAllowed } from '../../lib/notification-policy.js';
import { noticeSenderName } from '../../lib/people-visibility.js';
import { enqueue, QUEUE_NAMES, RetryLaterJobError } from '../../lib/queues.js';
import type { TaskStatusEffects } from '../../lib/task-status-effects.js';
import { visibleTaskSql } from '../../lib/task-visibility.js';
import { emitToUser, getIO } from '../../socket.js';
import { jobOrgId } from '../job-org.js';
import type { JobData } from '../types.js';

const STATUS_LABELS: Record<string, string> = {
  backlog: 'Backlog', todo: 'To Do', in_progress: 'In Progress', in_review: 'In Review', done: 'Done', cancelled: 'Cancelled',
};

export async function handleTaskStatusEffects(job: JobData): Promise<void> {
  const change = job.data as TaskStatusEffects & { applied?: boolean };
  const orgId = jobOrgId(job);
  if (!orgId || !change.task_id || !change.new_status) return;

  // The changes of one task are told in the order they were made.
  const waiting = await db.execute(sql`
    SELECT 1 FROM job_queue self JOIN job_queue earlier
      ON earlier.queue = self.queue AND earlier.name = self.name AND earlier.org_id = self.org_id
      AND earlier.status IN ('pending', 'running')
      AND earlier.data->>'task_id' = self.data->>'task_id'
      AND (earlier.created_at, earlier.id) < (self.created_at, self.id)
    WHERE self.id = ${job.id} LIMIT 1`);
  if (waiting.rows.length > 0) throw new RetryLaterJobError('an earlier change of this task comes first', 1_000);

  if (!change.applied) await apply(job, change, orgId);
  await copyNoticeToInbox(change, orgId);
}

async function apply(job: JobData, change: TaskStatusEffects, orgId: string): Promise<void> {
  const assigneeId = change.assignee_id && change.assignee_id !== change.actor_user_id ? change.assignee_id : null;
  // As it is now: a task deleted since tells nobody, and an assignee who may
  // no longer see it is not told.
  const [current] = await db.select({
    task: {
      id: tasks.id, project_id: tasks.project_id, number: tasks.number, title: tasks.title,
      description: tasks.description, priority: tasks.priority,
    },
    prefix: projects.prefix,
    assignee_sees: assigneeId ? sql<boolean>`(${visibleTaskSql(assigneeId)})` : sql<boolean>`false`,
  }).from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.project_id))
    .where(and(eq(tasks.id, change.task_id), eq(tasks.org_id, orgId), writableTaskCondition()))
    .limit(1);
  if (!current) return;

  const { task, prefix } = current;
  const taskKey = `${prefix}-${task.number}`;
  const tellAssignee = current.assignee_sees === true ? assigneeId : null;

  if (tellAssignee) {
    await publishTaskChannelEventForAssignee({
      orgId,
      task: { ...task, status: change.new_status, assignee_id: tellAssignee },
      projectPrefix: prefix,
      actorUserId: change.actor_user_id,
      kind: 'task.status_changed',
      idempotencyKey: `activity:${change.activity_id}`,
      payload: { old_status: change.old_status, new_status: change.new_status },
      rethrow: true,
    });
  }

  const { notice, posted, actorName } = await db.transaction(async (tx) => {
    // Only the current owner of the job applies it, and only once.
    const marked = await tx.execute(sql`
      UPDATE job_queue SET data = data || '{"applied": true}'::jsonb
      WHERE id = ${job.id} AND lock_token = ${job.lockToken ?? null} AND status = 'running'
        AND lock_expires_at > now() AND NOT data ? 'applied'
      RETURNING id`);
    if (marked.rows.length === 0) throw new Error('task-status-effects lost its job lease');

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
      content: `${actor?.name ?? 'Someone'} changed ${taskKey} status to ${change.new_status.replace(/_/g, ' ')}`,
    }))).returning() : [];

    return { notice, posted, actorName: actor?.name ?? null };
  });

  // Live updates only: what they show is already stored.
  if (notice) emitToUser(notice.org_id, notice.user_id, 'notification:new', notice);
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

/** The notice's Inbox item. Closing or reassigning the task since closes it too, as it would have. */
async function copyNoticeToInbox(change: TaskStatusEffects, orgId: string): Promise<void> {
  const [notice] = await db.select().from(notifications)
    .where(and(eq(notifications.id, change.notice_id), eq(notifications.org_id, orgId))).limit(1);
  if (!notice) return;
  const item = await syncNotificationToAttention(notice);
  if (!item) return;
  const [task] = await db.select({ status: tasks.status, assignee_id: tasks.assignee_id }).from(tasks)
    .where(and(eq(tasks.id, change.task_id), eq(tasks.org_id, orgId))).limit(1);
  const closedSince = task && task.status !== change.new_status && ['done', 'cancelled'].includes(task.status);
  if (!task || (!closedSince && task.assignee_id === change.assignee_id)) return;
  await transitionAttentionItem({
    orgId,
    userId: item.user_id,
    itemId: item.id,
    state: 'resolved',
    resolution: closedSince ? (task.status === 'done' ? 'task_completed' : 'task_cancelled') : 'task_reassigned',
    actorUserId: change.actor_user_id,
    expectedVersion: item.version,
  });
}
