// How many tasks each person has: open, overdue, due this week and finished.
// Home's Team card, the manager's pulse and the workload tools (Defty's, an
// agent employee's and a personal AI app's) all count here. Whose task it is,
// and which tasks a list holds, is my-tasks.ts, which the lists use as well.
//
// Every caller passes what its reader may see; nothing here is an access check
// except `personListRefusal`.
import { and, asc, eq, ne, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { orgMembers, projects, taskActivity, tasks, users } from '@deft/db/schema';
import { isManager } from '../middleware/privacy-guard.js';
import { awaitsInvitationSql } from './account-sign-in.js';
import { db } from './db.js';
import { DEFTY_EMAIL } from './defty-identity.js';
import { listedTaskSql, taskPeopleSql } from './my-tasks.js';
import { calendarDayInZone, dueDaySql, getOrgTimezone, overdueSql } from './task-dates.js';
import { visibleTaskCondition } from './task-visibility.js';

/** A task due this week is due today or in the 7 days after, as the "This week" filter counts. */
const DAYS_AHEAD = 7;

export type WorkloadDays = { today: string; yesterday: string; week_end: string };

/** The dates the counts go by, in the workspace's time zone. */
export async function workloadDays(orgId: string): Promise<WorkloadDays> {
  const tz = await getOrgTimezone(orgId);
  const now = new Date();
  return { today: calendarDayInZone(tz, 0, now), yesterday: calendarDayInZone(tz, -1, now), week_end: calendarDayInZone(tz, DAYS_AHEAD, now) };
}

/** The `days` a tool was asked for: 1 to 90, or 7 without one. */
export function finishedDaysAsked(value: unknown): number {
  const days = value === undefined || value === null ? NaN : Math.trunc(Number(value));
  return Number.isFinite(days) ? Math.min(Math.max(1, days), 90) : 7;
}

export type PersonWorkload = {
  user_id: string;
  /** Not started, the backlog included. */
  todo: number;
  in_progress: number;
  in_review: number;
  /** All of those. */
  open: number;
  /** Those without the backlog. */
  active: number;
  overdue: number;
  due_this_week: number;
  /** Finished in the last `finishedDays` days; 0 when not asked for. */
  done: number;
};

/**
 * One row for each person with a task that counts, in one query. `readable` is
 * what the reader may see (it may use `tasks` and `projects`). Done and
 * cancelled tasks are in no number but `done`.
 */
export async function workloadByPerson(orgId: string, options: {
  readable: SQL[];
  days: Pick<WorkloadDays, 'today' | 'week_end'>;
  finishedDays?: number;
}): Promise<Map<string, PersonWorkload>> {
  const { today, week_end } = options.days;
  const open = sql`${tasks.status} NOT IN ('done', 'cancelled')`;
  // Finished when it was last set to Done, or when it was made if it was made as done.
  const finished = options.finishedDays ? sql`(${tasks.status} = 'done' AND coalesce((SELECT max(${taskActivity.created_at}) FROM ${taskActivity}
    WHERE ${taskActivity.org_id} = ${orgId} AND ${taskActivity.task_id} = ${tasks.id}
      AND ${taskActivity.action} = 'status_changed' AND ${taskActivity.new_value} = 'done'), ${tasks.created_at})
    >= now() - make_interval(days => ${options.finishedDays}::int))` : sql`false`;
  const count = (condition: SQL) => sql<number>`count(*) FILTER (WHERE ${condition})::int`;
  const rows = await db.select({
    user_id: sql<string>`task_person.user_id`,
    todo: count(sql`${tasks.status} IN ('backlog', 'todo')`),
    in_progress: count(sql`${tasks.status} = 'in_progress'`),
    in_review: count(sql`${tasks.status} = 'in_review'`),
    open: count(open),
    active: count(sql`${open} AND ${tasks.status} <> 'backlog'`),
    overdue: count(sql`${open} AND ${overdueSql(today)}`),
    due_this_week: count(sql`${open} AND ${dueDaySql} BETWEEN ${today}::date AND ${week_end}::date`),
    done: count(sql`${tasks.status} = 'done'`),
  })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.project_id))
    // The tasks that count first, then the people of each.
    .innerJoinLateral(sql`${taskPeopleSql()} task_person`, sql`true`)
    .where(and(listedTaskSql(orgId), sql`(${open} OR ${finished})`, ...options.readable))
    .groupBy(sql`task_person.user_id`);
  return new Map(rows.map((row) => [row.user_id, row]));
}

/** People on the Team card: active members of the workspace, no agents. Needs `users` joined on `org_members`. */
function teamPersonSql(orgId: string): SQL {
  return and(
    eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true),
    ne(users.kind, 'agent'), eq(users.is_agent, false), ne(users.email, DEFTY_EMAIL),
  )!;
}

/** Pulse keeps its full roster. Only workload lists pass their visible task counts. */
export async function teamPeople(orgId: string, managerId: string, workload?: ReadonlyMap<string, PersonWorkload>) {
  const people = await db.select({
    userId: orgMembers.user_id, name: users.name,
    pending: workload ? sql<boolean>`${users.kind} = 'human' AND ${awaitsInvitationSql()}` : sql<boolean>`false`,
  })
    .from(orgMembers)
    .innerJoin(users, eq(orgMembers.user_id, users.id))
    .where(and(teamPersonSql(orgId), ne(orgMembers.user_id, managerId)))
    .orderBy(asc(users.name), asc(orgMembers.user_id));
  return people.filter(({ userId, pending }) => !pending || workload?.get(userId)?.open)
    .map(({ userId, name }) => ({ userId, name }));
}

/** The Team card: the people with the most overdue tasks first. Only tasks `managerId` may see count. */
export async function teamCard(orgId: string, managerId: string) {
  const days = await workloadDays(orgId);
  const workload = await workloadByPerson(orgId, { readable: [visibleTaskCondition(managerId, orgId)], days });
  const people = await teamPeople(orgId, managerId, workload);
  return {
    ...days,
    people: people.map(({ userId, name }) => {
      const own = workload.get(userId);
      return { user_id: userId, name, active: own?.active ?? 0, overdue: own?.overdue ?? 0, due_this_week: own?.due_this_week ?? 0 };
    }).sort((a, b) => b.overdue - a.overdue || b.due_this_week - a.due_this_week || b.active - a.active),
  };
}

/** Whose list is asked for (`?person=`). */
export const personIdSchema = z.string().min(1).max(128);

/**
 * Why `viewer` may not open the list of `person`'s tasks, or null when they
 * may: their own always, another person's as an owner or admin and only for
 * someone the Team card shows.
 */
export async function personListRefusal(
  viewer: { id: string; org_id: string }, person: string,
): Promise<{ status: 400 | 403 | 404; body: { error: string; code: string } } | null> {
  if (!personIdSchema.safeParse(person).success) return { status: 400, body: { error: 'Invalid person', code: 'VALIDATION_ERROR' } };
  if (person === viewer.id) return null;
  if (!(await isManager(viewer.id, viewer.org_id))) {
    return { status: 403, body: { error: 'Only owners and admins can open another person’s tasks', code: 'FORBIDDEN' } };
  }
  const [found] = await db.select({ id: orgMembers.user_id }).from(orgMembers)
    .innerJoin(users, eq(orgMembers.user_id, users.id))
    .where(and(teamPersonSql(viewer.org_id), eq(orgMembers.user_id, person))).limit(1);
  return found ? null : { status: 404, body: { error: 'Person not found', code: 'NOT_FOUND' } };
}
