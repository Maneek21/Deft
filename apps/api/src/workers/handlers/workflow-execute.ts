import { personalWorkAllowedSql } from '../../lib/agent-personal-work.js';
import { writableTaskCondition } from '../../lib/deleted-project.js';
import { logId, logNumber } from '../../lib/log-metadata.js';
// Handler: workflow-execute — runs a single workflow_rule's actions against
// a task. Queued with the change that started the rule (lib/task-rules.ts).
// The steps never start rules themselves.
//
// The queue delivers at least once. All steps, the run's row and the mark on
// the job commit together, so a job that comes again does nothing. A step that
// fails is undone alone, and the others stay.
//
// v1 action kinds (Task 5.7):
//   - add_comment   { template: string }
//   - assign_to     { user_id: string }   // role-based resolution deferred
//   - add_label     { label_id: string }
//   - notify        { user_id: string, title?: string }
// and, from the rule's settings, a message to its web address.
import type { JobData } from '../types.js';
import { jobOrgId } from '../job-org.js';
import { db } from '../../lib/db.js';
import {
  workflowRules, workflowRuns,
  tasks, taskComments, taskLabels, labels,
  taskRelationships, orgMembers, projects,
} from '@deft/db/schema';
import { clearAdditionalAssigneeForPrimary } from '../../lib/task-additional-assignees.js';
import { workflowRuleSettings } from '@deft/db/task-rules';
import { eq, and, or, ne, isNotNull, notInArray, notExists, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { isTaskCommentTooLong, TASK_COMMENT_TOO_LONG_ERROR } from '@deft/shared';
import { enqueue, QUEUE_NAMES } from '../../lib/queues.js';
import { emitOrgTaskEvent, emitToUser } from '../../socket.js';
import { createNotificationIfAllowed } from '../../lib/notification-policy.js';
import { pauseForSaver, queueWebSend, stillManagesRules, WEB_SEND_STEP } from '../../lib/task-rule-web-sends.js';
import type { TaskRuleEvent } from '../../lib/task-rules.js';
import { guestTaskScopeSql, unrestrictedTaskCondition, visibleTaskSql } from '../../lib/task-visibility.js';
import { fullWorkspaceViewSql } from '../../lib/people-visibility-sql.js';
import { isMissingHeldAccountError, runWithHeldAccounts } from '../../lib/task-held.js';
import { buildConditionalTaskAssignmentRevisionMetadataSql } from '../../lib/task-assignment-revision.js';

interface WorkflowExecuteJobData {
  workflow_id: string;
  task_id: string;
  actor_user_id: string;
  /** Org of the rule and task; the job runs only when the rule is in it. */
  org_id: string;
  /** The change that started the rule; absent on a job from before it was sent along. */
  event?: TaskRuleEvent;
}

type WorkflowAction =
  | { kind: 'add_comment'; template: string }
  | { kind: 'assign_to'; user_id: string }
  | { kind: 'add_label'; label_id: string }
  | { kind: 'notify'; user_id: string; title?: string }
  // Block 2.5 — when the triggering task enters `done`, find every task
  // that this one was blocking and notify that task's assignee.
  | { kind: 'unblock_dependents' };

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Workflow jobs only act as, and address, active members of the rule's org. */
async function isActiveMember(orgId: string, userId: string, executor: Pick<typeof db, 'select'> = db): Promise<boolean> {
  const [member] = await executor.select({ id: orgMembers.id }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true)))
    .limit(1);
  return Boolean(member);
}

/** The address that opens one task. */
async function taskLink(orgId: string, taskId: string, executor: Pick<typeof db, 'select'>): Promise<string> {
  const [task] = await executor.select({ number: tasks.number, prefix: projects.prefix }).from(tasks)
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .where(and(eq(tasks.id, taskId), eq(tasks.org_id, orgId))).limit(1);
  return task ? `/tasks?task=${task.prefix}-${task.number}` : '/tasks';
}

async function assertActiveMember(orgId: string, userId: string, executor: Pick<typeof db, 'select'>): Promise<void> {
  if (!(await isActiveMember(orgId, userId, executor))) throw new Error('user is not an active member of this workspace');
}

/**
 * Marks the queued job as run, in the transaction of its steps. False when an
 * earlier delivery has done it; a worker that no longer holds the job throws.
 */
