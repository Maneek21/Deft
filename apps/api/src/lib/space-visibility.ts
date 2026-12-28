import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { orgMembers, spaceMembers, spaces } from '@deft/db/schema';
import { planOnceEnd, type PlanOnce } from './plan-once.js';

/**
 * True when the space is public and `userId` may see it without being a
 * member: everyone except a human guest of the space's own workspace (agent
 * users keep their own rules). A guest sees a space only through a
 * space_members row. The role is read from org_members
 * for the space's org, never from the caller's session or context.
 *
 * Use it as the public branch of a space visibility check:
 * `publicSpaceVisibleSql(type, org_id, viewer) OR <viewer is a member>`.
 */
export function publicSpaceVisibleSql(spaceType: SQLWrapper, spaceOrgId: SQLWrapper, userId: SQLWrapper | string, options?: PlanOnce): SQL {
  return sql`(${spaceType} = 'public' AND NOT EXISTS (
    SELECT 1 FROM org_members public_space_guest
    JOIN users public_space_guest_user ON public_space_guest_user.id = public_space_guest.user_id
    WHERE public_space_guest.org_id = ${spaceOrgId}
      AND public_space_guest.user_id = ${userId}
      AND public_space_guest.role = 'guest'
      AND public_space_guest_user.kind = 'human'${planOnceEnd(options)}))`;
}

/**
 * For a query that selects from `spaces`: true when `userId` may read the
 * space without having joined it. The space is public and not archived, and
 * the reader is an active member of the space's workspace who is not a guest
 * (publicSpaceVisibleSql, the check the assistant's and outside agents' tools
 * use). Combine it with the membership check: `<is a member> OR this`.
 */
export function unjoinedPublicSpaceReadableSql(userId: string | SQL, options?: PlanOnce): SQL {
  return sql`(${spaces.is_archived} = false
    AND ${publicSpaceVisibleSql(spaces.type, spaces.org_id, userId, options)}
    AND EXISTS (SELECT 1 FROM ${orgMembers}
      WHERE ${orgMembers.org_id} = ${spaces.org_id} AND ${orgMembers.user_id} = ${userId} AND ${orgMembers.is_active} = true${planOnceEnd(options)}))`;
}

/**
 * True when the space `spaceId` of `orgId` is one every active member of its
 * workspace who is not a guest can read, whoever they are: public and not
 * archived (the reader-independent part of unjoinedPublicSpaceReadableSql).
 * For data built once and shared with the whole workspace (the People
 * Graph), as unrestrictedTaskCondition is for tasks. Its own alias, so
 * `spaceId` may be a column of an outer `spaces`.
 */
export function workspaceReadableSpaceSql(spaceId: SQLWrapper, orgId: SQLWrapper): SQL {
  return sql`EXISTS (SELECT 1 FROM spaces workspace_space
    WHERE workspace_space.id = ${spaceId} AND workspace_space.org_id = ${orgId}
      AND workspace_space.type = 'public' AND workspace_space.is_archived = false)`;
}

/**
 * `activeNonGuest`: the statement asks elsewhere, in an AND with this check,
 * that `userId` is an active owner, admin or member of the space's workspace
 * (`actionReviewerSql`). Such a person reads every public, unarchived space,
 * so their role is not looked up again here.
 */
export type SpaceReaderOptions = PlanOnce & Readonly<{ activeNonGuest?: boolean }>;

/**
 * `canReadSpace` as a condition for any query: the space `spaceId` of `orgId`
 * is one `userId` can read today. They are in it (archived or not), or it is
 * a public, unarchived space and they are a member of the workspace who is
 * not a guest.
 */
export function readableSpaceSql(userId: string | SQL, spaceId: SQLWrapper, orgId: SQLWrapper, options?: SpaceReaderOptions): SQL {
  return sql`EXISTS (SELECT 1 FROM ${spaces} WHERE ${spaces.id} = ${spaceId} AND ${spaces.org_id} = ${orgId}
    AND (EXISTS (SELECT 1 FROM ${spaceMembers}
        WHERE ${spaceMembers.space_id} = ${spaces.id} AND ${spaceMembers.user_id} = ${userId}${planOnceEnd(options)})
      OR ${options?.activeNonGuest ? sql`(${spaces.is_archived} = false AND ${spaces.type} = 'public')` : unjoinedPublicSpaceReadableSql(userId, options)})${planOnceEnd(options)})`;
}
