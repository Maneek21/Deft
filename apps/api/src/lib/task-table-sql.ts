// The SQL of the task table: which tasks match its filters, and in what order.
// GET /api/tasks/table and its CSV export both use it, so they cannot differ.
import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import { labels, projects, taskLabels, tasks, users } from '@deft/db/schema';
import { TASK_SIZES } from '@deft/shared';
import { assignedToUserSql, liveProjectSql } from './my-tasks.js';
import { nameOrderSql } from './name-order.js';
import { calendarDayInZone, dueDaySql, openTaskSql, overdueSql, resolveViewerTimezone } from './task-dates.js';
import type { parseTaskTableQuery, TaskTableSort, TaskTableSortField } from './task-table-query.js';
import { visibleTaskCondition } from './task-visibility.js';

export type TaskTableQuery = Extract<ReturnType<typeof parseTaskTableQuery>, { success: true }>['data'];

export type TableOrderKey = Omit<TaskTableSort, 'field'> & { field: TaskTableSortField | 'id'; group?: boolean };

/**
 * The viewer's calendar days (`YYYY-MM-DD`): today, tomorrow and the eighth
 * day, in the viewer's timezone (`?tz=`, then their profile, then the
 * workspace's). A task's due date is a calendar date, the date part of the
 * stored value in UTC (every writer sends YYYY-MM-DD), so it is compared with
 * these as a date: a task due 10 Dec is due 10 Dec in every timezone.
 */
export type TableDays = { today: string; tomorrow: string; weekEnd: string; tz: string };

export async function tableDays(requestedTz: string | undefined, user: { id: string; org_id: string }): Promise<TableDays> {
  const tz = await resolveViewerTimezone({ requestedTz, userId: user.id, orgId: user.org_id });
  return {
    // The zone is part of a due-date cursor's signature, so a cursor from
    // another timezone is refused even on the same calendar date.
    tz,
    today: calendarDayInZone(tz, 0),
    tomorrow: calendarDayInZone(tz, 1),
    weekEnd: calendarDayInZone(tz, 8),
  };
}

export function estimationOrderSql(direction: 'asc' | 'desc'): SQL {
  const knownPrefix = direction === 'desc' ? '1' : '0';
  const otherPrefix = direction === 'desc' ? '0' : '1';
  const cases = TASK_SIZES.map(
    (size, index) => `when '${size}' then '${knownPrefix}:${String(index).padStart(2, '0')}'`,
  ).join(' ');
  // The stored codes take the short path, including in each cursor comparison.
  // Imported estimates can have a different case or surrounding whitespace.
  const normalized = sql`lower(btrim(${tasks.estimation}, E' \\t\\n\\r\\f\\013'))`;
  return sql`(case ${tasks.estimation} ${sql.raw(cases)}
    else case ${normalized} when '' then null ${sql.raw(cases)}
      else '${sql.raw(otherPrefix)}:' || ${normalized}
    end
  end) collate "C"`;
}

export function tableOrderExpression(key: TableOrderKey, days: TableDays): SQL {
  if (key.group && key.field === 'due_date') {
    // Earlier, Overdue, Today, Next 7 days, Later, No due date: by date, as the table shows them.
    return sql`case
      when ${tasks.due_date} is null then 5
      when ${overdueSql(days.today)} then case when ${openTaskSql} then 1 else 0 end
      when ${dueDaySql} < ${days.tomorrow}::date then 2
      when ${dueDaySql} < ${days.weekEnd}::date then 3
      else 4
    end`;
  }
  switch (key.field) {
    case 'id': return sql`${tasks.id}`;
    case 'number': return sql`${tasks.number}`;
    case 'title': return sql`lower(${nameOrderSql(tasks.title)})`;
    case 'status': return sql`${tasks.status}`;
    case 'priority': return sql`case ${tasks.priority} when 'p0' then 0 when 'p1' then 1 when 'p2' then 2 else 3 end`;
    case 'assignee': return sql`lower(${users.name})`;
    case 'start_date': return sql`${tasks.start_date}`;
    case 'due_date': return sql`${tasks.due_date}`;
    case 'estimation': return estimationOrderSql(key.direction);
    case 'labels': return sql`(
      select lower(${nameOrderSql(labels.name)}) from ${taskLabels}
      inner join ${labels} on ${labels.id} = ${taskLabels.label_id}
      where ${taskLabels.task_id} = ${tasks.id}
      order by lower(${nameOrderSql(labels.name)}), ${labels.id}
      limit 1
    )`;
    case 'updated_at': return sql`${tasks.updated_at}`;
    case 'project': return sql`lower(${projects.name})`;
  }
}

