// Who a caller may see in a workspace's people lists and lookups. The rule
// itself is in people-visibility-sql.ts; this module adds the lookups that
// read the database.
//
// Use `peopleViewer` once per request, then:
// - `personVisibleSql(viewer, <person id column>)` in a query that lists or
//   looks up people;
// - `visiblePersonIds(viewer)` to filter rows already loaded (null: no filter);
// - `noticeSenderName(...)` for the sender's name in a notice someone is sent;
// - `emailFor(viewer, personId, email)` / `withoutHiddenEmails` on every email
//   returned.
import { and, eq, sql } from 'drizzle-orm';
import { agentEmployees, orgMembers, users } from '@deft/db/schema';
import { db } from './db.js';
import { canSeePerson, isGuestRole, sharedSpacePeopleSql, type PeopleViewer } from './people-visibility-sql.js';

export {
  canSeePerson,
  emailFor,
  isGuestRole,
  personVisibleSql,
  visibleEmailSql,
  withoutHiddenEmails,
  type PeopleViewer,
} from './people-visibility-sql.js';

/**
 * The caller's view, from their active org_members role in this workspace.
 * A person with no active membership gets the guest view (the narrowest). An
 * agent (an agent employee of this workspace, or a user of kind agent) is a
 * guest only when its role says so: one without a membership row keeps the
 * view it had before this rule. Reads through `executor` (the pool, or a
 * caller's transaction, so it shares that transaction's snapshot).
 */
const verifiedRoleUsers = new WeakSet<object>();

/** Marks an AuthUser whose `role` was read live from `org_members` for the current request. */
export function markVerifiedPeopleRole<T extends object>(user: T): T {
  verifiedRoleUsers.add(user);
  return user;
}

/** True when `user.role` was populated live from `org_members` by request auth middleware. */
export function hasVerifiedPeopleRole(user: object): boolean {
  return verifiedRoleUsers.has(user);
}

/**
 * Zero-DB PeopleViewer constructed from a user whose `role` is already known
 * live from `org_members` (e.g. from `verifyWebAccess` / `authMiddleware`).
 * Callers that accept unverified/synthetic users must check
 * `hasVerifiedPeopleRole(user)` or call `peopleViewer`.
 */
export function peopleViewerFromUser(user: { id: string; org_id: string; role: string }): PeopleViewer {
  return { orgId: user.org_id, userId: user.id, guest: isGuestRole(user.role) };
}

export async function peopleViewer(orgId: string, userId: string, executor: Pick<typeof db, 'select'> = db): Promise<PeopleViewer> {
  const [row] = await executor.select({
    role: orgMembers.role,
    kind: users.kind,
    employee: sql<boolean>`EXISTS (SELECT 1 FROM ${agentEmployees}
      WHERE ${agentEmployees.user_id} = ${users.id} AND ${agentEmployees.org_id} = ${orgId})`,
  })
    .from(users)
    .leftJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true)))
    .where(eq(users.id, userId))
    .limit(1);
  const guest = row?.role ? isGuestRole(row.role) : !(row?.kind === 'agent' || row?.employee === true);
  return { orgId, userId, guest };
}

/** The people a guest may see, for rows already loaded; null when the viewer sees everyone. Reads through `executor`. */
export async function visiblePersonIds(viewer: PeopleViewer, executor: Pick<typeof db, 'execute'> = db): Promise<ReadonlySet<string> | null> {
  if (!viewer.guest) return null;
  const rows = await executor.execute(sharedSpacePeopleSql(viewer));
  const ids = new Set(((rows as unknown as { rows?: Array<{ user_id: string }> }).rows ?? []).map((row) => row.user_id));
  ids.add(viewer.userId);
  return ids;
}

/**
 * The sender's name for a notice to `recipientId`: a guest reads the name of
 * someone they share no space with as "A collaborator". A sender with no name
 * is "Someone".
 */
export async function noticeSenderName(
  orgId: string, sender: { id: string; name: string | null | undefined }, recipientId: string,
  executor: Pick<typeof db, 'select' | 'execute'> = db,
): Promise<string> {
  const visible = await visiblePersonIds(await peopleViewer(orgId, recipientId, executor), executor);
  return canSeePerson(visible, sender.id) ? sender.name?.trim() || 'Someone' : 'A collaborator';
}
