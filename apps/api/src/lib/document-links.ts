// Internal document links (`[[` / `/d/<id>` TipTap link marks) for backlinks.
//
// Unlike `@` native mentions (which stay behind DEFT_NATIVE_MENTIONS_ENABLED
// and never run while that flag is off), standard document hyperlinks
// (`type: 'link'`, `href: '/d/<id>'`) are plain content links that send no
// notifications and touch no mention tables. This module finds visible
// documents in the caller's workspace that link to a given document so
// GET /api/documents/:id/mentioned-in (and the "Mentioned in N places" pill)
// reflects `[[` links immediately, strictly scoped by visibleDocumentCondition
// and returning titles + links only (never source text).
import { and, asc, desc, ne, sql } from 'drizzle-orm';
import { documents } from '@deft/db/documents';
import { db } from './db.js';
import { visibleDocumentCondition } from './document-access.js';

export type DocumentBacklink = {
  source_kind: 'document';
  source_id: string;
  title: string;
  link: string;
  at: string;
};

export type DocumentBacklinkCursor = {
  /** Exact Postgres timestamptz text (microsecond-preserving). */
  updatedAtRaw: string;
  id: string;
};

export type DocumentBacklinkCandidate = {
  id: string;
  title: string;
  updated_at: Date | string;
  updated_at_raw: string;
  content_json: unknown;
};

const MAX_BACKLINKS = 100;
const CANDIDATE_BATCH_SIZE = 100;

/** Escapes LIKE wildcards (`\`, `%`, `_`) for a `LIKE ... ESCAPE '\'` pattern. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

/**
 * Extracts the target document id from an internal `/d/<id>` href, or null for
 * external URLs, protocol-relative URLs, or other paths.
 */
export function parseInternalDocumentHref(href: unknown): string | null {
  if (typeof href !== 'string') return null;
  const trimmed = href.trim();
  if (!trimmed.startsWith('/d/') || trimmed.startsWith('//')) return null;
  const rest = trimmed.slice(3);
  const segmentEnd = rest.search(/[/?#]/);
  const rawSegment = segmentEnd === -1 ? rest : rest.slice(0, segmentEnd);
  if (!rawSegment) return null;
  if (segmentEnd !== -1 && rest[segmentEnd] === '/') {
    const afterSlash = rest.slice(segmentEnd + 1);
    // Reject deeper paths like /d/<id>/other; allow only trailing / or /?query or /#hash.
    if (afterSlash && !afterSlash.startsWith('?') && !afterSlash.startsWith('#')) return null;
  }
  try {
    const decoded = decodeURIComponent(rawSegment);
    return decoded.length > 0 && !decoded.includes('/') ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * Walks a TipTap JSON document iteratively and returns every unique target
 * document id referenced by a `link` mark with an internal `/d/<id>` href.
 * Plain text that merely looks like `/d/<id>` never matches.
 */
export function extractDocumentLinkIds(json: unknown): string[] {
  if (!json || typeof json !== 'object') return [];
  const found = new Set<string>();
  const stack: unknown[] = [json];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
    const { type, marks, content } = node as {
      type?: unknown;
      marks?: unknown;
      content?: unknown;
    };
    if (type === 'text' && Array.isArray(marks)) {
      for (const mark of marks) {
        if (!mark || typeof mark !== 'object') continue;
        const { type: markType, attrs } = mark as { type?: unknown; attrs?: { href?: unknown } };
        if (markType !== 'link') continue;
        const targetId = parseInternalDocumentHref(attrs?.href);
        if (targetId) found.add(targetId);
      }
    }
    if (Array.isArray(content)) {
      for (let i = content.length - 1; i >= 0; i--) stack.push(content[i]);
    }
  }
  return [...found];
}

/** True when the TipTap JSON document contains at least one `link` mark to `targetDocumentId`. */
export function documentLinksTo(json: unknown, targetDocumentId: string): boolean {
  if (!targetDocumentId) return false;
  return extractDocumentLinkIds(json).includes(targetDocumentId);
}

/**
 * Pages through keyset-ordered candidate batches until `limit` genuine
 * backlinks are collected or candidates are exhausted, ensuring newer plain-text
 * or external-URL substring matches can never hide older genuine backlinks.
 */
export async function collectDocumentBacklinks(input: {
  targetDocumentId: string;
  limit?: number;
  batchSize?: number;
  fetchBatch: (cursor: DocumentBacklinkCursor | null, batchSize: number) => Promise<DocumentBacklinkCandidate[]>;
}): Promise<DocumentBacklink[]> {
  const limit = input.limit ?? MAX_BACKLINKS;
  const batchSize = input.batchSize ?? CANDIDATE_BATCH_SIZE;
  const out: DocumentBacklink[] = [];
  let cursor: DocumentBacklinkCursor | null = null;

  while (out.length < limit) {
    const candidates = await input.fetchBatch(cursor, batchSize);
    if (candidates.length === 0) break;

    for (const row of candidates) {
      if (documentLinksTo(row.content_json, input.targetDocumentId)) {
        out.push({
          source_kind: 'document',
          source_id: row.id,
          title: row.title.trim() || 'Untitled',
          link: `/d/${encodeURIComponent(row.id)}`,
          at: new Date(row.updated_at).toISOString(),
        });
        if (out.length >= limit) break;
      }
    }

    if (candidates.length < batchSize) break;
    const last = candidates[candidates.length - 1]!;
    cursor = { updatedAtRaw: last.updated_at_raw, id: last.id };
  }

  return out;
}

/**
 * Visible documents in `orgId` (excluding `documentId` itself) whose stored
 * `content_json` contains an internal link mark to `/d/<documentId>`.
 * Newest updated first, capped at 100.
 */
export async function documentLinkedIn(
  ctx: { orgId: string; userId: string },
  documentId: string,
): Promise<DocumentBacklink[]> {
  const rawPattern = `%/d/${escapeLike(documentId)}%`;
  const encodedId = encodeURIComponent(documentId);
  const encodedPattern = `%/d/${escapeLike(encodedId)}%`;
  const prefilter = encodedId === documentId
    ? sql`${documents.content_json}::text LIKE ${rawPattern} ESCAPE '\\'`
    : sql`(${documents.content_json}::text LIKE ${rawPattern} ESCAPE '\\' OR ${documents.content_json}::text LIKE ${encodedPattern} ESCAPE '\\')`;

  return collectDocumentBacklinks({
    targetDocumentId: documentId,
    limit: MAX_BACKLINKS,
    batchSize: CANDIDATE_BATCH_SIZE,
    fetchBatch: async (cursor, batchSize) => db
      .select({
        id: documents.id,
        title: documents.title,
        updated_at: documents.updated_at,
        updated_at_raw: sql<string>`${documents.updated_at}::text`,
        content_json: documents.content_json,
      })
      .from(documents)
      .where(and(
        visibleDocumentCondition(ctx.userId, ctx.orgId),
        ne(documents.id, documentId),
        prefilter,
        cursor
          ? sql`(${documents.updated_at} < ${cursor.updatedAtRaw}::timestamptz OR (${documents.updated_at} = ${cursor.updatedAtRaw}::timestamptz AND ${documents.id} > ${cursor.id}))`
          : undefined,
      ))
      .orderBy(desc(documents.updated_at), asc(documents.id))
      .limit(batchSize),
  });
}
