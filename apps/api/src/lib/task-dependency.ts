/**
 * Shared task dependency helpers.
 *
 * Extracted from apps/api/src/routes/tasks.ts so both the HTTP route handler
 * and the agent add_dependency tool can reuse the same cycle detector.
 */
import { db } from './db.js';
import { taskRelationships, tasks } from '@deft/db/schema';
import { eq, and, or, sql } from 'drizzle-orm';

export class DependencyCycleError extends Error {
  readonly code = 'DEPENDENCY_CYCLE' as const;
  constructor() {
    super('Would create a circular dependency');
    this.name = 'DependencyCycleError';
  }
}

/**
 * BFS over the blocks graph to detect whether adding an edge fromId -> toId
 * would close a cycle. Only considers `blocks` edges (blocked_by gets
 * normalized to blocks at the route layer; relates_to / duplicates are
 * semantic pointers, not orderings, and cannot form cycles). Org isolation
 * is enforced by joining source_task -> tasks and filtering on tasks.org_id.
 *
 * Safety cap: traversal aborts after visiting 1000 nodes.
 */
export async function detectBlocksCycle(
  fromId: string,
  toId: string,
  orgId: string,
  executor: Pick<typeof db, 'select'> = db,
): Promise<boolean> {
  if (fromId === toId) return true;

  const visited = new Set<string>([toId]);
  const queue: string[] = [toId];
  const MAX_NODES = 1000;

  while (queue.length > 0 && visited.size <= MAX_NODES) {
    const current = queue.shift()!;
    const rows = await executor
      .select({ target: taskRelationships.target_task_id })
      .from(taskRelationships)
      .innerJoin(tasks, eq(taskRelationships.source_task_id, tasks.id))
      .where(
        and(
          eq(taskRelationships.source_task_id, current),
          eq(taskRelationships.type, 'blocks'),
          eq(tasks.org_id, orgId),
        ),
      );
    for (const r of rows) {
      const next = r.target;
      if (next === fromId) return true;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

/**
 * Links two tasks. Null when they have a link of that kind already: the table
 * allows it twice, so locks serialize concurrent writes. For `blocks`, an
 * org-scoped transaction advisory lock serializes cycle detection with insert;
 * for symmetric `relates_to`, both endpoints are locked in UUID order and
 * checked in both directions.
 */
export async function addTaskLink(
  link: Pick<typeof taskRelationships.$inferInsert, 'source_task_id' | 'target_task_id' | 'type'>,
  opts?: { orgId?: string; checkBlocksCycle?: boolean },
) {
  return db.transaction(async (tx) => {
    if (link.type === 'blocks') {
      let orgId = opts?.orgId;
      if (!orgId) {
        const [source] = await tx.select({ org_id: tasks.org_id }).from(tasks)
          .where(eq(tasks.id, link.source_task_id)).limit(1);
        orgId = source?.org_id;
      }
      if (orgId) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${orgId}:task_blocks`}))`);
      }
      await tx.execute(sql`SELECT 1 FROM ${tasks} WHERE ${tasks.id} = ${link.source_task_id} FOR NO KEY UPDATE`);
      if (opts?.checkBlocksCycle && orgId) {
        if (await detectBlocksCycle(link.source_task_id, link.target_task_id, orgId, tx)) {
          throw new DependencyCycleError();
        }
      }
      const [there] = await tx.select({ id: taskRelationships.id }).from(taskRelationships).where(and(
        eq(taskRelationships.source_task_id, link.source_task_id),
        eq(taskRelationships.target_task_id, link.target_task_id),
        eq(taskRelationships.type, 'blocks'),
      )).limit(1);
      if (there) return null;
      const [added] = await tx.insert(taskRelationships).values(link).returning();
      return added!;
    }

    if (link.type === 'relates_to') {
      const [first, second] = link.source_task_id < link.target_task_id
        ? [link.source_task_id, link.target_task_id]
        : [link.target_task_id, link.source_task_id];
      await tx.execute(sql`SELECT 1 FROM ${tasks} WHERE ${tasks.id} IN (${first}, ${second}) ORDER BY ${tasks.id} FOR NO KEY UPDATE`);
      const [there] = await tx.select({ id: taskRelationships.id }).from(taskRelationships).where(and(
        eq(taskRelationships.type, 'relates_to'),
        or(
          and(eq(taskRelationships.source_task_id, link.source_task_id), eq(taskRelationships.target_task_id, link.target_task_id)),
          and(eq(taskRelationships.source_task_id, link.target_task_id), eq(taskRelationships.target_task_id, link.source_task_id)),
        ),
      )).limit(1);
      if (there) return null;
      const [added] = await tx.insert(taskRelationships).values(link).returning();
      return added!;
    }

    await tx.execute(sql`SELECT 1 FROM ${tasks} WHERE ${tasks.id} = ${link.source_task_id} FOR NO KEY UPDATE`);
    const [there] = await tx.select({ id: taskRelationships.id }).from(taskRelationships).where(and(
      eq(taskRelationships.source_task_id, link.source_task_id),
      eq(taskRelationships.target_task_id, link.target_task_id),
      eq(taskRelationships.type, link.type),
    )).limit(1);
    if (there) return null;
    const [added] = await tx.insert(taskRelationships).values(link).returning();
    return added!;
  });
}
