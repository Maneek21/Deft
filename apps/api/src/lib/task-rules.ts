import { sql, type SQL } from 'drizzle-orm';
import { db } from './db.js';
import { queueWakeNotify } from './queue-wake-sql.js';
import { QUEUE_NAMES } from './queues.js';

/** What a workspace's task rules can start from (workflow_rules.trigger_type). */
export const TASK_RULE_STARTS = ['task.status_changed', 'task.created', 'task.assigned'] as const;
export type TaskRuleStart = (typeof TASK_RULE_STARTS)[number];

/** One change of one task that rules may start from. */
export type TaskRuleChange = {
  taskId: string;
  start: TaskRuleStart;
  /** The status the task was moved to, for `task.status_changed`. */
  status?: string;
};

/** What a rule's run is told of the change that started it. */
export type TaskRuleEvent = { id: string; kind: TaskRuleStart; at: string; status: string };

/** A new task counts as created and, when it already has an assignee, as assigned. */
export function newTaskChanges(tasks: ReadonlyArray<{ id: string; assignee_id: string | null }>): TaskRuleChange[] {
  return tasks.flatMap((task): TaskRuleChange[] => [
    { taskId: task.id, start: 'task.created' },
    ...(task.assignee_id ? [{ taskId: task.id, start: 'task.assigned' as const }] : []),
  ]);
}

type RuleTransaction = Pick<typeof db, 'execute'>;

/**
 * How long a held run waits when nothing releases it. Closing a repeating task
 * makes its next copy after the change is saved, from the task's labels and
 * people: a rule's step comes after that, or the copy would carry it too.
 */
const HOLD_MS = 10_000;

const secondsFromNow = (ms: number): SQL => sql`(clock_timestamp() + (${ms} * interval '1 millisecond'))::timestamp`;

/**
 * Starts the workspace's rules on these changes. Every path that changes a
 * task's status, makes a task or gives one to somebody calls it, in the
 * transaction that does so: the runs are queued with the change or not at all,
 * once for each rule and change. Call it after the write, and only for a task
 * that really changed. The steps of a rule never call it
 * (workers/handlers/workflow-execute.ts), nor do imports and templates
 * (test/task-rule-starts-listed.test.ts lists every place).
 *
 * `hold`: the request still has work that comes first; it calls
 * `releaseTaskRules` with the returned ids when that is done.
 */
export async function startTaskRules(
  tx: RuleTransaction,
  input: { orgId: string; actorUserId: string; changes: TaskRuleChange[]; hold?: boolean },
): Promise<string[]> {
  if (input.changes.length === 0) return [];
  const changes = input.changes.map((change) => ({
    task_id: change.taskId, start: change.start, status: change.status ?? null, event_id: crypto.randomUUID(),
  }));
  const repeats = sql`(c.start = 'task.status_changed' AND t.recurrence IS NOT NULL AND t.status IN ('done', 'cancelled'))`;
  const result = await tx.execute(sql`
    WITH started AS (
      INSERT INTO job_queue (id, org_id, queue, name, data, status, max_attempts, run_at, created_at)
      SELECT gen_random_uuid()::text, r.org_id, ${QUEUE_NAMES.AGENT_JOBS}, 'workflow-execute',
        jsonb_build_object(
          'workflow_id', r.id, 'task_id', t.id, 'actor_user_id', ${input.actorUserId}::text, 'org_id', r.org_id,
          'event', jsonb_build_object('id', c.event_id, 'kind', c.start, 'at', ${new Date().toISOString()}::text,
            'status', coalesce(c.status, t.status::text))),
        'pending', 3,
        CASE WHEN ${input.hold === true} OR ${repeats} THEN ${secondsFromNow(HOLD_MS)} ELSE now()::timestamp END,
        clock_timestamp()::timestamp
      FROM jsonb_to_recordset(${JSON.stringify(changes)}::jsonb) AS c(task_id text, start text, status text, event_id text)
      JOIN tasks t ON t.id = c.task_id AND t.org_id = ${input.orgId}
      JOIN workflow_rules r ON r.org_id = t.org_id AND r.is_active AND r.trigger_type = c.start
      LEFT JOIN workflow_rule_settings s ON s.rule_id = r.id AND s.org_id = r.org_id
      WHERE (s.project_id IS NULL OR s.project_id = t.project_id)
        AND (c.start <> 'task.status_changed'
          OR coalesce(r.trigger_config->>'to_status', '') IN ('', coalesce(c.status, t.status::text)))
      RETURNING id, queue, run_at
    )
    SELECT started.id, ${queueWakeNotify(sql`started.queue`, sql`started.run_at`)} AS woke FROM started`);
  return (result.rows as Array<{ id: string }>).map((row) => row.id);
}

/**
 * Whom the workspace's rules may hand a new task of this project to. For a page that says beforehand who will be able to
 * open the task: a rule runs after the task is made, and its assignee can open it. Somebody a rule names but passes over
 * in the end (workers/handlers/workflow-execute.ts asks again) is in it too.
 */
export async function newTaskRuleAssignees(
  tx: RuleTransaction, input: { orgId: string; projectId: string; assigned: boolean },
): Promise<string[]> {
  const starts = input.assigned ? sql`('task.created', 'task.assigned')` : sql`('task.created')`;
  // The steps are read as the worker reads them: a list, or one step in the older form.
  const result = await tx.execute(sql`
    SELECT DISTINCT step.value->>'user_id' AS user_id
    FROM workflow_rules r
    LEFT JOIN workflow_rule_settings s ON s.rule_id = r.id AND s.org_id = r.org_id
    CROSS JOIN LATERAL jsonb_array_elements(CASE
      WHEN jsonb_typeof(r.action_config->'actions') = 'array' THEN r.action_config->'actions'
      WHEN jsonb_typeof(r.action_config) = 'object' THEN jsonb_build_array(jsonb_build_object('kind', r.action_type) || r.action_config)
      ELSE '[]'::jsonb END) AS step(value)
    WHERE r.org_id = ${input.orgId} AND r.is_active AND r.trigger_type IN ${starts}
      AND (s.project_id IS NULL OR s.project_id = ${input.projectId})
      AND step.value->>'kind' = 'assign_to' AND step.value->>'user_id' <> ''`);
  return (result.rows as Array<{ user_id: string }>).map((row) => row.user_id).sort();
}

/** Lets held runs go now. */
export async function releaseTaskRules(orgId: string, jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return;
  await db.execute(sql`
    WITH freed AS (
      UPDATE job_queue SET run_at = now()
      WHERE id IN (${sql.join(jobIds.map((id) => sql`${id}`), sql`, `)}) AND org_id = ${orgId} AND status = 'pending'
      RETURNING queue, run_at
    )
    SELECT ${queueWakeNotify(sql`freed.queue`, sql`freed.run_at`)} AS woke FROM freed`);
}
