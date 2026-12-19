import { and, eq, sql } from 'drizzle-orm';
import { tasks } from '@deft/db/schema';
import { db } from './db.js';

/**
 * Reserved internal key persisted inside `tasks.metadata` (JSONB) recording
 * the latest assignment revision for the task.
 *
 * Every assignee change (assign, reassign to a human, unassign, or return to
 * the same agent) advances this revision atomically so delayed `agent-employee-task`
 * jobs or already-published unclaimed `task.assigned` events from an older
 * assignment cannot publish or claim duplicate work after the task bounces
 * `Agent -> Human -> Agent`.
 */
export const TASK_ASSIGNMENT_REVISION_METADATA_KEY = '_agent_assignment_revision_id';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function readTaskAssignmentRevisionId(metadata: unknown): string | null {
  if (!isPlainRecord(metadata)) return null;
  const raw = metadata[TASK_ASSIGNMENT_REVISION_METADATA_KEY];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function stripReservedAssignmentRevisionKey(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null | undefined {
  if (!metadata) return metadata;
  if (!(TASK_ASSIGNMENT_REVISION_METADATA_KEY in metadata)) return metadata;
  const copy = { ...metadata };
  delete copy[TASK_ASSIGNMENT_REVISION_METADATA_KEY];
  return copy;
}

export function withTaskAssignmentRevision(
  metadata: unknown,
  revisionId: string,
): Record<string, unknown> {
  const base = isPlainRecord(metadata) ? { ...metadata } : {};
  base[TASK_ASSIGNMENT_REVISION_METADATA_KEY] = revisionId;
  return base;
}

/**
 * Shallow-merges a client metadata patch while preserving the server-owned
 * `_agent_assignment_revision_id` key (even when the client passes `null` to
 * clear custom fields) and preventing clients from spoofing it.
 */
export function mergeTaskMetadataPreservingAssignmentRevision(
  currentMetadata: unknown,
  patch: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const existingRevision = readTaskAssignmentRevisionId(currentMetadata);
  if (patch === null) {
    return existingRevision
      ? { [TASK_ASSIGNMENT_REVISION_METADATA_KEY]: existingRevision }
      : null;
  }
  const sanitizedPatch = stripReservedAssignmentRevisionKey(patch) ?? {};
  const merged: Record<string, unknown> = {
    ...(isPlainRecord(currentMetadata) ? currentMetadata : {}),
    ...sanitizedPatch,
  };
  if (existingRevision) {
    merged[TASK_ASSIGNMENT_REVISION_METADATA_KEY] = existingRevision;
  } else {
    delete merged[TASK_ASSIGNMENT_REVISION_METADATA_KEY];
  }
  return merged;
}

export function buildTaskAssignmentRevisionMetadataSql(revisionId: string) {
  return sql`jsonb_set(COALESCE(${tasks.metadata}, '{}'::jsonb), '{_agent_assignment_revision_id}', to_jsonb(${revisionId}::text), true)`;
}

/**
 * Atomically stamps `assignmentRevisionId` onto `tasks.metadata` in Postgres.
 */
export async function persistTaskAssignmentRevision(params: {
  taskId: string;
  orgId: string;
  assignmentRevisionId: string;
  executor?: Pick<typeof db, 'update'>;
}): Promise<void> {
  const exec = params.executor ?? db;
  if (typeof (exec as { update?: unknown }).update !== 'function') return;
  await exec
    .update(tasks)
    .set({
      metadata: buildTaskAssignmentRevisionMetadataSql(params.assignmentRevisionId),
    })
    .where(and(eq(tasks.id, params.taskId), eq(tasks.org_id, params.orgId)));
}
