import { and, eq, inArray, sql } from 'drizzle-orm';
import { orgMembers, projects, tasks, users } from '@deft/db/schema';
import type { db } from './db.js';
import { fullWorkspaceViewSql } from './people-visibility-sql.js';
import type { OrgRole } from './task-permissions.js';
import { visibleTaskSql } from './task-visibility.js';

type Tx = Pick<Parameters<Parameters<typeof db.transaction>[0]>[0], 'select'>;

/** What a write asks again about a task that it holds. */
export type OpenTask = { created_by: string; assignee_id: string | null; project_deleted: boolean; role: OrgRole };

/** Holds the person's account until the write ends. Before any task, as a removal holds them (membership-guard.ts). */
export async function holdAccount(tx: Tx, userId: string): Promise<void> {
  await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('key share');
}

/**
 * Which of these tasks are there and open to this person now. For a write that holds the account and then the tasks: it
 * asked before it began, and a task may have been deleted or closed to them, or they may have been removed, while it
 * waited. An agent without a membership of its own reads as it does elsewhere (`fullWorkspaceViewSql`).
 */
export async function tasksStillOpen(tx: Tx, orgId: string, userId: string, taskIds: readonly string[]): Promise<Map<string, OpenTask>> {
  if (taskIds.length === 0) return new Map();
  const rows = await tx.select({
    id: tasks.id, created_by: tasks.created_by, assignee_id: tasks.assignee_id, project_deleted: projects.is_deleted, role: orgMembers.role,
  })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.project_id))
    .leftJoin(orgMembers, and(eq(orgMembers.org_id, tasks.org_id), eq(orgMembers.user_id, userId)))
    .where(and(
      inArray(tasks.id, [...taskIds]), eq(tasks.org_id, orgId), eq(tasks.is_deleted, false),
      sql`COALESCE(${orgMembers.is_active}, ${fullWorkspaceViewSql(userId, sql`${orgId}`)})`,
      visibleTaskSql(userId),
    ));
  return new Map(rows.map(({ id, ...task }) => [id, task]));
}
