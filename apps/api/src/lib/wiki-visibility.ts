import { and, eq, inArray, isNull, ne, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { spaceMembers, spaces, wikiCitations, wikiPages } from '@deft/db/schema';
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

/** The columns of a page that the rule below reads, in the query it stands in. */
type PageColumns = { org_id: SQLWrapper; id: SQLWrapper; origin_space_id: SQLWrapper; origin_message_id: SQLWrapper };

/**
 * True when no entry of the page's log says that text came from a room for
 * which `outside` holds. A company page keeps the room it came from, but text
 * from another room is not that room's to read. An entry names its room, or
 * the message it cites. One that cites neither added no room's text, but for
 * two kinds that did not record it (saves of humanWikiUpsert up to 171.4 and
 * cascade updates): there the room is not known, and `outside` gets NULL.
 *
 * Up to 170 an update could also give a page its room (origin_space_id), or
 * change it. What the page held before came from elsewhere, so such a page is
 * never without other text. The update says so in its fields; since 171 one
 * names origin_space_id only when it moves the page (space_id), and never
 * fills the origin message. One that did not record its room cites the
 * message the page names as its origin, and the page was not made from it.
 * A page made for the workspace from that same room, and never moved since,
 * holds no other text through it.
 *
 * PostgreSQL plans this for every reader of every page, also where a member's
 * role already answers, and an EXISTS and all inside it twice. So this is one
 * read of the page's entries, and stands beside an EXISTS, not in one.
 */
function wikiPageHasNoTextFromSql(page: PageColumns, outside: (room: SQL) => SQL): SQL {
  const made = sql`added.operation IN ('create', 'human_mcp_upsert_create')`;
  const updated = sql`added.operation IN ('update', 'human_mcp_upsert_update')`;
  const citesOrigin = sql`added.details->>'source_message_id' = ${page.origin_message_id}`;
  return sql`(SELECT count(*) FILTER (WHERE CASE
        WHEN ${made} THEN added.room IS NOT NULL
        WHEN added.operation NOT IN ('update', 'human_mcp_upsert_update', 'cascade_update') THEN false
        WHEN (added.details ? 'source_space_id') IS TRUE THEN added.details->>'source_space_id' IS NOT NULL
          AND (added.operation <> 'update' OR added.details->'changed_fields' ?| ARRAY['title', 'content', 'summary', 'tags', 'metadata'])
        ELSE added.operation <> 'update' OR added.details->>'source_message_id' IS NOT NULL
      END AND ${outside(sql`added.room`)}) = 0
    AND count(*) FILTER (WHERE ${updated} AND added.details->'changed_fields' ? 'origin_space_id'
      AND (NOT added.details->'changed_fields' ? 'space_id' OR (added.details->'changed_fields' ? 'origin_message_id' AND ${citesOrigin}))) = 0
    AND (count(*) FILTER (WHERE ${updated} AND NOT added.details ? 'source_space_id' AND ${citesOrigin}) = 0
      OR count(*) FILTER (WHERE ${made} AND ${citesOrigin}) > 0
      OR (count(*) FILTER (WHERE ${made} AND added.room = ${page.origin_space_id}) > 0
        AND count(*) FILTER (WHERE added.details->>'scope' <> 'org' OR added.details->'changed_fields' ?| ARRAY['scope', 'space_id']) = 0))
    FROM (SELECT entry.operation, entry.details, COALESCE(entry.details->>'source_space_id', (SELECT cited.space_id FROM messages cited
        WHERE cited.id = entry.details->>'source_message_id' AND cited.org_id = entry.org_id)) AS room
      FROM wiki_ops_log entry WHERE entry.org_id = ${page.org_id} AND entry.page_id = ${page.id} OFFSET 0) added)`;
}

/** True when `userId` is in every room of the page's workspace that the page has text from. */
export function wikiPageTextFromOwnRoomsSql(userId: string | SQLWrapper, page: PageColumns): SQL {
  return wikiPageHasNoTextFromSql(page, (room) => sql`NOT EXISTS (SELECT 1 FROM space_members added_member
        JOIN spaces added_room ON added_room.id = added_member.space_id
        WHERE added_member.user_id = ${userId} AND added_member.space_id = ${room}
          AND added_room.org_id = ${page.org_id} OFFSET 0)`);
}

/**
 * A company (scope 'org') page `userId` may read. Owners, admins, members and
 * agents read every one (fullWorkspaceViewSql, from org_members, never the
 * session). Anyone else, a guest or an unknown role, reads one only when it
 * came out of one of their own rooms: its space_id or origin_space_id is a
 * space they are a member of, and no update added text from a room they are
 * not in. A citation from their room is not enough.
 */
export function orgWikiPageReadableSql(userId: string | SQLWrapper, orgId?: string): SQL {
  const pageOrg = orgId ? sql`${orgId}` : wikiPages.org_id;
  return sql`(${fullWorkspaceViewSql(userId, pageOrg)} OR (EXISTS (
    SELECT 1 FROM ${spaceMembers} guest_page_member
    JOIN ${spaces} guest_page_space ON guest_page_space.id = guest_page_member.space_id
    WHERE guest_page_member.user_id = ${userId}
      AND guest_page_space.org_id = ${wikiPages.org_id}
      AND (guest_page_space.id = ${wikiPages.space_id} OR guest_page_space.id = ${wikiPages.origin_space_id})
      AND EXISTS (SELECT 1 FROM org_members guest_page_om WHERE guest_page_om.org_id = ${wikiPages.org_id}
        AND guest_page_om.user_id = ${userId} AND guest_page_om.is_active = true)
  ) AND ${wikiPageTextFromOwnRoomsSql(userId, wikiPages)}))`;
}

/** `userId` may be a column, for a check over several people (defty-audience.ts). */
export function visibleWikiPageCondition(userId: string | SQLWrapper, orgId?: string) {
  const ordinary = or(
    and(eq(wikiPages.scope, 'org'), orgWikiPageReadableSql(userId, orgId)),
    // The author's own pages. A space page belongs to its space: its author reads
    // it as a member of that space, like anyone else, and not after leaving it.
    // A space page with no space has no members to go by, so it stays the author's.
    and(eq(wikiPages.user_id, userId), or(eq(wikiPages.scope, 'user'), and(eq(wikiPages.scope, 'space'), isNull(wikiPages.space_id)))),
    // A room grants readership only when the room belongs to the page's own workspace.
    and(readThroughRoom(), sql`exists (
      select 1 from ${spaces} page_room
      inner join ${spaceMembers} page_room_member on page_room_member.space_id = page_room.id
      where page_room.id = ${wikiPages.space_id}
        and page_room.org_id = ${wikiPages.org_id}
        ${orgId ? sql`and page_room.org_id = ${orgId}` : sql``}
        and page_room_member.user_id = ${userId}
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

/** `entry` (wiki_ops_log) is of a page whose readers changed: its scope or its room did. */
const readersChanged = sql`(entry.details->'changed_fields' @> '["scope"]'::jsonb OR entry.details->'changed_fields' @> '["space_id"]'::jsonb)`;

/**
 * The version of `page` (wiki_pages) such an entry names. When it names none, or
 * a later one than the present: the first kept version replaced a minute or more
 * after the entry, else the present one.
 */
const entryVersion = sql`CASE WHEN (CASE WHEN entry.details->>'version' ~ '^[0-9]{1,9}$' THEN (entry.details->>'version')::int END) <= page.version
  THEN (entry.details->>'version')::int
  ELSE COALESCE((SELECT min(kept.version) FROM wiki_page_versions kept WHERE kept.page_id = page.id AND kept.created_at >= entry.created_at + interval '1 minute'), page.version) END`;

/**
 * The workspace pages (or only `pageId`) with no starting entry: the entry of
 * the first version their present readers could read. Their history starts at
 * the present version, and their activity at the last change. Upgrade 171.4
 * adds these entries by the same signs, but not for the three routed kinds
 * (wikiPageNotRoutedSql): such a page has no readers while it is the
 * workspace's, and only this rule holds its start.
 *
 * Without an entry of its scope, a page counts when something says it was made
 * for a room or a person. With one, it counts when its last action is newer:
 * by the version the approval names, else by the time. An action without a
 * receipt has the time of another clock, so it gets a day to spare.
 */
function pagesWithoutStartingEntry(orgId: string | SQL, pageId?: string | SQLWrapper): SQL {
  return sql`
    SELECT page.id, page.slug, page.version, GREATEST(page.updated_at,
      (SELECT max(kept.created_at) FROM wiki_page_versions kept WHERE kept.page_id = page.id)) AS changed_at
    FROM wiki_pages page
    -- The last entries and actions are two values, read once: a join is slow while the database has no statistics.
    CROSS JOIN (SELECT (SELECT jsonb_object_agg(last.page_id, to_jsonb(last.*)) FROM (
      -- The last entry of changed readers; of two for one version, the starting entry.
      SELECT DISTINCT ON (entry.page_id) entry.page_id, entry.created_at, ${entryVersion} AS version, entry.details ? 'source_message_id' AS of_update,
        bool_or(entry.details->'changed_fields' @> '["scope"]'::jsonb) OVER (PARTITION BY entry.page_id) AS scope_known
      FROM wiki_ops_log entry JOIN wiki_pages page ON page.id = entry.page_id AND page.org_id = ${orgId}
      WHERE entry.org_id = ${orgId} AND ${readersChanged} ${pageId ? sql`AND entry.page_id = ${pageId}` : sql``}
      ORDER BY 1, 3 DESC, 4, 2 DESC
    ) last) AS lasts, (SELECT jsonb_object_agg(action.slug, to_jsonb(action.*)) FROM (
      SELECT DISTINCT ON (done.params->>'slug') done.params->>'slug' AS slug, done.params->'_approval_guard'->>'page_id' AS page_id,
        CASE WHEN done.params->'_approval_guard'->>'version' ~ '^[0-9]{1,8}$' THEN (done.params->'_approval_guard'->>'version')::int + 1 END AS version,
        COALESCE(receipt.created_at, GREATEST(done.created_at, done.executed_at) + interval '1 day') AS done_at
      FROM agent_actions done
      LEFT JOIN LATERAL (SELECT max(signed.created_at) AS created_at FROM action_receipts signed
        WHERE signed.action_id = done.id AND signed.org_id = ${orgId} AND signed.decision IN ('approved', 'auto_executed')
          AND signed.signature_hmac <> 'backfill' AND signed.result_json->>'promoted' = 'true') receipt ON true
      WHERE done.org_id = ${orgId} AND done.action = 'memory_update' AND done.result->>'promoted' = 'true' AND done.params->>'slug' IS NOT NULL
        ${pageId ? sql`AND done.params->>'slug' = (SELECT named.slug FROM wiki_pages named WHERE named.id = ${pageId} AND named.org_id = ${orgId})` : sql``}
      ORDER BY 1, COALESCE(done.executed_at, done.created_at) DESC, done.created_at DESC, done.id DESC
    ) action) AS actions OFFSET 0) known
    CROSS JOIN LATERAL (SELECT (known.lasts->page.id->>'version')::int AS version, (known.lasts->page.id->>'created_at')::timestamp AS created_at,
      (known.lasts->page.id->>'of_update')::boolean AS of_update, (known.lasts->page.id->>'scope_known')::boolean AS scope_known) last
    CROSS JOIN LATERAL (SELECT known.actions->page.slug->>'slug' AS slug, known.actions->page.slug->>'page_id' AS page_id,
      (known.actions->page.slug->>'version')::int AS version, (known.actions->page.slug->>'done_at')::timestamp AS done_at) action
    WHERE page.org_id = ${orgId} AND page.scope = 'org' ${pageId ? sql`AND page.id = ${pageId}` : sql``}
      AND CASE WHEN last.scope_known THEN
        CASE WHEN action.page_id = page.id AND action.version IS NOT NULL THEN LEAST(action.version, page.version) > last.version
          ELSE last.of_update AND action.done_at > last.created_at END
      ELSE action.slug IS NOT NULL
        OR page.created_via IN ('space_knowledge_panel', 'hermes_memory_sync') OR NOT (${wikiPageNotRoutedSql(sql`page.created_via`)})
        OR (page.created_via IN ('wiki_create', 'agent') AND page.agent_employee_id IS NULL)
        OR (page.user_id IS NOT NULL AND page.created_via IS DISTINCT FROM 'wiki_create'
          AND (page.space_id IS NOT NULL OR page.origin_space_id IS NOT NULL)
          -- A page made from a note is made for the workspace; an origin room may be added to it.
          AND (page.org_id, page.id) NOT IN (SELECT note.org_id, note.result->>'wiki_page_id' FROM agent_actions note
            WHERE note.org_id = ${orgId} AND note.action = 'note_to_wiki' AND note.result->>'wiki_page_id' IS NOT NULL))
        OR EXISTS (SELECT 1 FROM wiki_ops_log made WHERE made.org_id = ${orgId} AND made.page_id = page.id
          AND made.operation IN ('create', 'human_mcp_upsert_create') AND made.details->>'scope' IN ('space', 'user'))
        OR page.id IN (SELECT cited.page_id FROM wiki_citations cited WHERE cited.source_type = 'knowledge_entry' ${pageId ? sql`AND cited.page_id = ${pageId}` : sql``})
      END`;
}

/**
 * The history of a page starts with the first version its present readers could
 * read: the version of the last entry of changed readers, or the present one
 * when the page has no starting entry.
 */
export function firstReadableWikiVersionSql(orgId: string, pageId: string | SQLWrapper): SQL<number> {
  return sql<number>`GREATEST(0, (
    SELECT max(${entryVersion}) FROM wiki_ops_log entry JOIN wiki_pages page ON page.id = entry.page_id AND page.org_id = ${orgId}
    WHERE entry.org_id = ${orgId} AND entry.page_id = ${pageId} AND ${readersChanged}
  ), (SELECT missing.version FROM (${pagesWithoutStartingEntry(orgId, pageId)}) missing))`;
}

/**
 * An entry written at `writtenAt` that names these pages, by id or by slug, is
 * from the time of their present readers. Entries repeat titles and texts, so
 * they start where the history of each page they name starts. `onlyPage`: the
 * one page every entry of the query names.
 */
export function sinceWikiReadersChangedSql(orgId: string | SQL, writtenAt: SQLWrapper, pageIds: SQLWrapper[], slugs: SQLWrapper[], onlyPage?: string): SQL {
  const keys = [...pageIds, ...slugs.map((slug) => sql`('slug:' || (${slug}))`)];
  // The starts of all pages are one value, read once for the whole query: the time does not depend on how the
  // database joins, which it chooses badly before it has statistics.
  const starts = sql`(SELECT jsonb_object_agg(start.key, start.at) FROM (
    SELECT named.key, max(since.at) AS at FROM (
      SELECT entry.page_id AS id, entry.created_at AS at FROM wiki_ops_log entry
      WHERE entry.org_id = ${orgId} AND ${onlyPage ? sql`entry.page_id = ${onlyPage}` : sql`entry.page_id IS NOT NULL`} AND ${readersChanged}
      UNION ALL SELECT missing.id, missing.changed_at FROM (${pagesWithoutStartingEntry(orgId, onlyPage)}) missing
    ) since JOIN wiki_pages page ON page.id = since.id AND page.org_id = ${orgId}
    CROSS JOIN LATERAL (VALUES (page.id)${slugs.length ? sql`, ('slug:' || page.slug)` : sql``}) named(key)
    GROUP BY named.key
  ) start)`;
  return sql`NOT EXISTS (SELECT 1 FROM (SELECT ${starts} AS of, COALESCE(${writtenAt}, '-infinity'::timestamp) AS written OFFSET 0) starts
    WHERE ${sql.join(keys.map((key) => sql`(starts.of->>(${key}))::timestamp > starts.written`), sql` OR `)})`;
}

/**
 * A citation of the page `pageId` that its present readers may be told. A cited
 * message is told by the rule of its room. Every other source can repeat words
 * of the page as it was then, so it starts where the page's history does; a
 * linked task without an excerpt repeats none.
 */
export function wikiCitationSinceReadersSql(orgId: string, pageId: string): SQL {
  return or(
    eq(wikiCitations.source_type, 'message'),
    and(eq(wikiCitations.source_type, 'task'), isNull(wikiCitations.excerpt)),
    sinceWikiReadersChangedSql(orgId, wikiCitations.created_at, [wikiCitations.page_id], [], pageId),
  )!;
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
 * The company pages that text from the room `spaceId` may be added to without
 * a person choosing the page: those of the same room, and those of no room.
 * Guests read a company page through its room (orgWikiPageReadableSql).
 */
export function orgWikiPageTakesRoomTextSql(spaceId: string | null): SQL {
  const sameRoom = (column: SQLWrapper) => spaceId
    ? sql`(${column} IS NULL OR ${column} = ${spaceId})`
    : sql`${column} IS NULL`;
  // A room's page that already holds text of another room is closed to the room's guests: new text goes to a page they can read.
  const unmixed = spaceId
    ? sql`((${wikiPages.space_id} IS NULL AND ${wikiPages.origin_space_id} IS NULL)
      OR ${wikiPageHasNoTextFromSql(wikiPages, (room) => sql`${room} IS DISTINCT FROM ${spaceId}`)})`
    : sql`true`;
  return sql`(${sameRoom(wikiPages.space_id)} AND ${sameRoom(wikiPages.origin_space_id)} AND ${unmixed})`;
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
