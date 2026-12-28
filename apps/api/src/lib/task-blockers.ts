import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { projects, taskRelationships, tasks } from '@deft/db/schema';
import { db } from './db.js';
import { visibleTaskCondition } from './task-visibility.js';
import { emitOrgTaskEvent } from '../socket.js';

/** A task another one waits for. `open`: it is not finished yet, so it still blocks. */
export type TaskBlocker = { id: string; key: string; open: boolean };

/**
 * For each task of `waiting`, a condition on its id, the tasks it is blocked by as far as this person sees them; one they
 * do not see is not counted either. Those that are done are named too: a list then knows which of its tasks to read again
 * when one of them opens. A subquery, so a list joins it instead of asking once more.
 */
export function blockersByTask(user: { id: string; org_id: string }, waiting: (taskId: typeof taskRelationships.target_task_id) => SQL) {
  return db.select({
    task_id: taskRelationships.target_task_id,
    blockers: sql<TaskBlocker[]>`json_agg(DISTINCT jsonb_build_object('id', ${tasks.id}, 'key', ${projects.prefix} || '-' || ${tasks.number}, 'open', ${tasks.status} NOT IN ('done', 'cancelled')))`.as('blockers'),
  })
    .from(taskRelationships)
    .innerJoin(tasks, eq(tasks.id, taskRelationships.source_task_id))
    .innerJoin(projects, eq(projects.id, tasks.project_id))
    .where(and(
      eq(taskRelationships.type, 'blocks'),
      waiting(taskRelationships.target_task_id),
      eq(tasks.org_id, user.org_id),
      eq(tasks.is_deleted, false),
      eq(projects.is_deleted, false),
      visibleTaskCondition(user.id),
    ))
    .groupBy(taskRelationships.target_task_id)
    .as('blockers_by_task');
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
