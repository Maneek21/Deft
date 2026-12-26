import { and, eq, inArray } from 'drizzle-orm';
import { documents } from '@deft/db/documents';
import { projects, tasks } from '@deft/db/schema';
import { db } from './db.js';
import { visibleDocumentCondition } from './document-access-sql.js';
import { canAddTasksToProjectSql } from './project-visibility.js';
import { visibleTaskSql } from './task-visibility.js';

const unique = (ids: ReadonlyArray<string | null | undefined>) => [...new Set(ids.filter((id): id is string => Boolean(id)))];

/** What each of these tasks is called ("BCN-11 Press embargo list"), for those the reader can open now. `deleted`: also those that were deleted, or whose project was, as the audit log names them. */
export async function readableTaskNames(reader: { id: string; org_id: string }, taskIds: ReadonlyArray<string | null | undefined>, { deleted = false } = {}): Promise<Map<string, string>> {
  const ids = unique(taskIds);
  if (ids.length === 0) return new Map();
  const rows = await db.select({ id: tasks.id, title: tasks.title, number: tasks.number, prefix: projects.prefix }).from(tasks)
    .innerJoin(projects, and(eq(projects.id, tasks.project_id), eq(projects.org_id, tasks.org_id)))
    .where(and(eq(tasks.org_id, reader.org_id), inArray(tasks.id, ids), visibleTaskSql(reader.id),
      deleted ? undefined : and(eq(tasks.is_deleted, false), eq(projects.is_deleted, false))));
  return new Map(rows.map((row) => [row.id, `${row.prefix}-${row.number} ${row.title}`]));
}

/** The title of each of these documents that the reader can open now. */
export async function readableDocumentTitles(reader: { id: string; org_id: string }, documentIds: ReadonlyArray<string | null | undefined>): Promise<Map<string, string>> {
  const ids = unique(documentIds);
  if (ids.length === 0) return new Map();
  const rows = await db.select({ id: documents.id, title: documents.title }).from(documents)
    .where(and(inArray(documents.id, ids), visibleDocumentCondition(reader.id, reader.org_id)));
  return new Map(rows.map((row) => [row.id, row.title.trim() || 'Untitled']));
}

/** Which of these projects the reader may add tasks to now: for a guest, one they lead or that is linked to a room of theirs. */
export async function projectIdsOpenToNewTasks(reader: { id: string; org_id: string }, projectIds: ReadonlyArray<string | null | undefined>): Promise<Set<string>> {
  const ids = unique(projectIds);
  if (ids.length === 0) return new Set();
  const rows = await db.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.org_id, reader.org_id), inArray(projects.id, ids), eq(projects.is_deleted, false), canAddTasksToProjectSql(reader.id)));
  return new Set(rows.map((row) => row.id));
}