async function claimRun(tx: Transaction, job: JobData): Promise<boolean> {
  if (!job.lockToken) return true; // Not from the queue.
  const marked = await tx.execute(sql`
    UPDATE job_queue SET data = data || '{"applied": true}'::jsonb
    WHERE id = ${job.id} AND lock_token = ${job.lockToken} AND status = 'running' AND NOT data ? 'applied'
    RETURNING id`);
  if (marked.rows.length > 0) return true;
  const { rows: [held] } = await tx.execute(sql`SELECT data ? 'applied' AS applied FROM job_queue WHERE id = ${job.id}`);
  if (held?.applied) return false;
  throw new Error('workflow-execute lost its job lease');
}

/** Queues the message to the rule's web address, when it has one that is not stopped. */
async function queueMessage(
  tx: Transaction, rule: typeof workflowRules.$inferSelect, settings: typeof workflowRuleSettings.$inferSelect | undefined,
  task: typeof tasks.$inferSelect, event: TaskRuleEvent | undefined,
): Promise<{ kind: string; ok: boolean; error?: string } | null> {
  if (!settings?.web_url) return null;
  if (!settings.web_paused_at && !(await stillManagesRules(rule.org_id, settings.saved_by, tx))) {
    await pauseForSaver(rule.org_id, rule.id, settings.saved_by, tx);
    return { kind: WEB_SEND_STEP, ok: false, error: 'the person who saved the rule is no longer an owner or admin' };
  }
  if (settings.web_paused_at) return { kind: WEB_SEND_STEP, ok: false, error: 'sending is paused' };
  await queueWebSend(tx, rule, task.id, event
    ?? { id: globalThis.crypto.randomUUID(), kind: 'task.status_changed', at: new Date().toISOString(), status: task.status });
  return { kind: WEB_SEND_STEP, ok: true };
}

