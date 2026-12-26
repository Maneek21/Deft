import { and, desc, eq, inArray, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { messages, orgMembers, spaceMembers, spaces, wikiCitations, wikiPages } from '@deft/db/schema';
import { roomReadableByAudienceSql, sharedAudience, type DeftyAudience } from './defty-audience.js';
import { db } from './db.js';
import { personVisibleSql, type PeopleViewer } from './people-visibility.js';
import { publicSpaceVisibleSql, readableSpaceSql, unjoinedPublicSpaceReadableSql } from './space-visibility.js';

/**
 * Uncorrelated subquery returning all space IDs in `orgId` that `userId` can
 * read today under D-003 (space member, archived or not; or active non-guest
 * org member on an unarchived public space).
 *
 * Because `orgId` and `userId` are bound parameters (not outer table columns),
 * PostgreSQL evaluates this once per statement as a hashed subplan instead of
 * re-evaluating correlated subqueries per row. Uses unique table aliases so it
 * never shadows outer `spaces`, `space_members`, or `org_members` references.
 */
export function readableSpaceIdsSubquerySql(userId: string, orgId: string, audience?: DeftyAudience): SQL {
  return sql`SELECT readable_space."id"
    FROM ${spaces} readable_space
    WHERE readable_space."org_id" = ${orgId}
      ${audience ? sql`AND ${roomReadableByAudienceSql(audience, sql.raw('readable_space.id'), sql.raw('readable_space.org_id'))}` : sql``}
      AND (
        EXISTS (
          SELECT 1 FROM ${spaceMembers} readable_sm
          WHERE readable_sm."space_id" = readable_space."id"
            AND readable_sm."user_id" = ${userId}
        )
        OR (
          readable_space."is_archived" = false
          AND ${publicSpaceVisibleSql(sql`readable_space."type"`, sql`readable_space."org_id"`, userId)}
          AND EXISTS (
            SELECT 1 FROM ${orgMembers} readable_om
            WHERE readable_om."org_id" = readable_space."org_id"
              AND readable_om."user_id" = ${userId}
              AND readable_om."is_active" = true
          )
        )
      )`;
}

/**
 * Guard a space ID column with D-003 (`readableSpaceIdsSubquerySql`): returns
 * the ID only when the viewer can read that space today; otherwise NULL.
 */
export function guardedSpaceIdSql(
  userId: string,
  spaceIdCol: SQLWrapper,
  orgId: string,
  audience?: DeftyAudience,
): SQL<string | null> {
  return sql<string | null>`CASE
    WHEN ${spaceIdCol} IN (${readableSpaceIdsSubquerySql(userId, orgId, audience)})
    THEN ${spaceIdCol}
    ELSE NULL
  END`;
}

/**
 * Guard a joined room name (`spaces.name`) with D-003
 * (`readableSpaceIdsSubquerySql`).
 */
export function guardedSpaceNameSql(
  userId: string,
  spaceIdCol: SQLWrapper,
  orgId: string,
  spaceNameCol: SQLWrapper,
): SQL<string | null> {
  return sql<string | null>`CASE
    WHEN ${spaceIdCol} IN (${readableSpaceIdsSubquerySql(userId, orgId)})
    THEN ${spaceNameCol}
    ELSE NULL
  END`;
}

/**
 * Guard `wiki_pages.origin_message_id` with D-003
 * (`readableSpaceIdsSubquerySql`).
 *
 * - If a `messages` row exists in `orgId` for `origin_message_id`, require that
 *   message's `space_id` to be readable (and if `origin_space_id` is also set,
 *   require `origin_space_id` to be readable too).
 * - If no `messages` row exists anywhere for `origin_message_id` (e.g. purged
 *   or synthetic fixture ID), fail closed unless `COALESCE(origin_space_id, space_id)`
 *   is in the readable spaces set.
 * - Otherwise return NULL.
 */
export function guardedOriginMessageIdSql(
  userId: string,
  originMessageIdCol: SQLWrapper,
  originSpaceIdCol: SQLWrapper,
  spaceIdCol: SQLWrapper,
  orgId: string,
  audience?: DeftyAudience,
): SQL<string | null> {
  const readableSpaces = readableSpaceIdsSubquerySql(userId, orgId, audience);
  const fallbackSpaceCol = sql`COALESCE(${originSpaceIdCol}, ${spaceIdCol})`;
  return sql<string | null>`CASE
    WHEN ${originMessageIdCol} IS NULL THEN NULL
    WHEN EXISTS (
      SELECT 1 FROM "messages" origin_msg
      WHERE origin_msg."id" = ${originMessageIdCol}
        AND origin_msg."org_id" = ${orgId}
        ${sharedAudience(audience) ? sql`AND NOT origin_msg.is_deleted` : sql``}
        AND origin_msg."space_id" IN (${readableSpaces})
    ) AND (
      ${originSpaceIdCol} IS NULL
      OR ${originSpaceIdCol} IN (${readableSpaces})
    ) THEN ${originMessageIdCol}
    WHEN ${sharedAudience(audience) ? sql`false` : sql`true`} AND NOT EXISTS (
      SELECT 1 FROM "messages" origin_msg_any
      WHERE origin_msg_any."id" = ${originMessageIdCol}
    ) AND ${fallbackSpaceCol} IN (${readableSpaces})
    THEN ${originMessageIdCol}
    ELSE NULL
  END`;
}

/**
 * Guard a person ID / name / avatar column for guests via `personVisibleSql`.
 * Non-guests keep the raw column unchanged.
 */
export function guardedPersonFieldSql(
  viewer: PeopleViewer,
  targetUserIdCol: SQLWrapper,
  valueCol: SQLWrapper = targetUserIdCol,
): SQL<string | null> {
  if (!viewer.guest) {
    return sql<string | null>`${valueCol}`;
  }
  return sql<string | null>`CASE
    WHEN ${targetUserIdCol} IS NOT NULL AND ${personVisibleSql(viewer, targetUserIdCol)}
    THEN ${valueCol}
    ELSE NULL
  END`;
}

/**
 * Predicate for a `wiki_citations` row with `source_type = 'message'` joined
 * via `LEFT JOIN messages ON messages.id = wc.source_id AND messages.org_id = orgId`:
 * - If the message exists in `orgId`, require its actual `space_id` to be
 *   readable (and if `wc.source_space_id` is also set, require it readable too).
 * - If no message with `wc.source_id` exists in any org (e.g. purged or
 *   synthetic fixture ID), require `wc.source_space_id` to be readable.
 * - If `wc.source_id` belongs to a different org, fail closed (FALSE).
 */
export function visibleMessageCitationPredicateSql(
  userId: string,
  orgId: string,
  citationSourceIdCol: SQLWrapper,
  citationSourceSpaceIdCol: SQLWrapper,
  orgMsgIdCol: SQLWrapper,
  orgMsgSpaceIdCol: SQLWrapper,
): SQL {
  const readableSpaces = readableSpaceIdsSubquerySql(userId, orgId);
  return sql`(
    (
      ${orgMsgIdCol} IS NOT NULL
      AND ${orgMsgSpaceIdCol} IN (${readableSpaces})
      AND (${citationSourceSpaceIdCol} IS NULL OR ${citationSourceSpaceIdCol} IN (${readableSpaces}))
    )
    OR (
      ${orgMsgIdCol} IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM "messages" wc_msg_any
        WHERE wc_msg_any."id" = ${citationSourceIdCol}
      )
      AND ${citationSourceSpaceIdCol} IN (${readableSpaces})
    )
  )`;
}

/**
 * Single `LEFT JOIN LATERAL` subquery fetching BOTH `source_message_id` and
 * `source_space_id` from the latest viewer-readable message citation on
 * `wiki_pages` (scanning `wiki_citations` once per page instead of twice).
 */
export function latestVisibleMessageCitationSubquery(userId: string, orgId: string) {
  return db
    .select({
      source_message_id: sql<string | null>`${wikiCitations.source_id}`.as('source_message_id'),
      source_space_id: sql<string | null>`COALESCE(${wikiCitations.source_space_id}, ${messages.space_id})`.as('source_space_id'),
    })
    .from(wikiCitations)
    .leftJoin(messages, and(
      eq(wikiCitations.source_id, messages.id),
      eq(messages.org_id, orgId),
    ))
    .where(and(
      eq(wikiCitations.page_id, wikiPages.id),
      eq(wikiCitations.source_type, 'message'),
      or(eq(wikiCitations.org_id, orgId), sql`${wikiCitations.org_id} IS NULL`),
      visibleMessageCitationPredicateSql(
        userId,
        orgId,
        wikiCitations.source_id,
        wikiCitations.source_space_id,
        messages.id,
        messages.space_id,
      ),
    ))
    .orderBy(desc(wikiCitations.created_at))
    .limit(1)
    .as('latest_visible_citation');
}

/**
 * Count of citations on `wiki_pages` visible to `userId` (excluding message
 * citations whose space fails D-003 or whose message belongs to another org).
 */
export function visibleWikiCitationCountSql(userId: string, orgId: string): SQL<number> {
  return sql<number>`(
    SELECT count(*)::int
    FROM wiki_citations wc
    LEFT JOIN messages wc_msg
      ON wc_msg.id = wc.source_id
     AND wc.source_type = 'message'
     AND wc_msg.org_id = ${orgId}
    WHERE wc.page_id = ${wikiPages.id}
      AND (wc.org_id = ${orgId} OR wc.org_id IS NULL)
      AND (
        wc.source_type != 'message'
        OR ${visibleMessageCitationPredicateSql(
          userId,
          orgId,
          sql`wc.source_id`,
          sql`wc.source_space_id`,
          sql`wc_msg.id`,
          sql`wc_msg.space_id`,
        )}
      )
  )`;
}

/**
 * Batch-resolve which candidate space IDs in `orgId` are readable by `userId`
 * under D-003 (space member, or active non-guest org member on an unarchived
 * public space). Used for post-retrieval defense-in-depth checks.
 */
export async function loadReadableSpaceIdSet(
  orgId: string,
  userId: string,
  candidateSpaceIds: Iterable<string | null | undefined>,
): Promise<Set<string>> {
  const unique = Array.from(new Set(
    Array.from(candidateSpaceIds).filter((id): id is string => typeof id === 'string' && id.length > 0),
  ));
  if (unique.length === 0) return new Set();

  const rows = await db
    .select({ id: spaces.id })
    .from(spaces)
    .where(and(
      eq(spaces.org_id, orgId),
      inArray(spaces.id, unique),
      or(
        sql`EXISTS (
          SELECT 1 FROM ${spaceMembers} sm
          WHERE sm."space_id" = ${spaces.id}
            AND sm."user_id" = ${userId}
        )`,
        unjoinedPublicSpaceReadableSql(userId),
      ),
    ));

  return new Set(rows.map((r) => r.id));
}

/**
 * Batch-resolve which candidate message IDs in `orgId` belong to a space
 * readable by `userId` under D-003. Missing or cross-org IDs fail closed.
 */
export async function loadReadableMessageIdSet(
  orgId: string,
  userId: string,
  candidateMessageIds: Iterable<string | null | undefined>,
): Promise<Set<string>> {
  const unique = Array.from(new Set(
    Array.from(candidateMessageIds).filter((id): id is string => typeof id === 'string' && id.length > 0),
  ));
  if (unique.length === 0) return new Set();

  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(
      eq(messages.org_id, orgId),
      inArray(messages.id, unique),
      readableSpaceSql(userId, messages.space_id, messages.org_id),
    ));

  return new Set(rows.map((r) => r.id));
}

