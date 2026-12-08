import { and, eq, isNull, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { spaceMembers, spaces, wikiPages } from '@deft/db/schema';

/**
 * True when a page whose `created_via` is `createdVia` (a column) was not
 * routed to a destination audience by an email or app capture. Never NULL: a
 * page with no origin is not routed.
 */
export function wikiPageNotRoutedSql(createdVia: SQLWrapper): SQL {
  return sql`${createdVia} IS DISTINCT FROM 'email_knowledge_auto' AND ${createdVia} IS DISTINCT FROM 'app_integration_capture' AND ${createdVia} IS DISTINCT FROM 'app_integration_transfer'`;
}

/** `userId` may be a column, for a check over several people (defty-audience.ts). */
export function visibleWikiPageCondition(userId: string | SQLWrapper, orgId?: string) {
  const ordinary = or(
    eq(wikiPages.scope, 'org'),
    // The author's own pages. A space page belongs to its space: its author reads
    // it as a member of that space, like anyone else, and not after leaving it.
    // A space page with no space has no members to go by, so it stays the author's.
    and(eq(wikiPages.user_id, userId), or(eq(wikiPages.scope, 'user'), and(eq(wikiPages.scope, 'space'), isNull(wikiPages.space_id)))),
    orgId ? sql`exists (
      select 1 from ${spaces}
      inner join ${spaceMembers} on ${spaceMembers.space_id} = ${spaces.id}
      where ${spaces.id} = ${wikiPages.space_id}
        and ${spaces.org_id} = ${orgId}
        and ${spaceMembers.user_id} = ${userId}
    )` : sql`exists (
      select 1 from ${spaceMembers}
      where ${spaceMembers.space_id} = ${wikiPages.space_id}
        and ${spaceMembers.user_id} = ${userId}
    )`,
  );
  // Routed Email copies belong to their destination audience. Retaining the
  // capturing owner for attribution must not bypass later space removal.
  const emailDestination = and(
    sql`exists (select 1 from org_members om where om.org_id = ${wikiPages.org_id}
      and om.user_id = ${userId} and om.is_active = true)`,
    orgId ? eq(wikiPages.org_id, orgId) : undefined,
    or(
      and(eq(wikiPages.scope, 'user'), eq(wikiPages.user_id, userId)),
      and(eq(wikiPages.scope, 'space'), sql`exists (
        select 1 from spaces s join space_members sm on sm.space_id = s.id
        where s.id = ${wikiPages.space_id} and s.org_id = ${wikiPages.org_id}
          and s.is_archived = false and sm.user_id = ${userId}
      )`),
    ),
  );
  return or(
    and(wikiPageNotRoutedSql(wikiPages.created_via), ordinary),
    and(or(eq(wikiPages.created_via, 'email_knowledge_auto'), eq(wikiPages.created_via, 'app_integration_capture'), eq(wikiPages.created_via, 'app_integration_transfer')), emailDestination),
  );
}

/**
 * True for a wiki page every member of its workspace can read, whoever they
 * are: visibleWikiPageCondition for a reader who is no one in particular (no
 * user id, no space membership, no workspace membership), which leaves the
 * org pages that are not routed to a destination audience. For data built
 * once and shared with the whole workspace (the People Graph), as
 * unrestrictedTaskCondition is for tasks.
 */
export function workspaceWikiPageCondition() {
  return visibleWikiPageCondition(sql`NULL::text`);
}

export function wikiPageRelevantToSpaceCondition(
  spaceId: string,
  orgId: string,
  includeOriginAndCitations = true,
) {
  const directSpacePage = eq(wikiPages.space_id, spaceId);
  if (!includeOriginAndCitations) return directSpacePage;

  return or(
    directSpacePage,
    eq(wikiPages.origin_space_id, spaceId),
    sql`EXISTS (
      SELECT 1
      FROM wiki_citations wc
      LEFT JOIN messages m
        ON m.id = wc.source_id
       AND wc.source_type = 'message'
      WHERE wc.page_id = ${wikiPages.id}
        AND (
          wc.source_space_id = ${spaceId}
          OR (m.space_id = ${spaceId} AND m.org_id = ${orgId})
        )
    )`,
  );
}
