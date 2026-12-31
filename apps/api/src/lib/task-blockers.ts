import { and, eq, inArray, sql } from 'drizzle-orm';
import { projects, taskRelationships, tasks } from '@deft/db/schema';
import { db } from './db.js';
import { visibleTaskCondition } from './task-visibility.js';
import { emitOrgTaskEvent } from '../socket.js';

/** A task another one waits for. `open`: it is not finished yet, so it still blocks. */
export type TaskBlocker = { id: string; key: string; open: boolean };

/**
 * For each of these tasks, the tasks it is blocked by as far as this person sees them; one they do not see is not counted
 * either. Those that are done are named too: a list then knows which of its tasks to read again when one of them opens.
 *
 * Asked with the ids of the tasks a list shows. The links are read first and once (MATERIALIZED), and each blocker is
 * looked up by its id and nothing else (LATERAL with a limit): joined into the list, or left to the planner, links and
 * tasks are read again for every task as long as it believes a new workspace has only a few.
 */
export async function blockersOfTasks(user: { id: string; org_id: string }, taskIds: readonly string[]): Promise<Map<string, TaskBlocker[]>> {
  if (taskIds.length === 0) return new Map();
  const link = { source: sql<string>`links.source_task_id`, target: sql<string>`links.target_task_id` };
  const blocker = db.select({
    seen: sql<TaskBlocker>`jsonb_build_object('id', ${tasks.id}, 'key', ${projects.prefix} || '-' || ${tasks.number}, 'open', ${tasks.status} NOT IN ('done', 'cancelled'))`.as('seen'),
  })
    .from(sql`(SELECT * FROM ${tasks} WHERE ${tasks.id} = ${link.source} LIMIT 1) ${tasks}`)
    .innerJoin(projects, eq(projects.id, tasks.project_id))
    .where(and(
      eq(tasks.org_id, user.org_id),
      eq(tasks.is_deleted, false),
      eq(projects.is_deleted, false),
      visibleTaskCondition(user.id, user.org_id),
    ))
    .limit(1)
    .as('blocker');
  const rows = await db.select({ task_id: link.target, blockers: sql<TaskBlocker[]>`json_agg(DISTINCT ${blocker.seen})` })
    .from(sql`(WITH found AS MATERIALIZED (
      SELECT ${taskRelationships.source_task_id}, ${taskRelationships.target_task_id} FROM ${taskRelationships}
      WHERE ${taskRelationships.type} = 'blocks' AND ${taskRelationships.target_task_id} = ANY(${sql.param([...taskIds])}::text[])
    ) SELECT * FROM found) links`)
    .crossJoinLateral(blocker)
    // The waiting task is of this workspace too.
    .where(sql`(SELECT waiting.org_id FROM tasks waiting WHERE waiting.id = ${link.target}) = ${user.org_id}`)
    .groupBy(link.target);
  return new Map(rows.map((row) => [row.task_id, row.blockers]));
}

/**
 * Tells the open lists that `target` waits for another task, or no longer does. With `sourceField` the other end of the
 * link is told too, by that name. Each event names the project of its task: the lists of other projects do not read.
 * A guest is told only when they see both tasks.
 */
export async function tellLinkChanged(orgId: string, link: { source_task_id: string; target_task_id: string; type: string }, sourceField?: string): Promise<void> {
  try {
    const ends = await db.select({ id: tasks.id, project_id: tasks.project_id }).from(tasks)
      .where(and(eq(tasks.org_id, orgId), inArray(tasks.id, [link.source_task_id, link.target_task_id])));
    const project = new Map(ends.map((task) => [task.id, task.project_id]));
    const tell = (id: string, field: string, otherId: string) => emitOrgTaskEvent(orgId, 'task:updated', { id, project_id: project.get(id), changed_fields: [field] }, otherId);
    if (sourceField) tell(link.source_task_id, sourceField, link.target_task_id);
    if (link.type === 'blocks') tell(link.target_task_id, 'blockers', link.source_task_id);
  } catch {
    // The link itself is saved: a list that was not told shows it when it is read again.
  }
}