export async function handleWorkflowExecute(job: JobData): Promise<void> {
  const { workflow_id, task_id, actor_user_id, event } =
    job.data as WorkflowExecuteJobData;
  const org_id = jobOrgId(job);
  if (!workflow_id || !task_id || !org_id) return;

  const [rule] = await db.select().from(workflowRules)
    .where(and(eq(workflowRules.id, workflow_id), eq(workflowRules.org_id, org_id))).limit(1);
  if (!rule || !rule.is_active) return;

  const [task] = await db.select().from(tasks)
    .where(and(eq(tasks.id, task_id), eq(tasks.org_id, rule.org_id), writableTaskCondition())).limit(1);
  if (!task) return;

  if (!actor_user_id || !(await isActiveMember(rule.org_id, actor_user_id))) {
    console.warn(`[workflow-execute] actor for rule ${logId(rule.id)} is not an active member; not run`);
    return;
  }

  // A rule acts for the person who saved it last; one from before the settings
  // for its maker.
  const [settings] = await db.select().from(workflowRuleSettings)
    .where(and(eq(workflowRuleSettings.rule_id, rule.id), eq(workflowRuleSettings.org_id, rule.org_id))).limit(1);
  const actsFor = settings?.saved_by ?? rule.created_by;

  // A guest's rule (written before guests were refused rules, or by someone
  // since made a guest) acts only on tasks they may see: it could otherwise
  // assign a hidden task to them (lib/task-visibility.ts). Rules of owners,
  // admins and members, and of people no longer in the workspace, run on any.
  const [answerable] = await db.select({ role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, rule.org_id), eq(orgMembers.user_id, actsFor), eq(orgMembers.is_active, true)))
    .limit(1);
  if (answerable?.role === 'guest') {
    const [guestSees] = await db.select({ id: tasks.id }).from(tasks)
      .where(and(eq(tasks.id, task.id), guestTaskScopeSql(actsFor))).limit(1);
    if (!guestSees) {
      console.warn(`[workflow-execute] rule ${logId(rule.id)} acts for a guest who may not see the task; not run`);
      return;
    }
  }

  // Actions are stored either as an array on action_config.actions OR as a
  // single action via action_type + action_config for legacy shape.
  const cfg = (rule.action_config ?? {}) as Record<string, unknown>;
  let actions: WorkflowAction[] = [];
  if (Array.isArray((cfg as any).actions)) {
    actions = (cfg as any).actions as WorkflowAction[];
  } else if (rule.action_type) {
    actions = [{ kind: rule.action_type as any, ...(cfg as any) }];
  }

  // The web address is a step of its own, kept with the rule's settings.
  actions = actions.filter((action) => (action.kind as string) !== WEB_SEND_STEP);

  const stepUserIds = actions.flatMap((action) => (
    (action.kind === 'assign_to' || action.kind === 'notify') && typeof action.user_id === 'string'
      ? [action.user_id]
      : []
  ));
  const unblockAssigneeIds = actions.some((action) => action.kind === 'unblock_dependents')
    ? (await db.select({ assignee_id: tasks.assignee_id }).from(taskRelationships)
      .innerJoin(tasks, eq(tasks.id, taskRelationships.target_task_id))
      .where(and(
        eq(taskRelationships.source_task_id, task.id),
        eq(taskRelationships.type, 'blocks' as any),
        eq(tasks.org_id, rule.org_id),
        writableTaskCondition(),
      ))).map((row) => row.assignee_id)
    : [];
  const heldAccountIds = [actor_user_id, ...stepUserIds, ...unblockAssigneeIds];

  const results: Array<{ kind: string; ok: boolean; error?: string; code?: string }> = [];
  const notices: Array<{ id: string; org_id: string; user_id: string }> = [];
  /** What the steps changed on the task, for the open screens. */
  const changed: string[] = [];

  const ran = await runWithHeldAccounts(
    (fn) => db.transaction(fn),
    heldAccountIds,
    async (run, held, needAccounts) => {
      results.length = 0;
      notices.length = 0;
      changed.length = 0;
      if (!(await isActiveMember(rule.org_id, actor_user_id, run))) {
        console.warn(`[workflow-execute] actor for rule ${logId(rule.id)} is not an active member; not run`);
        return false;
      }
      const target = and(eq(tasks.id, task.id), eq(tasks.org_id, rule.org_id));
      const [locked] = await run.select({ id: tasks.id }).from(tasks).where(target).for('no key update');
      if (!locked) return false;
      // A statement that waited on the task still sees the project from before the wait.
      const [currentTask] = await run.select().from(tasks).where(and(target, writableTaskCondition())).limit(1);
      if (!currentTask) return false;
      const [liveRule] = await run.select({ id: workflowRules.id }).from(workflowRules)
        .where(and(eq(workflowRules.id, rule.id), eq(workflowRules.org_id, rule.org_id), eq(workflowRules.is_active, true)))
        .limit(1);
      if (!liveRule) return false;
      const [liveAnswerable] = await run.select({ role: orgMembers.role }).from(orgMembers)
        .where(and(eq(orgMembers.org_id, rule.org_id), eq(orgMembers.user_id, actsFor), eq(orgMembers.is_active, true)))
        .limit(1);
      if (liveAnswerable?.role === 'guest') {
        const [guestSees] = await run.select({ id: tasks.id }).from(tasks)
          .where(and(target, guestTaskScopeSql(actsFor))).limit(1);
        if (!guestSees) {
          console.warn(`[workflow-execute] rule ${logId(rule.id)} acts for a guest who may not see the task; not run`);
          return false;
        }
      }
      for (const action of actions) {
      const before = { results: results.length, notices: notices.length, changed: changed.length };
      try {
        await run.transaction(async (tx) => {
          switch (action.kind) {
            case 'add_comment': {
              const content = (action.template || '').trim();
              if (!content) { results.push({ kind: 'add_comment', ok: false, error: 'empty template' }); break; }
              if (isTaskCommentTooLong(content)) { results.push({ kind: 'add_comment', ok: false, error: TASK_COMMENT_TOO_LONG_ERROR }); break; }
              await tx.insert(taskComments).values({
                org_id: rule.org_id,
                task_id: task.id,
                user_id: actor_user_id,
                content,
              });
              changed.push('comments');
              results.push({ kind: 'add_comment', ok: true });
              break;
            }
            case 'assign_to': {
              if (!action.user_id) { results.push({ kind: 'assign_to', ok: false, error: 'missing user_id' }); break; }
              await assertActiveMember(rule.org_id, action.user_id, tx);
              // Assigning a task names its assignee, who then reads it. A rule
              // (written by an owner or admin, or by a member before rules became
              // theirs alone to write) never grants that on a
              // restricted task: it assigns one only to someone who may already
              // see it, checked in the same statement (lib/task-visibility.ts).
              // Decide against the live database row via `assignee_id IS DISTINCT FROM`
              // so overlapping same-owner edits and composite workflow rules with
              // multiple `assign_to` actions always reflect the current owner (leaving
              // pending work intact on no-ops and advancing on real changes).
              // Workflow rules intentionally remain saved-only (no automatic agent loop).
              const mayGiveWork = personalWorkAllowedSql({ kind: 'seat', orgId: rule.org_id, actor: actsFor, userId: action.user_id });
              const [assigned] = await tx.update(tasks)
                .set({
                  assignee_id: action.user_id,
                  updated_at: new Date(),
                  metadata: buildConditionalTaskAssignmentRevisionMetadataSql(
                    action.user_id,
                    globalThis.crypto.randomUUID(),
                  ),
                })
                .where(and(eq(tasks.id, task.id), eq(tasks.org_id, rule.org_id), writableTaskCondition(),
                  mayGiveWork,
                  or(unrestrictedTaskCondition(), visibleTaskSql(action.user_id))))
                // A subquery of RETURNING still reads the row as it was before the update.
                .returning({ was: sql<string | null>`(SELECT before.assignee_id FROM ${tasks} before WHERE before.id = ${task.id})` });
              if (!assigned) {
                const { rows: [asked] } = await tx.execute<{ allowed: boolean }>(sql`SELECT ${mayGiveWork} AS allowed`);
                results.push({ kind: 'assign_to', ok: false,
                  error: asked?.allowed ? 'assignee may not see the task' : 'only the owner of this personal agent can send it work' });
                break;
              }
              if (assigned.was !== action.user_id) changed.push('assignee_id');
              await clearAdditionalAssigneeForPrimary(tx, rule.org_id, task.id, action.user_id);
              results.push({ kind: 'assign_to', ok: true });
              break;
            }
            case 'add_label': {
              if (!action.label_id) { results.push({ kind: 'add_label', ok: false, error: 'missing label_id' }); break; }
              // Verify label belongs to the same org
              const [label] = await tx.select({ id: labels.id }).from(labels)
                .where(and(eq(labels.id, action.label_id), eq(labels.org_id, rule.org_id)))
                .limit(1);
              if (!label) { results.push({ kind: 'add_label', ok: false, error: 'label not in org' }); break; }
              const added = await tx.insert(taskLabels).values({
                task_id: task.id, label_id: action.label_id,
              }).onConflictDoNothing().returning({ id: taskLabels.label_id });
              if (added.length > 0) changed.push('labels');
              results.push({ kind: 'add_label', ok: true });
              break;
            }
            case 'notify': {
              if (!action.user_id) { results.push({ kind: 'notify', ok: false, error: 'missing user_id' }); break; }
              await assertActiveMember(rule.org_id, action.user_id, tx);
              // The notice carries the task's title: it goes only to someone who
              // may see the task (lib/task-visibility.ts).
              const [recipientSees] = await tx.select({ id: tasks.id }).from(tasks)
                .where(and(eq(tasks.id, task.id), visibleTaskSql(action.user_id))).limit(1);
              if (!recipientSees) { results.push({ kind: 'notify', ok: false, error: 'recipient may not see the task' }); break; }
              const title = action.title || `Workflow: ${rule.name}`;
              const notif = await createNotificationIfAllowed({
                org_id: rule.org_id,
                user_id: action.user_id,
                type: 'system',
                title,
                body: currentTask.title,
                link: await taskLink(rule.org_id, task.id, tx),
                metadata: { workflow_id, task_id: task.id },
              }, { channel: 'tasks' }, tx);
              if (notif) notices.push(notif);
              results.push({ kind: 'notify', ok: true });
              break;
            }
            case 'unblock_dependents': {
              // Block 2.5 — find every task that THIS task was blocking
              // (source_task_id = this task, type = 'blocks') and DM that
              // task's assignee that their blocker is done. Skips when the
              // live locked source row is no longer done, skips tasks that
              // have no assignee or are themselves done/cancelled, and
              // suppresses dependents that still have another live unfinished
              // blocker in the same org (even if invisible to the recipient).
              if (currentTask.status !== 'done') {
                results.push({ kind: 'unblock_dependents', ok: true, count: 0 } as any);
                break;
              }
              const otherRel = alias(taskRelationships, 'other_rel');
              const otherBlocker = alias(tasks, 'other_blocker');
              const otherProject = alias(projects, 'other_project');
              const dependents = await tx
                .selectDistinct({
                  id: tasks.id,
                  title: tasks.title,
                  assignee_id: tasks.assignee_id,
                })
                .from(taskRelationships)
                .innerJoin(tasks, eq(tasks.id, taskRelationships.target_task_id))
                .where(and(
                  eq(taskRelationships.source_task_id, currentTask.id),
                  eq(taskRelationships.type, 'blocks' as any),
                  eq(tasks.org_id, rule.org_id),
                  writableTaskCondition(),
                  isNotNull(tasks.assignee_id),
                  notInArray(tasks.status, ['done', 'cancelled']),
                  notExists(
                    tx.select({ one: sql`1` })
                      .from(otherRel)
                      .innerJoin(otherBlocker, eq(otherBlocker.id, otherRel.source_task_id))
                      .innerJoin(otherProject, and(
                        eq(otherProject.id, otherBlocker.project_id),
                        eq(otherProject.org_id, otherBlocker.org_id),
                      ))
                      .where(and(
                        eq(otherRel.target_task_id, tasks.id),
                        eq(otherRel.type, 'blocks' as any),
                        ne(otherRel.source_task_id, currentTask.id),
                        eq(otherBlocker.org_id, rule.org_id),
                        eq(otherBlocker.is_deleted, false),
                        eq(otherProject.is_deleted, false),
                        notInArray(otherBlocker.status, ['done', 'cancelled']),
                      )),
                  ),
                ));
              if (dependents.length === 0) {
                results.push({ kind: 'unblock_dependents', ok: true, count: 0 } as any);
                break;
              }
              const eligible: Array<{ id: string; title: string; assignee_id: string; unblockerVisible: boolean }> = [];
              const missingRecipients: string[] = [];
              for (const dep of dependents) {
                if (!dep.assignee_id) continue;
                if (!held.has(dep.assignee_id)) {
                  missingRecipients.push(dep.assignee_id);
                  continue;
                }
                if (!(await isActiveMember(rule.org_id, dep.assignee_id, tx))) continue;
                // The assignee may not see the finished task (restricted, or for a
                // guest outside their projects: task-visibility.ts): then the note
                // does not name it, and a guest gets none.
                const [seen] = await tx.select({
                  unblocker: visibleTaskSql(dep.assignee_id).mapWith(Boolean),
                  member: fullWorkspaceViewSql(dep.assignee_id, tasks.org_id).mapWith(Boolean),
                }).from(tasks).where(eq(tasks.id, currentTask.id)).limit(1);
                const unblockerVisible = seen?.unblocker ?? false;
                if (!unblockerVisible && !seen?.member) continue;
                eligible.push({ id: dep.id, title: dep.title, assignee_id: dep.assignee_id, unblockerVisible });
              }
              if (missingRecipients.length > 0) needAccounts(missingRecipients);
              let notified = 0;
              for (const dep of eligible) {
                const notif = await createNotificationIfAllowed({
                  org_id: rule.org_id,
                  user_id: dep.assignee_id,
                  type: 'system',
                  title: `Unblocked: ${dep.title}`,
                  body: dep.unblockerVisible
                    ? `"${currentTask.title}" is done — you can start on this now.`
                    : 'A task blocking this one is done — you can start on this now.',
                  link: await taskLink(rule.org_id, dep.id, tx),
                  metadata: {
                    workflow_id,
                    task_id: dep.id,
                    ...(dep.unblockerVisible ? { unblocker_task_id: task.id } : {}),
                    subtype: 'unblocked',
                  },
                }, { channel: 'tasks' }, tx);
                if (notif) {
                  notices.push(notif);
                  notified++;
                }
              }
              results.push({ kind: 'unblock_dependents', ok: true, count: notified } as any);
              break;
            }
            default:
              results.push({ kind: (action as any).kind, ok: false, error: 'unknown action kind' });
          }
        });
      } catch (err) {
        if (isMissingHeldAccountError(err)) throw err;
        // What this step had done is undone with it.
        results.length = before.results;
        notices.length = before.notices;
        changed.length = before.changed;
        const message = err instanceof Error ? err.message : String(err);
        results.push({ kind: action.kind, ok: false, error: message.slice(0, 300), code: 'WORKFLOW_ACTION_FAILED' });
      }
    }

    const sending = await queueMessage(run, rule, settings, currentTask, event);
    if (sending) results.push(sending);

    await run.insert(workflowRuns).values({
      rule_id: rule.id,
      triggered_by_message_id: null,
      triggered_by_user_id: actor_user_id,
      result: { task_id: task.id, actions: results },
      status: results.every((r) => r.ok) ? 'success' : 'failed',
    });
    // The Inbox copy of each notice, made once it is committed.
    if (notices.length > 0) {
      await enqueue(QUEUE_NAMES.SCHEDULED_JOBS, 'notification-attention-sync', {
        orgId: rule.org_id, notificationIds: notices.map((notice) => notice.id), enqueuedAt: new Date().toISOString(),
      }, { maxAttempts: 5, executor: run });
    }
    return true;
    },
    { beforeHold: (run) => claimRun(run, job), abortedResult: false },
  );
  if (!ran) return;
  if (changed.length > 0) {
    emitOrgTaskEvent(rule.org_id, 'task:updated', { id: task.id, project_id: task.project_id, changed_fields: [...new Set(changed)] });
  }
  for (const notice of notices) emitToUser(notice.org_id, notice.user_id, 'notification:new', notice);

  console.log(`[workflow-execute] rule=${logId(rule.id)} task=${logId(task.id)} actions=${logNumber(results.length)} ok=<redacted>`
  );
}
