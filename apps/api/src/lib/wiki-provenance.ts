import { and, eq, inArray, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { messages, spaceMembers, spaces, wikiPages } from '@deft/db/schema';
import { db } from './db.js';
import { personVisibleSql, type PeopleViewer } from './people-visibility.js';
import { readableSpaceSql, unjoinedPublicSpaceReadableSql } from './space-visibility.js';

/**
 * Guard a space ID column with D-003 (`readableSpaceSql`): returns the ID only
 * when the viewer can read that space today (space member, or active non-guest
 * org member on an unarchived public space); otherwise NULL.
 *
 * IMPORTANT: never pass `spaces.id` or `spaces.org_id` from an outer `spaces`
 * join as `spaceIdCol` / `orgIdCol` — `readableSpaceSql` selects from the
 * unaliased `"spaces"` table, which would shadow an outer `spaces` reference.
 * Pass columns from `wikiPages`, `messages`, or `wikiCitations` instead.
 */
export function guardedSpaceIdSql(
  userId: string | SQL,
  spaceIdCol: SQLWrapper,
  orgIdCol: SQLWrapper,
): SQL<string | null> {
  return sql<string | null>`CASE
    WHEN ${spaceIdCol} IS NOT NULL AND ${readableSpaceSql(userId, spaceIdCol, orgIdCol)}
    THEN ${spaceIdCol}
    ELSE NULL
  END`;
}

/**
 * Guard a joined room name (`spaces.name`) with D-003 (`readableSpaceSql`).
 * Pass the referencing table's space ID and org ID columns (not `spaces.id` /
 * `spaces.org_id`), and `spaces.name` as `spaceNameCol`.
 */
export function guardedSpaceNameSql(
  userId: string | SQL,
  spaceIdCol: SQLWrapper,
  orgIdCol: SQLWrapper,
  spaceNameCol: SQLWrapper,
): SQL<string | null> {
  return sql<string | null>`CASE
    WHEN ${spaceIdCol} IS NOT NULL AND ${readableSpaceSql(userId, spaceIdCol, orgIdCol)}
    THEN ${spaceNameCol}
    ELSE NULL
  END`;
}

/**
 * Guard `wiki_pages.origin_message_id` with D-003 (`readableSpaceSql`).
 *
 * - If a `messages` row exists in the org for `origin_message_id`, require that
 *   message's `space_id` to be readable (and if `origin_space_id` is also set,
 *   require `origin_space_id` to be readable too).
 * - If no `messages` row exists anywhere for `origin_message_id` (e.g. purged
 *   or synthetic fixture ID), fail closed unless `COALESCE(origin_space_id, space_id)`
 *   is non-null and readable.
 * - Otherwise return NULL.
 */
export function guardedOriginMessageIdSql(
  userId: string | SQL,
  originMessageIdCol: SQLWrapper,
  originSpaceIdCol: SQLWrapper,
  spaceIdCol: SQLWrapper,
  orgIdCol: SQLWrapper,
): SQL<string | null> {
  const fallbackSpaceCol = sql`COALESCE(${originSpaceIdCol}, ${spaceIdCol})`;
  return sql<string | null>`CASE
    WHEN ${originMessageIdCol} IS NULL THEN NULL
    WHEN EXISTS (
      SELECT 1 FROM "messages" origin_msg
      WHERE origin_msg."id" = ${originMessageIdCol}
        AND origin_msg."org_id" = ${orgIdCol}
        AND ${readableSpaceSql(userId, sql`origin_msg."space_id"`, sql`origin_msg."org_id"`)}
    ) AND (
      ${originSpaceIdCol} IS NULL
      OR ${readableSpaceSql(userId, originSpaceIdCol, orgIdCol)}
    ) THEN ${originMessageIdCol}
    WHEN NOT EXISTS (
      SELECT 1 FROM "messages" origin_msg_any
      WHERE origin_msg_any."id" = ${originMessageIdCol}
    ) AND ${fallbackSpaceCol} IS NOT NULL
      AND ${readableSpaceSql(userId, fallbackSpaceCol, orgIdCol)}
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
 * Latest message citation's `source_id` on `wiki_pages`, filtered to citations
 * whose space passes D-003 (`readableSpaceSql`).
 */
export function visibleSourceMessageIdSql(userId: string, orgId: string): SQL<string | null> {
  return sql<string | null>`(
    SELECT wc.source_id
    FROM wiki_citations wc
    LEFT JOIN messages wc_msg
      ON wc_msg.id = wc.source_id
     AND wc_msg.org_id = ${orgId}
    WHERE wc.page_id = ${wikiPages.id}
      AND wc.source_type = 'message'
      AND (wc.org_id = ${orgId} OR wc.org_id IS NULL)
      AND COALESCE(wc.source_space_id, wc_msg.space_id) IS NOT NULL
      AND ${readableSpaceSql(userId, sql`COALESCE(wc.source_space_id, wc_msg.space_id)`, sql`${orgId}`)}
      AND (wc_msg.space_id IS NULL OR ${readableSpaceSql(userId, sql`wc_msg.space_id`, sql`${orgId}`)})
    ORDER BY wc.created_at DESC
    LIMIT 1
  )`;
}

/**
 * Latest message citation's space ID on `wiki_pages`, filtered to citations
 * whose space passes D-003 (`readableSpaceSql`).
 */
export function visibleSourceSpaceIdSql(userId: string, orgId: string): SQL<string | null> {
  return sql<string | null>`(
    SELECT COALESCE(wc.source_space_id, wc_msg.space_id)
    FROM wiki_citations wc
    LEFT JOIN messages wc_msg
      ON wc_msg.id = wc.source_id
     AND wc_msg.org_id = ${orgId}
    WHERE wc.page_id = ${wikiPages.id}
      AND wc.source_type = 'message'
      AND (wc.org_id = ${orgId} OR wc.org_id IS NULL)
      AND COALESCE(wc.source_space_id, wc_msg.space_id) IS NOT NULL
      AND ${readableSpaceSql(userId, sql`COALESCE(wc.source_space_id, wc_msg.space_id)`, sql`${orgId}`)}
      AND (wc_msg.space_id IS NULL OR ${readableSpaceSql(userId, sql`wc_msg.space_id`, sql`${orgId}`)})
    ORDER BY wc.created_at DESC
    LIMIT 1
  )`;
}

/**
 * Count of citations on `wiki_pages` visible to `userId` (excluding message
 * citations whose space fails D-003).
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
        OR (
          COALESCE(wc.source_space_id, wc_msg.space_id) IS NOT NULL
          AND ${readableSpaceSql(userId, sql`COALESCE(wc.source_space_id, wc_msg.space_id)`, sql`${orgId}`)}
          AND (wc_msg.space_id IS NULL OR ${readableSpaceSql(userId, sql`wc_msg.space_id`, sql`${orgId}`)})
        )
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