const LOG_MESSAGE_KEYS = ['source_message_id', 'origin_message_id', 'message_id'] as const;
const LOG_SPACE_KEYS = ['space_id', 'source_space_id', 'origin_space_id'] as const;

/**
 * What a guest reads of an entry: the page's own title and fields, the guarded
 * places, and the notes of the nightly check about pages they read. Never the
 * text a person or an agent put into it (a suggestion, its reason, added text).
 */
const GUEST_LOG_KEYS = new Set<string>([
  ...LOG_MESSAGE_KEYS, ...LOG_SPACE_KEYS, 'space_name', 'source_space_name', 'origin_space_name',
  'title', 'type', 'scope', 'version', 'previous_version', 'changed_fields', 'updated_fields',
  'issue', 'message', 'page_a', 'page_b', 'description',
]);

export function guestWikiOpsLogDetails<T extends { details: unknown }>(rows: T[]): T[] {
  return rows.map((row) => {
    if (!row.details || typeof row.details !== 'object' || Array.isArray(row.details)) return { ...row, details: null };
    const kept = Object.entries(row.details).filter(([key]) => GUEST_LOG_KEYS.has(key));
    return { ...row, details: kept.length > 0 ? Object.fromEntries(kept) : null };
  });
}

/**
 * Redact unreadable message/space provenance fields inside `wiki_ops_log.details`
 * under D-003 before returning log/contradiction/doctor rows to `userId`.
 */