/** The task-visibility check in this workspace. Needs `projects` joined on `tasks.project_id`. */
export function taskVisibilityConditions(user: { id: string; org_id: string }): SQL[] {
  return [
    eq(tasks.org_id, user.org_id),
    visibleTaskCondition(user.id, user.org_id),
  ];
}

/** The tasks of the workspace this person may see. Needs `projects` joined on `tasks.project_id`. */
export function shownTaskConditions(user: { id: string; org_id: string }): SQL[] {
  return [
    ...taskVisibilityConditions(user),
    eq(tasks.is_deleted, false),
    eq(tasks.is_template, false),
  ];
}

/** The tasks this person may see that match the filters, subtasks too. Needs `projects` joined on `tasks.project_id`. */
export function tableFilterConditions(query: TaskTableQuery, user: { id: string; org_id: string }, days: TableDays): SQL[] {
  const conditions: SQL[] = shownTaskConditions(user);
  // My Tasks, or one person's: primary assignee or co-assignee. Across projects, only live
  // ones (an opened project still lists its own tasks, archived or not).
  if (query.mine) conditions.push(assignedToUserSql(query.personId ?? user.id));
  if (query.mine && !query.projectId) conditions.push(liveProjectSql());
  if (query.projectId) conditions.push(eq(tasks.project_id, query.projectId));
  if (query.assigneeIds.length) conditions.push(inArray(tasks.assignee_id, query.assigneeIds));
  if (query.priorities.length) conditions.push(inArray(tasks.priority, query.priorities as Array<'p0' | 'p1' | 'p2' | 'p3'>));
  if (query.statuses.length) conditions.push(inArray(tasks.status, query.statuses as Array<'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'cancelled'>));
  if (query.labelIds.length) conditions.push(sql`exists (
    select 1 from ${taskLabels}
    where ${taskLabels.task_id} = ${tasks.id}
      and ${inArray(taskLabels.label_id, query.labelIds)}
  )`);
  // As on Home, a finished or cancelled task is not overdue.
  if (query.due === 'overdue') conditions.push(overdueSql(days.today), openTaskSql);
  if (query.due === 'today') conditions.push(sql`${dueDaySql} = ${days.today}::date`);
  if (query.due === 'this_week') conditions.push(sql`${dueDaySql} >= ${days.today}::date and ${dueDaySql} < ${days.weekEnd}::date`);
  if (query.dateFrom) conditions.push(sql`${tasks.due_date} >= ${query.dateFrom}::date`);
  if (query.dateTo) conditions.push(sql`${tasks.due_date} < (${query.dateTo}::date + interval '1 day')`);
  return conditions;
}

export function tableOrderKeys(query: TaskTableQuery): TableOrderKey[] {
  const configured = query.sorts.length ? query.sorts : [{ field: 'number', direction: 'desc', nulls: 'last' } satisfies TaskTableSort];
  // A second size sort cannot break a tie, and its direction would encode a different cursor key.
  const firstSize = configured.findIndex((sort) => sort.field === 'estimation');
  return [
    ...(query.group ? [{ ...query.group, group: true }] : []),
    ...configured.filter((sort, index) => sort.field !== query.group?.field && (sort.field !== 'estimation' || index === firstSize)),
    { field: 'id', direction: 'asc', nulls: 'last' },
  ];
}

/** Needs `users` joined on `tasks.assignee_id`, and `projects`. */
export function tableOrderBy(keys: TableOrderKey[], days: TableDays): SQL[] {
  return keys.map((key) => sql`${tableOrderExpression(key, days)} ${sql.raw(key.direction.toUpperCase())} NULLS ${sql.raw(key.nulls.toUpperCase())}`);
}
