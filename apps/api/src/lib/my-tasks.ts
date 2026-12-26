import { and, eq, isNull, or, sql, type SQL } from 'drizzle-orm';
import { projects, taskAssignees, tasks } from '@deft/db/schema';

/**
 * Whose task it is, the one rule: its assignee and every co-assignee
 * (`task_assignees`), each person once. A task of two people is a task of
 * each. Rows of (user_id) for the row of `tasks` around it, to join LATERAL.
 * It is looked up by the task: `task_assignees` has no index on the person.
 * `assignedToUserSql` is the same rule for one person.
 */
export function taskPeopleSql(): SQL {
  return sql`(SELECT ${tasks.assignee_id} AS user_id WHERE ${tasks.assignee_id} IS NOT NULL
    UNION SELECT ${taskAssignees.user_id} FROM ${taskAssignees} WHERE ${taskAssignees.task_id} = ${tasks.id})`;
}

/**
 * The task is the user's (`taskPeopleSql`). A check per task, not a join, so a
 * task the user is both on is listed once. Used by My Tasks, another person's
 * list, the calendar and the ICS feed.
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

/**
 * What a list of a person's tasks holds before anyone's name is on it: the
 * workspace's top-level tasks in live projects, no templates. Needs `projects`
 * joined on `tasks.project_id`. `topLevel`: which tasks stand alone for one reader (`topLevelTaskForSql`).
 */
export function listedTaskSql(orgId: string, topLevel: SQL = isNull(tasks.parent_task_id)): SQL {
  return and(
    eq(tasks.org_id, orgId), eq(tasks.is_deleted, false), eq(tasks.is_template, false), topLevel, liveProjectSql(),
  )!;
}
