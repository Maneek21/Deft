import { and, eq, or, sql, type SQL } from 'drizzle-orm';
import { projects, taskAssignees, tasks } from '@deft/db/schema';

/**
 * The task is the user's: they are its primary assignee or one of its
 * co-assignees (`task_assignees`). An EXISTS, not a join, so a task the user
 * is both on is listed once. Used by My Tasks, the calendar and the ICS feed.
 */
export function assignedToUserSql(userId: string): SQL {
  return or(
    eq(tasks.assignee_id, userId),
    sql`exists (
      select 1 from ${taskAssignees}
      where ${taskAssignees.task_id} = ${tasks.id}
        and ${taskAssignees.user_id} = ${userId}
    )`,
  )!;
}

/**
 * The task's project is neither deleted nor archived. Needs `projects`
 * joined on `tasks.project_id`. Lists that gather a user's tasks across
 * projects (My Tasks, task search, global search, calendar, ICS) skip tasks
 * in projects that are gone or put away; opening the project still shows them.
 */
export function liveProjectSql(): SQL {
  return and(eq(projects.is_deleted, false), eq(projects.is_archived, false))!;
}