export async function sanitizeWikiOpsLogDetails<T extends { details: unknown }>(
  orgId: string,
  userId: string,
  rows: T[],
): Promise<T[]> {
  if (rows.length === 0) return rows;

  const candidateMessageIds: string[] = [];
  const candidateSpaceIds: string[] = [];
  for (const row of rows) {
    if (!row.details || typeof row.details !== 'object' || Array.isArray(row.details)) continue;
    const details = row.details as Record<string, unknown>;
    for (const key of LOG_MESSAGE_KEYS) {
      if (typeof details[key] === 'string' && details[key].length > 0) {
        candidateMessageIds.push(details[key] as string);
      }
    }
    for (const key of LOG_SPACE_KEYS) {
      if (typeof details[key] === 'string' && details[key].length > 0) {
        candidateSpaceIds.push(details[key] as string);
      }
    }
  }

  const [readableMessages, readableSpaces] = await Promise.all([
    loadReadableMessageIdSet(orgId, userId, candidateMessageIds),
    loadReadableSpaceIdSet(orgId, userId, candidateSpaceIds),
  ]);

  const isReadableSpace = (value: unknown): boolean =>
    typeof value === 'string' && value.length > 0 && readableSpaces.has(value);

  return rows.map((row) => {
    if (!row.details || typeof row.details !== 'object' || Array.isArray(row.details)) {
      return row;
    }
    const details = row.details as Record<string, unknown>;
    let changed = false;
    const next: Record<string, unknown> = { ...details };

    for (const key of LOG_MESSAGE_KEYS) {
      const value = next[key];
      if (typeof value === 'string' && value.length > 0 && !readableMessages.has(value)) {
        next[key] = null;
        changed = true;
      }
    }

    const rawSpaceId = details.space_id;
    const rawSourceSpaceId = details.source_space_id;
    const rawOriginSpaceId = details.origin_space_id;

    for (const key of LOG_SPACE_KEYS) {
      const value = next[key];
      if (typeof value === 'string' && value.length > 0 && !readableSpaces.has(value)) {
        next[key] = null;
        changed = true;
      }
    }

    // Guard each room name strictly against its own corresponding space ID.
    if (typeof next.origin_space_name === 'string' && next.origin_space_name.length > 0) {
      if (!isReadableSpace(rawOriginSpaceId)) {
        next.origin_space_name = null;
        changed = true;
      }
    }
    if (typeof next.source_space_name === 'string' && next.source_space_name.length > 0) {
      if (!isReadableSpace(rawSourceSpaceId)) {
        next.source_space_name = null;
        changed = true;
      }
    }
    if (typeof next.space_name === 'string' && next.space_name.length > 0) {
      const spaceNameAllowed = typeof rawSpaceId === 'string' && rawSpaceId.length > 0
        ? isReadableSpace(rawSpaceId)
        : isReadableSpace(rawSourceSpaceId);
      if (!spaceNameAllowed) {
        next.space_name = null;
        changed = true;
      }
    }

    return changed ? { ...row, details: next } : row;
  });
}
