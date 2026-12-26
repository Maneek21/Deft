import { and, eq, sql } from 'drizzle-orm';
import { jobQueue, messages, projectSpaces, tasks, users } from '@deft/db/schema';
import { db } from './db.js';
import { deftyConversationAudience, taskVisibleToAudienceSql, type DeftyAudience } from './defty-audience.js';
import { queueWakeReturning } from './queue-wake-sql.js';
import { QUEUE_NAMES } from './queues.js';

export const TASK_STATUS_EFFECTS_JOB = 'task-status-effects';

/** How long a held job waits when nothing releases it (the request stopped halfway). */
export const TASK_STATUS_EFFECTS_HOLD_MS = 10_000;

/** What one status change still has to tell others (workers/handlers/task-status-effects.ts). */
export type TaskStatusEffects = {
  org_id: string;
  task_id: string;
  actor_user_id: string;
  old_status: string;
  new_status: string;
  /** The assignee when the status changed. */
  assignee_id: string | null;
  /** The change's row in the task's activity. */
  activity_id: string;
  /** The id the assignee's notice takes, so a repeated run finds it. */
  notice_id: string;
  /** The same request handed the task to this agent, which hears of both in the handover. Set at the release. */
  handed_over?: boolean;
  /** The change started the task rules itself (lib/task-rules.ts). Absent on a job from before it did. */
  rules_started?: true;
};

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Queue what follows a status change, in the transaction that makes it.
 *
 * The job has a queue of its own: a server from before this job kind polls
 * only the queues it knows, so it never claims (and fails) one.
 *
 * `created_at` is read while the caller holds the task's row lock, so the
 * jobs of one task are ordered as its changes were.
 *
 * `hold`: the request still has work that comes first; it calls
 * `releaseTaskStatusEffects` when that is done.
 */
export async function enqueueTaskStatusEffects(
  tx: Transaction,
  effects: TaskStatusEffects,
  options: { hold: boolean },
): Promise<string> {
  const id = crypto.randomUUID();
  await tx.insert(jobQueue).values({
    id,
    org_id: effects.org_id,
    queue: QUEUE_NAMES.TASK_EFFECTS,
    name: TASK_STATUS_EFFECTS_JOB,
    data: effects,
    max_attempts: 5,
    created_at: sql`clock_timestamp()`,
    ...(options.hold ? { run_at: sql`now() + (${TASK_STATUS_EFFECTS_HOLD_MS} * interval '1 millisecond')` } : {}),
  }).returning({ woke: queueWakeReturning() });
  return id;
}

/**
 * The rooms of `spaceIds` where everybody who can read the room can open the task, both as `executor` reads them now.
 * Agents count as in a room Defty answers in (defty-audience.ts). A room nobody is known to read is not one of them.
 */
export async function roomsWhereAllSeeTask(
  executor: Pick<typeof db, 'execute'>, orgId: string, taskId: string, spaceIds: readonly string[],
): Promise<Set<string>> {
  if (spaceIds.length === 0) return new Set();
  const audiences: DeftyAudience[] = [];
  // Nobody asks here, so every reader counts, also whoever made the change.
  for (const id of spaceIds) audiences.push(await deftyConversationAudience(orgId, id, '', executor));
  const { rows } = await executor.execute(sql`SELECT ${sql.join(audiences.map((audience, at) => sql`CASE WHEN ${taskVisibleToAudienceSql(audience)}
      THEN ${audience.conversationId}::text END AS ${sql.identifier(`room_${at}`)}`), sql`, `)}
    FROM ${tasks} WHERE ${tasks.id} = ${taskId} AND ${tasks.org_id} = ${orgId} AND ${tasks.is_deleted} = false`);
  return new Set(Object.values(rows[0] ?? {}).filter((id): id is string => typeof id === 'string'));
}

/**
 * Write the line about a status change in the spaces linked to the project
 * where every reader can open the task as the change leaves it, in the
 * transaction that makes the change: it is there when the change has
 * answered, before anything the same person posts next. Returned as they are
 * sent live.
 */
export async function writeTaskStatusLines(
  tx: Transaction,
  change: { org_id: string; task_id: string; project_id: string; task_key: string; actor_user_id: string; new_status: string },
) {
  const all = await tx.select({ space_id: projectSpaces.space_id, actor_name: users.name })
    .from(projectSpaces)
    .leftJoin(users, eq(users.id, change.actor_user_id))
    .where(eq(projectSpaces.project_id, change.project_id));
  if (all.length === 0) return [];
  // In a savepoint: when the question fails, there is no line and the change is still saved.
  const readable = await tx.transaction((check) => roomsWhereAllSeeTask(check, change.org_id, change.task_id, all.map((one) => one.space_id)))
    .catch(() => { console.warn('[tasks] status line not written: its readers could not be read'); return new Set<string>(); });
  const linked = all.filter((one) => readable.has(one.space_id));
  if (linked.length === 0) return [];
  const actorName = linked[0]!.actor_name;
  const lines = await tx.insert(messages).values(linked.map(({ space_id }) => ({
    org_id: change.org_id,
    space_id,
    user_id: change.actor_user_id,
    content: `${actorName ?? 'Someone'} changed ${change.task_key} status to ${change.new_status.replace(/_/g, ' ')}`,
    // Under the task's row lock, so the lines of one task are in the order of its changes.
    created_at: sql`statement_timestamp()`,
  }))).returning();
  return lines.map((line) => ({ ...line, user_name: actorName, user_avatar: null, reactions: [], reply_count: 0, latest_reply_at: null }));
}

/** Let a held job run now. `handedOver`: an agent was handed the task and needs no second event. */
export async function releaseTaskStatusEffects(jobId: string, handedOver = false): Promise<void> {
  await db.update(jobQueue).set({
    run_at: sql`now()`,
    ...(handedOver ? { data: sql`${jobQueue.data} || '{"handed_over": true}'::jsonb` } : {}),
  })
    .where(and(eq(jobQueue.id, jobId), eq(jobQueue.status, 'pending')))
    .returning({ woke: queueWakeReturning() });
}
