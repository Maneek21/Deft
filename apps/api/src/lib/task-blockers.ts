import { and, eq, sql, type SQL } from 'drizzle-orm';
import { projects, taskRelationships, tasks } from '@deft/db/schema';
import { db } from './db.js';
import { visibleTaskCondition } from './task-visibility.js';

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
