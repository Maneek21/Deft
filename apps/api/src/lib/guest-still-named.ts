/**
 * What a guest still sees after somebody takes them out of a room: the tasks
 * that name them and the projects they lead (task-visibility.ts). For whoever
 * takes them out, before they do. It changes nothing.
 *
 * The answer names only what the asker can open themselves, and no task of a
 * deleted project. When there is more, `hidden` says so, without a number or
 * a name.
 */
import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
import { projects, taskAssignees, tasks } from '@deft/db/schema';
import { db } from './db.js';
import { visibleProjectSql } from './project-visibility.js';
import { taskNamesPersonSql, visibleTaskCondition } from './task-visibility.js';

/** Why a task still shows for the guest. */
export type NamedAs = 'assigned' | 'created' | 'viewer';
export type StillNamed = {
  /** The last changed ones, at most LISTED. */
  tasks: Array<{ id: string; ref: string; title: string; named_as: NamedAs[] }>;
  /** How many of these tasks the asker can open. */
  task_count: number;
  projects: Array<{ id: string; name: string }>;
  project_count: number;
  /** More still shows for the guest: tasks or projects the asker can't open, or tasks of a deleted project. */
  hidden: boolean;
};

export const NOTHING_NAMED: StillNamed = { tasks: [], task_count: 0, projects: [], project_count: 0, hidden: false };
const LISTED = 50;

/** `guestId` must be a guest of `orgId`: everyone else sees the workspace's tasks anyway. */
export async function stillNamedFor(input: { orgId: string; askerId: string; guestId: string }): Promise<StillNamed> {
  const { orgId, askerId, guestId } = input;
  const named = and(eq(tasks.org_id, orgId), eq(tasks.is_deleted, false), taskNamesPersonSql(guestId));
  const led = and(eq(projects.org_id, orgId), eq(projects.is_deleted, false), eq(projects.lead_id, guestId));
  const canOpenTask = and(visibleTaskCondition(askerId, orgId), eq(projects.is_deleted, false))!;
  const canOpenProject = visibleProjectSql(askerId);
  const counts = (canOpen: SQL) => ({
    seen: sql<number>`(count(*) FILTER (WHERE ${canOpen}))::int`,
    all: sql<number>`count(*)::int`,
  });
  const [taskRows, taskCounts, projectRows, projectCounts] = await Promise.all([
    db.select({
      id: tasks.id, prefix: projects.prefix, number: tasks.number, title: tasks.title,
      assigned: sql<boolean>`COALESCE(${tasks.assignee_id} = ${guestId}, false) OR EXISTS (SELECT 1 FROM ${taskAssignees}
        WHERE ${taskAssignees.task_id} = ${tasks.id} AND ${taskAssignees.user_id} = ${guestId})`,
      created: sql<boolean>`COALESCE(${tasks.created_by} = ${guestId}, false)`,
      viewer: sql<boolean>`COALESCE(${tasks.metadata}->'visible_user_ids', '[]'::jsonb) ? ${guestId}`,
    }).from(tasks).innerJoin(projects, eq(projects.id, tasks.project_id))
      .where(and(named, canOpenTask)).orderBy(desc(tasks.updated_at), tasks.id).limit(LISTED),
    db.select(counts(canOpenTask)).from(tasks).innerJoin(projects, eq(projects.id, tasks.project_id)).where(named),
    db.select({ id: projects.id, name: projects.name }).from(projects)
      .where(and(led, canOpenProject)).orderBy(projects.name, projects.id).limit(LISTED),
    db.select(counts(canOpenProject)).from(projects).where(led),
  ]);
  const task = taskCounts[0]!, project = projectCounts[0]!;
  return {
    tasks: taskRows.map((row) => ({
      id: row.id, ref: `${row.prefix}-${row.number}`, title: row.title,
      named_as: (['assigned', 'created', 'viewer'] as const).filter((why) => row[why]),
    })),
    task_count: task.seen,
    projects: projectRows,
    project_count: project.seen,
    hidden: task.all > task.seen || project.all > project.seen,
  };
}
