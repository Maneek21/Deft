import { and, eq, inArray } from 'drizzle-orm';
import { projects, tasks } from '@deft/db/schema';
import { db } from './db.js';
import { NativeCreateError } from './native-create.js';
import { visibleProjectSql } from './project-visibility.js';
import { visibleTaskCondition } from './task-visibility.js';

/**
 * A deleted project keeps its tasks to be read, and to come back if it is
 * restored, but takes no more work: every refusal is this one sentence.
 */
export const PROJECT_DELETED = {
  error: "This project has been deleted. Its tasks can't be changed, and no new ones can be added.",
  code: 'PROJECT_DELETED',
} as const;

export class ProjectDeletedError extends NativeCreateError {
  constructor() { super(PROJECT_DELETED.error, PROJECT_DELETED.code, 409); }
}

/** Whether any of these tasks is in a deleted project. One the person may not see is left to answer as unknown. */
export async function inDeletedProject(taskIds: string[], orgId: string, userId: string): Promise<boolean> {
  const [held] = await db.select({ id: tasks.id }).from(tasks)
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .where(and(inArray(tasks.id, taskIds), eq(tasks.org_id, orgId), eq(tasks.is_deleted, false),
      eq(projects.is_deleted, true), visibleTaskCondition(userId)))
    .limit(1);
  return Boolean(held);
}

/** Whether this is a deleted project that the person could see. */
export async function isDeletedProject(projectId: string, orgId: string, userId: string): Promise<boolean> {
  const [gone] = await db.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.org_id, orgId), eq(projects.is_deleted, true), visibleProjectSql(userId)))
    .limit(1);
  return Boolean(gone);
}
