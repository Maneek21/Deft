import { and, eq, inArray, isNull, ne, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { spaceMembers, spaces, wikiPages } from '@deft/db/schema';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { fullWorkspaceViewSql } from './people-visibility-sql.js';

/**
 * True when a page whose `created_via` is `createdVia` (a column) was not
 * routed to a destination audience by an email or app capture. Never NULL: a
 * page with no origin is not routed.
 */
export function wikiPageNotRoutedSql(createdVia: SQLWrapper): SQL {
  return sql`${createdVia} IS DISTINCT FROM 'email_knowledge_auto' AND ${createdVia} IS DISTINCT FROM 'app_integration_capture' AND ${createdVia} IS DISTINCT FROM 'app_integration_transfer'`;
}

/**
 * A page read through its room: a space page, and a private page that names a
 * room but no author (a person's or an employee's), which has nobody else to
 * read it. Any other private or workspace page is not the room's to read, also
 * when it still names the room it left.
 */
function readThroughRoom() {
  return or(
    eq(wikiPages.scope, 'space'),
    and(eq(wikiPages.scope, 'user'), isNull(wikiPages.user_id), isNull(wikiPages.agent_employee_id)),
  );
}

/**
 * A company (scope 'org') page `userId` may read. Owners, admins, members and
 * agents read every one (fullWorkspaceViewSql, from org_members, never the
 * session). Anyone else, a guest or an unknown role, reads one only when it
 * came out of one of their own rooms: its space_id or origin_space_id is a
 * space they are a member of. A citation from their room is not enough.
 */
export function orgWikiPageReadableSql(userId: string | SQLWrapper, orgId?: string): SQL {
  const pageOrg = orgId ? sql`${orgId}` : wikiPages.org_id;
  return sql`(${fullWorkspaceViewSql(userId, pageOrg)} OR EXISTS (
    SELECT 1 FROM ${spaceMembers} guest_page_member
    JOIN ${spaces} guest_page_space ON guest_page_space.id = guest_page_member.space_id
    WHERE guest_page_member.user_id = ${userId}
      AND guest_page_space.org_id = ${wikiPages.org_id}
      AND (guest_page_space.id = ${wikiPages.space_id} OR guest_page_space.id = ${wikiPages.origin_space_id})
      AND EXISTS (SELECT 1 FROM org_members guest_page_om WHERE guest_page_om.org_id = ${wikiPages.org_id}
        AND guest_page_om.user_id = ${userId} AND guest_page_om.is_active = true)
  ))`;
}

/** `userId` may be a column, for a check over several people (defty-audience.ts). */
export function visibleWikiPageCondition(userId: string | SQLWrapper, orgId?: string) {
  const ordinary = or(
    and(eq(wikiPages.scope, 'org'), orgWikiPageReadableSql(userId, orgId)),
    // The author's own pages. A space page belongs to its space: its author reads
    // it as a member of that space, like anyone else, and not after leaving it.
    // A space page with no space has no members to go by, so it stays the author's.
    and(eq(wikiPages.user_id, userId), or(eq(wikiPages.scope, 'user'), and(eq(wikiPages.scope, 'space'), isNull(wikiPages.space_id)))),
    and(readThroughRoom(), orgId ? sql`exists (
      select 1 from ${spaces}
      inner join ${spaceMembers} on ${spaceMembers.space_id} = ${spaces.id}
      where ${spaces.id} = ${wikiPages.space_id}
        and ${spaces.org_id} = ${orgId}
        and ${spaceMembers.user_id} = ${userId}
    )` : sql`exists (
      select 1 from ${spaceMembers}
      where ${spaceMembers.space_id} = ${wikiPages.space_id}
        and ${spaceMembers.user_id} = ${userId}
    )`),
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

/** The entry (`wiki_ops_log audience`) of a page that got other readers: its scope or its room changed. */
const readersChanged = sql`(audience.details->'changed_fields' @> '["scope"]'::jsonb OR audience.details->'changed_fields' @> '["space_id"]'::jsonb)`;

/**
 * The first version of a page that its present readers may see in the history.
 * A page that got other readers is logged with its new version; the versions
 * before stay out of the history.
 */
export function firstReadableWikiVersionSql(pageId: string | SQLWrapper): SQL<number> {
  return sql<number>`COALESCE((
    SELECT max((audience.details->>'version')::int) FROM wiki_ops_log audience
    WHERE audience.page_id = ${pageId} AND ${readersChanged}
  ), 0)`;
}

/**
 * An activity entry written at `writtenAt` that names these pages, by id or by
 * slug, is from the time of their present readers. Entries repeat titles and
 * texts, so those from before a page got other readers stay out, as in the history.
 */
export function sinceWikiReadersChangedSql(orgId: string, writtenAt: SQLWrapper, pageIds: SQLWrapper[], slugs: SQLWrapper[]): SQL {
  const named = [...pageIds.map((id) => sql`moved.id = ${id}`), ...slugs.map((slug) => sql`moved.slug = ${slug}`)];
  // One question per named page: with all of them in one, every entry is compared with every change of readers.
  return sql`(${sql.join(named.map((name) => sql`NOT EXISTS (
    SELECT 1 FROM wiki_ops_log audience JOIN wiki_pages moved ON moved.id = audience.page_id
    WHERE audience.org_id = ${orgId} AND moved.org_id = ${orgId} AND ${readersChanged}
      AND audience.created_at > ${writtenAt} AND ${name}
  )`), sql` AND `)})`;
}

/** A space page is changed or linked only by a current member of its space, its author included; one with no space stays with its author. */
export function currentSpaceMemberCondition(userId: string | SQLWrapper, orgId: string) {
  return or(ne(wikiPages.scope, 'space'), isNull(wikiPages.space_id), sql`exists (select 1 from ${spaces}
    inner join ${spaceMembers} on ${spaceMembers.space_id} = ${spaces.id}
    where ${spaces.id} = ${wikiPages.space_id} and ${spaces.org_id} = ${orgId} and ${spaceMembers.user_id} = ${userId})`);
}

/** A page `userId` may change or link: visible to them, while they are an active workspace member. */
export function writableWikiPageCondition(userId: string | SQLWrapper, orgId: string) {
  return and(visibleWikiPageCondition(userId, orgId), currentSpaceMemberCondition(userId, orgId),
    sql`exists (select 1 from org_members om where om.org_id = ${orgId} and om.user_id = ${userId} and om.is_active = true)`);
}

/** Live page ids for `slugs` under `visibilityCondition`, or the first missing/hidden slug in caller order. */
export async function resolveVisibleWikiSlugs(executor: Pick<NodePgDatabase, 'select'>, orgId: string,
  visibilityCondition: SQL | undefined, slugs: readonly string[]): Promise<{ ids: string[] } | { notFoundSlug: string }> {
  if (slugs.length === 0) return { ids: [] };
  const wanted = [...new Set(slugs.filter(Boolean))];
  const found = wanted.length === 0 ? [] : await executor.select({ id: wikiPages.id, slug: wikiPages.slug }).from(wikiPages)
    .where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.is_deleted, false), inArray(wikiPages.slug, wanted), visibilityCondition));
  const bySlug = new Map(found.map((page) => [page.slug, page.id]));
  const ids = new Set<string>();
  for (const slug of slugs) {
    const id = bySlug.get(slug);
    if (!id) return { notFoundSlug: slug };
    ids.add(id);
  }
  return { ids: [...ids] };
}

/**
 * True for a wiki page every full member (owner, admin or member) of its
 * workspace can read, whoever they are: the org pages that are not routed to
 * a destination audience. For data built once and shared with the workspace's
 * full members (the People Graph), as unrestrictedTaskCondition is for tasks.
 * A guest does not read every such page (orgWikiPageReadableSql).
 */
export function workspaceWikiPageCondition() {
  return and(wikiPageNotRoutedSql(wikiPages.created_via), eq(wikiPages.scope, 'org'));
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
