// Who may archive, unarchive, delete or restore a project: an active owner
// or admin of its workspace, or the active member who is its current lead.
// Never a guest, even one who leads it (owner decision, 5 Dec 2026).
// Its details (name, description, icon, colour) stay open to every member who
// can see the project, never to a guest (GUEST_PROJECT_EDIT_REFUSAL). The role
// is read from org_members, never from a session or token claim.
//
// REST (routes/projects.ts: PATCH is_archived, DELETE, POST /restore) and
// MCP (project_archive) check `projectLifecycleRefusal` first, for a clear
// 403, and put `projectLifecycleWriteCondition` in the UPDATE itself, so a
// role or lead change between the check and the write cannot slip through.
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { orgMembers, projects } from '@deft/db/schema';
import { db } from './db.js';
import { isGuestRole } from './people-visibility-sql.js';

export type ProjectLifecycleRefusal = { error: string; code: 'FORBIDDEN' };

/** What a guest who edits a project's details is told, even one who leads it. */
export const GUEST_PROJECT_EDIT_REFUSAL: ProjectLifecycleRefusal = { error: "Guests can't change a project's details; ask a member of the workspace", code: 'FORBIDDEN' };

/** The rule, for a person with active workspace role `role` (null when not an active member). */
export function canManageProjectLifecycle(role: string | null, userId: string, projectLeadId: string | null): boolean {
  if (role === 'owner' || role === 'admin') return true;
  return role === 'member' && projectLeadId !== null && projectLeadId === userId;
}

/**
 * The rule as a condition on the `projects` row being written: `userId` is,
 * at that moment, an active owner or admin of `orgId`, or an active member
 * who is the row's lead.
 */
export function projectLifecycleWriteCondition(orgId: string, userId: string): SQL {
  return sql`EXISTS (SELECT 1 FROM ${orgMembers} lifecycle_actor
    WHERE lifecycle_actor.org_id = ${orgId} AND lifecycle_actor.user_id = ${userId} AND lifecycle_actor.is_active = true
      AND (lifecycle_actor.role IN ('owner', 'admin') OR (lifecycle_actor.role = 'member' AND ${projects.lead_id} = ${userId})))`;
}

/** Null when `userId` may archive, delete or restore a project of `orgId` led by `projectLeadId`; otherwise the 403 refusal. */
export async function projectLifecycleRefusal(
  orgId: string,
  userId: string,
  projectLeadId: string | null,
): Promise<ProjectLifecycleRefusal | null> {
  const [membership] = await db.select({ role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true)))
    .limit(1);
  const role = membership?.role ?? null;
  if (canManageProjectLifecycle(role, userId, projectLeadId)) return null;
  if (role !== null && isGuestRole(role)) {
    return { error: 'A guest cannot archive, delete or restore a project', code: 'FORBIDDEN' };
  }
  return { error: 'Only an owner, an admin or the project lead can archive, delete or restore a project', code: 'FORBIDDEN' };
}
