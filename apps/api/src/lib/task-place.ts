import { and, asc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { nextPlace, placeTask, type PlacedTask } from '@deft/shared';
import { projects, tasks } from '@deft/db/schema';
import type { db } from './db.js';
import { visibleTaskSql } from './task-visibility.js';

/** Tasks from before each had a place of its own share place 0. They get one when a card is dropped between two of them. */

/**
 * The place of a new task: after every task of its project, by the rule of nextPlace. For an insert in the transaction
 * that reserved its number, so two new tasks do not get the same one.
 */
export function newTaskPlaceSql(orgId: string, projectId: string): SQL<number> {
  return sql<number>`(SELECT CASE WHEN (last.place + 1)::real > last.place THEN last.place + 1 ELSE LEAST(last.place + ABS(last.place) * POWER(2, -22), 3.4e38) END::real
    FROM (SELECT COALESCE(MAX(placed.sort_order), 0)::float8 AS place FROM tasks placed WHERE placed.org_id = ${orgId} AND placed.project_id = ${projectId}) last)`;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The places of `count` new tasks of one project, in their order. For the same transaction as newTaskPlaceSql. */
export async function newTaskPlaces(tx: Pick<Tx, 'select'>, orgId: string, projectId: string, count: number): Promise<number[]> {
  const [first] = await tx.select({ place: newTaskPlaceSql(orgId, projectId) }).from(projects).where(and(eq(projects.id, projectId), eq(projects.org_id, orgId)));
  const places = [first!.place];
  while (places.length < count) places.push(nextPlace(places.at(-1)!));
  return places;
}

/**
 * Where a task goes that is dropped after another one in the column of `status`, and which tasks move on to make room.
 * Null when that other task is not in the column for this person. The tasks to change are locked, in the order of their
 * ids like a change of many, and one drop in a project waits for the other.
 */
export async function lockTaskPlaceAfter(tx: Tx, at: {
  orgId: string; projectId: string; taskId: string; status: typeof tasks.$inferSelect.status; afterId: string; userId: string;
}): Promise<{ place: number; moved: PlacedTask[] } | null> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`task-place:${at.orgId}:${at.projectId}`}, 0))`);
  const column = and(
    eq(tasks.org_id, at.orgId), eq(tasks.project_id, at.projectId), eq(tasks.status, at.status),
    eq(tasks.is_deleted, false), eq(tasks.is_template, false), isNull(tasks.parent_task_id),
  );
  const [after] = await tx.select({ id: tasks.id }).from(tasks)
    .where(and(eq(tasks.id, at.afterId), column, visibleTaskSql(at.userId))).limit(1);
  if (!after || after.id === at.taskId) return null;
  // Also the tasks this person does not see: they keep their order too.
  const cards = (await tx.select({ id: tasks.id, sort_order: tasks.sort_order }).from(tasks)
    .where(column).orderBy(asc(tasks.sort_order), asc(tasks.number))).filter((task) => task.id !== at.taskId);
  const index = cards.findIndex((task) => task.id === after.id);
  if (index < 0) return null;
  const placed = placeTask(cards, index + 1);
  // As a change of status holds them: finishing a repeating task waits for its project, and whoever holds that may be
  // adding a subtask to one of these.
  await tx.select({ id: tasks.id }).from(tasks)
    .where(and(eq(tasks.org_id, at.orgId), inArray(tasks.id, [at.taskId, ...placed.moved.map((task) => task.id)])))
    .orderBy(tasks.id).for('no key update');
  return placed;
}

/** Writes the places of the tasks that moved on, and nothing else of them: an open one is not out of date by it. */
export async function writeMovedPlaces(tx: Tx, orgId: string, moved: readonly PlacedTask[]): Promise<void> {
  if (moved.length === 0) return;
  await tx.execute(sql`UPDATE tasks SET sort_order = placed.sort_order
    FROM unnest(${sql.param(moved.map((task) => task.id))}::text[], ${sql.param(moved.map((task) => task.sort_order))}::real[]) AS placed(id, sort_order)
    WHERE tasks.id = placed.id AND tasks.org_id = ${orgId}`);
}

/** The ones of `moved` this person sees, for the answer to their drop. */
export async function visibleMovedPlaces(tx: Tx, orgId: string, userId: string, moved: readonly PlacedTask[]): Promise<PlacedTask[]> {
  if (moved.length === 0) return [];
  const seen = await tx.select({ id: tasks.id }).from(tasks)
    .where(and(eq(tasks.org_id, orgId), inArray(tasks.id, moved.map((task) => task.id)), visibleTaskSql(userId)));
  const ids = new Set(seen.map((task) => task.id));
  return moved.filter((task) => ids.has(task.id));
}
