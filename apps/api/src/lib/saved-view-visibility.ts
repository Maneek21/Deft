// Who may see and write task saved views (saved_views). REST
// (routes/tasks.ts) and MCP (mcp-tools/human.ts) both read through
// `visibleSavedViewSql` and check writes with `savedViewWriteError`; do not
// write a copy.
//
// A person always sees their own views. A shared view (is_shared) is also
// seen by:
// - when it has a project that is not deleted (archived projects still
//   open), everyone the project is shared with: owners, admins, members, and
//   a guest in a room linked to it or who leads it. A guest who sees the
//   project only through a task that names them does not see its views;
// - every owner, admin and member (not a guest), when it has none.
// A shared view whose config names a project (config.projectId or
// config.filters.projectId) not shared with the reader in that way, or a
// deleted one, is hidden from them too.
// Owners, admins and members see every project, so for them this changes
// nothing; it keeps a guest from reading the names and filters of views
// about projects they are not connected to.
//
// Writes: the view's project and every project its config names must be a
// live project the writer can see, and only an active owner or admin may
// share a view. The role is read from org_members, never from a claim.
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { projects, savedViews } from '@deft/db/schema';
import { db } from './db.js';
import { getActiveOrgMembership } from './org-membership.js';
import { fullWorkspaceViewSql } from './people-visibility-sql.js';
import { projectAliasColumns, readsListedProjectUpdatesSql, visibleProjectSql } from './project-visibility.js';

const CONFIG_PROJECT_REFS = [
  sql`${savedViews.config}->>'projectId'`,
  sql`${savedViews.config}->'filters'->>'projectId'`,
];

/** True unless `ref` names a project of the view's workspace that is not shared with `userId`, or a deleted one. Never NULL. */
function configRefNotHiddenSql(userId: string, orgId: string, ref: SQL): SQL {
  return sql`NOT COALESCE((SELECT saved_view_ref_project.is_deleted OR NOT ${readsListedProjectUpdatesSql(userId, orgId, projectAliasColumns('saved_view_ref_project'))}
    FROM ${projects} saved_view_ref_project
    WHERE saved_view_ref_project.id = ${ref} AND saved_view_ref_project.org_id = ${orgId}), false)`;
}

/** The saved views of `orgId` that `userId` may see. Never NULL. */
export function visibleSavedViewSql(userId: string, orgId: string): SQL {
  return sql`(${savedViews.org_id} = ${orgId} AND (
    ${savedViews.user_id} = ${userId}
    OR (${savedViews.is_shared} = true
      AND CASE WHEN ${savedViews.project_id} IS NULL
        THEN ${fullWorkspaceViewSql(userId, sql`${orgId}`)}
        ELSE COALESCE((SELECT NOT saved_view_project.is_deleted AND ${readsListedProjectUpdatesSql(userId, orgId, projectAliasColumns('saved_view_project'))}
          FROM ${projects} saved_view_project
          WHERE saved_view_project.id = ${savedViews.project_id} AND saved_view_project.org_id = ${orgId}), false)
      END
      AND ${sql.join(CONFIG_PROJECT_REFS.map((ref) => configRefNotHiddenSql(userId, orgId, ref)), sql` AND `)})
  ))`;
}

/** The project ids a saved view write names: its project_id and its config's projectId fields. */
export function savedViewProjectRefs(input: { project_id?: unknown; config?: unknown }): string[] {
  const refs: unknown[] = [input.project_id];
  if (input.config && typeof input.config === 'object' && !Array.isArray(input.config)) {
    const config = input.config as Record<string, unknown>;
    refs.push(config.projectId);
    const filters = config.filters;
    if (filters && typeof filters === 'object' && !Array.isArray(filters)) {
      refs.push((filters as Record<string, unknown>).projectId);
    }
  }
  return [...new Set(refs.filter((ref): ref is string => typeof ref === 'string' && ref.length > 0))];
}

/** Sharing a view is for active owners and admins; the role is read from org_members, never from a session or token claim. */
export async function canShareSavedViews(orgId: string, userId: string): Promise<boolean> {
  const membership = await getActiveOrgMembership(orgId, userId);
  return membership?.role === 'owner' || membership?.role === 'admin';
}

export type SavedViewWriteError = { status: 403 | 404; code: 'FORBIDDEN' | 'NOT_FOUND'; error: string };

/**
 * Why `userId` may not write these saved view fields, or null when they may.
 * `canShare` is whether the writer is an active owner or admin of `orgId`.
 * Checks only the fields given, so a rename is not refused for a view's
 * existing project or sharing.
 */
export async function savedViewWriteError(
  userId: string,
  orgId: string,
  input: { project_id?: unknown; config?: unknown; is_shared?: unknown },
  canShare: boolean,
): Promise<SavedViewWriteError | null> {
  if (input.is_shared === true && !canShare) {
    return { status: 403, code: 'FORBIDDEN', error: 'Only workspace owners and admins can share saved views' };
  }
  // A project_id that is given must name a project: "" or a non-string is refused, not stored.
  if (input.project_id !== undefined && input.project_id !== null && (typeof input.project_id !== 'string' || input.project_id.length === 0)) {
    return { status: 404, code: 'NOT_FOUND', error: 'Project not found' };
  }
  const refs = savedViewProjectRefs(input);
  if (refs.length === 0) return null;
  const visible = await db.select({ id: projects.id }).from(projects).where(and(
    inArray(projects.id, refs),
    eq(projects.org_id, orgId),
    eq(projects.is_deleted, false),
    visibleProjectSql(userId),
  ));
  if (visible.length !== refs.length) return { status: 404, code: 'NOT_FOUND', error: 'Project not found' };
  return null;
}
