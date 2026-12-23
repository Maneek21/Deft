import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { projects, taskAssignees, tasks } from '@deft/db/schema';

/**
 * Whose task it is, the one rule: rows of (task_id, user_id), its assignee and
 * every co-assignee (`task_assignees`), each person once. A task of two people
 * is a task of each. `orgId` keeps it to one workspace's tasks; without it the
 * query around it does.
 */
export function taskPeopleSql(orgId?: string): SQL {
  return sql`(SELECT own_task.id AS task_id, own_task.assignee_id AS user_id FROM ${tasks} own_task
      WHERE own_task.assignee_id IS NOT NULL ${orgId ? sql`AND own_task.org_id = ${orgId}` : sql``}
    UNION SELECT shared_task.task_id, shared_task.user_id FROM ${taskAssignees} shared_task
      ${orgId ? sql`JOIN ${tasks} shared_in ON shared_in.id = shared_task.task_id AND shared_in.org_id = ${orgId}` : sql``})`;
}

/**
 * The task is the user's (`taskPeopleSql`). A set of ids, not a join, so a
 * task the user is both on is listed once. Used by My Tasks, another person's
 * list, the calendar and the ICS feed.
 */
export function assignedToUserSql(userId: string): SQL {
  return sql`${tasks.id} IN (SELECT task_person.task_id FROM ${taskPeopleSql()} task_person WHERE task_person.user_id = ${userId})`;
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

/**
 * What a list of a person's tasks holds before anyone's name is on it: the
 * workspace's top-level tasks in live projects, no templates. Needs `projects`
 * joined on `tasks.project_id`.
 */
export function listedTaskSql(orgId: string): SQL {
  return and(
    eq(tasks.org_id, orgId), eq(tasks.is_deleted, false), eq(tasks.is_template, false), isNull(tasks.parent_task_id), liveProjectSql(),
  )!;
}
