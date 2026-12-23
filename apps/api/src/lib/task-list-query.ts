// What a reader of a task list may ask for: its rows without the descriptions, and only the rows a few changed tasks
// concern. A request that asks for neither gets every row with its description.
import { inArray, or, sql, type SQL } from 'drizzle-orm';
import { tasks } from '@deft/db/schema';
import { taskAliasColumns, visibleTaskSql } from './task-visibility.js';

/** As many as one bulk change may name. */
export const TASK_LIST_IDS_MAX = 50;

export type TaskListQuery = { descriptions: boolean; ids: string[] | null };

/** `?without=description` and `?ids=a,b`. Null when `ids` names no task, or too many. */
export function parseTaskListQuery(query: Record<string, string | undefined>): TaskListQuery | null {
  const descriptions = query.without !== 'description';
  if (query.ids === undefined) return { descriptions, ids: null };
  const ids = [...new Set(query.ids.split(',').map((id) => id.trim()).filter(Boolean))];
  return ids.length === 0 || ids.length > TASK_LIST_IDS_MAX ? null : { descriptions, ids };
}

/**
 * The rows of a list that the tasks `ids` concern: the tasks themselves, and for a subtask its parent, whose row counts
 * it. A subtask that is deleted, a template or hidden from `userId` does not lead to its parent. It narrows a list and is
 * no access check.
 */
export function taskListIdsSql(ids: string[] | null, userId: string, orgId: string): SQL | undefined {
  if (!ids) return undefined;
  return or(inArray(tasks.id, ids), sql`${tasks.id} IN (
    SELECT changed_task.parent_task_id FROM ${tasks} changed_task
    WHERE changed_task.org_id = ${orgId}
      AND changed_task.id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
      AND changed_task.parent_task_id IS NOT NULL
      AND changed_task.is_deleted = false AND changed_task.is_template = false
      AND ${visibleTaskSql(userId, taskAliasColumns('changed_task'))})`);
}
