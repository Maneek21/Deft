import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, desc, gte, sql, or, ilike, inArray, getTableColumns, isNull, isNotNull } from 'drizzle-orm';
import { isKnowledgePageTooLong, KNOWLEDGE_PAGE_TOO_LONG_ERROR, nativeMentionIdsAmong } from '@deft/shared';
import { escapeCsvField, neutralizeCsvCell } from '@deft/sheet-schema';
import { alias } from 'drizzle-orm/pg-core';
import type { CoreDatabaseTransaction } from '../lib/database-transaction.js';
import { db } from '../lib/db.js';
import { nativeCreate, nativeCreateKey, NativeCreateError } from '../lib/native-create.js';
import { emitKnowledgeChange } from '../lib/knowledge-events.js';
import { enqueue, QUEUE_NAMES } from '../lib/queues.js';
import { wikiPages, wikiLinks, wikiCitations, wikiOpsLog, wikiPageVersions, spaces, messages, users } from '@deft/db/schema';
import { canReadSpace, requireSpaceMembership } from '../lib/space-membership.js';
import { decisionState, lowConfidencePageSql, wikiWeightSql } from '../lib/wiki-low-confidence.js';
import { firstReadableWikiVersionSql, sinceWikiReadersChangedSql, visibleWikiPageCondition, wikiCitationSinceReadersSql, wikiPageRelevantToSpaceCondition } from '../lib/wiki-visibility.js';
import { peopleViewer } from '../lib/people-visibility.js';
import { visibleLiveMemberForOrg } from '../lib/member-visibility.js';
import {
  guardedOriginMessageIdSql,
  guardedPersonFieldSql,
  guardedSpaceIdSql,
  guardedSpaceNameSql,
  loadReadableSpaceIdSet,
  readableSpaceIdsSubquerySql,
  guestWikiOpsLogDetails,
  sanitizeWikiOpsLogDetails,
  visibleMessageCitationPredicateSql,
  visibleWikiCitationCountSql,
} from '../lib/wiki-provenance.js';
import { escapeSearchLike } from '../lib/search-like.js';
import { retrieveContext } from '../lib/retrieve-context.js';
import { llm } from '../lib/llm.js';
import { getOrgAIConfig, hasUsableReasonProvider } from '../lib/org-ai-config.js';
import { toPlainText } from '../lib/plain-text.js';
import { buildKnowledgeAnswerContext } from '../lib/knowledge-answer-context.js';
import { decorateEmailKnowledgeCitations } from '../lib/email-knowledge-citations.js';
import {getAppIntegrationCaptureRuntime} from '../lib/app-integration-capture-service.js';
import {resourceSyncWebAuthority} from '../lib/app-resource-sync-web-authority.js';
import { GUEST_ORG_MEMORY_CODE, GUEST_ORG_MEMORY_ERROR, canWriteMemoryScope } from '../lib/guest-org-memory.js';
import { enqueueSavedNativeMentionPublication } from '../lib/native-mentions.js';
import { newWikiPageNotices, queueNewWikiPageNotices, writeWikiNotices } from '../lib/wiki-notices.js';
import { changedParts } from '@deft/shared/knowledge-changes';
import { buildWikiGraphEdges, type WikiGraphNodeFacts } from '../lib/wiki-graph-edges.js';

export const wikiRoutes = new Hono();

/** A whole page for an answer, without the text before the last save: that one is in the history, for those who may read it. */
const { previous_content: _previousContent, ...pageColumns } = getTableColumns(wikiPages);
/** The same for the export file, without the embedding: search makes it from the text, and nothing reads it from the file. */
const { embedding: _embedding, ...exportColumns } = pageColumns;

const RESERVED_WIKI_SLUGS = new Set([
  'graph',
  'log',
  'stats',
  'contradictions',
  'export',
  'doctor',
  'ask',
  'by-id',
]);

// Helper: generate slug from title
function slugify(title: string): string {
  const base = title.toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  if (!base) return 'page';
  if (RESERVED_WIKI_SLUGS.has(base)) return `${base}-page`;
  return base;
}

function visibleWikiOpsLogCondition(userId: string, orgId: string) {
  // The readable pages are found once for the whole query: the log has many entries for each page.
  const readable = (column: 'id' | 'slug') => sql`(SELECT ${wikiPages[column]} FROM ${wikiPages}
    WHERE ${wikiPages.org_id} = ${orgId} AND ${wikiPages.is_deleted} = false AND ${visibleWikiPageCondition(userId, orgId)})`;
  const primaryVisible = sql`(${wikiOpsLog.page_id} IS NULL OR ${wikiOpsLog.page_id} IN ${readable('id')})`;
  const detailsPageIdExpr = (key: 'page_a' | 'page_b') => sql`CASE
    WHEN jsonb_typeof(${wikiOpsLog.details}) = 'object'
      AND jsonb_typeof(${wikiOpsLog.details}->${key}) = 'object'
    THEN ${wikiOpsLog.details}->${key}->>'id'
    ELSE NULL
  END`;
  const detailsPageSlugExpr = (key: 'page_a' | 'page_b') => sql`CASE
    WHEN jsonb_typeof(${wikiOpsLog.details}) = 'object'
      AND jsonb_typeof(${wikiOpsLog.details}->${key}) = 'object'
    THEN ${wikiOpsLog.details}->${key}->>'slug'
    WHEN jsonb_typeof(${wikiOpsLog.details}) = 'object'
      AND jsonb_typeof(${wikiOpsLog.details}->${key}) = 'string'
    THEN ${wikiOpsLog.details}->>${key}
    ELSE NULL
  END`;
  const refPageVisible = (key: 'page_a' | 'page_b') => {
    const idExpr = detailsPageIdExpr(key);
    const slugExpr = detailsPageSlugExpr(key);
    return sql`(
      (${idExpr} IS NULL AND ${slugExpr} IS NULL)
      OR (${idExpr} IS NOT NULL AND ${idExpr} IN ${readable('id')})
      OR (${idExpr} IS NULL AND ${slugExpr} IS NOT NULL AND ${slugExpr} IN ${readable('slug')})
    )`;
  };
  return and(
    primaryVisible,
    refPageVisible('page_a'),
    refPageVisible('page_b'),
    sinceWikiReadersChangedSql(
      orgId,
      wikiOpsLog.created_at,
      [wikiOpsLog.page_id, detailsPageIdExpr('page_a'), detailsPageIdExpr('page_b')],
      [detailsPageSlugExpr('page_a'), detailsPageSlugExpr('page_b')],
    ),
  );
}

function visibleWikiCitationCondition(userId: string, orgId: string, pageId: string) {
  return and(
    wikiCitationSinceReadersSql(orgId, pageId),
    or(eq(wikiCitations.org_id, orgId), sql`${wikiCitations.org_id} IS NULL`),
    or(
      sql`${wikiCitations.source_type} != 'message'`,
      visibleMessageCitationPredicateSql(
        userId,
        orgId,
        wikiCitations.source_id,
        wikiCitations.source_space_id,
        messages.id,
        messages.space_id,
      ),
    ),
  );
}

function compactSourceText(value: string | null | undefined, max = 900) {
  return toPlainText(value).slice(0, max);
}

function askKnowledgeFallback(query: string, sourceCount: number, providerReady: boolean) {
  if (sourceCount === 0) {
    return `I could not find matching knowledge for "${query}" yet. Try a broader term, or save the relevant decision/resource into Knowledge first.`;
  }
  if (!providerReady) {
    return 'A reasoning provider is not configured, so I can only return the most relevant knowledge sources right now.';
  }
  return 'I found relevant knowledge sources, but the reasoning call failed. Review the sources below and try again.';
}

// GET /api/wiki — list/search wiki pages
wikiRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');
    const query = c.req.query('q')?.trim();
    const typeFilter = c.req.query('type');
    const scopeFilter = c.req.query('scope');
    const page = Math.max(1, parseInt(c.req.query('page') || '1'));
    const limit = Math.min(parseInt(c.req.query('limit') || '50'), 100);
    const offset = (page - 1) * limit;

    const baseConditions: any[] = [
      eq(wikiPages.org_id, user.org_id),
      eq(wikiPages.is_deleted, false),
      visibleWikiPageCondition(user.id),
    ];

    if (typeFilter && ['concept', 'entity', 'decision', 'resource', 'procedure', 'preference', 'fact'].includes(typeFilter)) {
      baseConditions.push(eq(wikiPages.type, typeFilter as any));
    }

    if (scopeFilter && ['org', 'space', 'user'].includes(scopeFilter)) {
      baseConditions.push(eq(wikiPages.scope, scopeFilter as any));
    }

    const ftsCondition = query
      ? sql`search_vector @@ websearch_to_tsquery('english', ${query})`
      : null;
    // The typed text matches itself: `%`, `_` and `\` are not wildcards here.
    const fallbackPattern = query ? `%${escapeSearchLike(query)}%` : null;
    const fallbackSlugPattern = query ? `%${escapeSearchLike(query.toLowerCase().replace(/\s+/g, '-'))}%` : null;
    const fallbackCondition = query && fallbackPattern && fallbackSlugPattern
      ? or(
          ilike(wikiPages.title, fallbackPattern),
          ilike(wikiPages.summary, fallbackPattern),
          ilike(wikiPages.content, fallbackPattern),
          ilike(wikiPages.slug, fallbackSlugPattern),
        )
      : null;

    const viewer = await peopleViewer(user.org_id, user.id);

    const fetchPageBatch = async (conditions: any[], useFullText: boolean, countMatches = false) => db.select({
      id: wikiPages.id,
      type: wikiPages.type,
      scope: wikiPages.scope,
      title: wikiPages.title,
      slug: wikiPages.slug,
      summary: wikiPages.summary,
      metadata: wikiPages.metadata,
      confidence: wikiPages.confidence,
      tags: wikiPages.tags,
      version: wikiPages.version,
      space_id: guardedSpaceIdSql(user.id, wikiPages.space_id, user.org_id),
      origin_space_id: guardedSpaceIdSql(user.id, wikiPages.origin_space_id, user.org_id),
      origin_message_id: guardedOriginMessageIdSql(
        user.id,
        wikiPages.origin_message_id,
        wikiPages.origin_space_id,
        wikiPages.space_id,
        user.org_id,
      ),
      origin_user_id: guardedPersonFieldSql(viewer, wikiPages.origin_user_id),
      created_via: wikiPages.created_via,
      created_at: wikiPages.created_at,
      updated_at: wikiPages.updated_at,
      // The fallback reads the text of every page, so its count comes with the rows instead of from a second read.
      ...(countMatches ? { match_count: sql<number>`(count(*) OVER ())::int` } : {}),
      ...(useFullText && query ? { rank: sql<number>`ts_rank(search_vector, websearch_to_tsquery('english', ${query}))` } : {}),
    })
      .from(wikiPages)
      .where(and(...conditions))
      .orderBy(
        ...(useFullText && query
          ? [sql`ts_rank(search_vector, websearch_to_tsquery('english', ${query})) DESC`, desc(wikiWeightSql)]
          : [desc(wikiWeightSql), desc(wikiPages.updated_at)]),
        // One order for pages that are otherwise equal, or a list read page by page can leave one out.
        desc(wikiPages.id),
      )
      .limit(limit)
      .offset(offset);

    let conditions = ftsCondition ? [...baseConditions, ftsCondition] : baseConditions;
    let pages = await fetchPageBatch(conditions, !!ftsCondition);
    let searchMode = ftsCondition ? 'full_text' : 'list';
    let matchCount: number | undefined;

    if (query && pages.length === 0 && fallbackCondition) {
      conditions = [...baseConditions, fallbackCondition];
      const counted = await fetchPageBatch(conditions, false, true);
      // Without a row there is no count: nothing matches, or the page asked for is empty and the matches are counted below.
      if (counted.length > 0 || (offset === 0 && limit > 0)) matchCount = counted[0]?.match_count ?? 0;
      pages = counted.map(({ match_count: _matchCount, ...row }) => row);
      searchMode = 'fallback';
    }

    // Get visible link counts for each page (both ends of each link must be visible and not deleted)
    const pageIds = pages.map(p => p.id);
    const linkCounts: Record<string, number> = {};
    if (pageIds.length > 0) {
      const candidateLinks = await db.select({
        source_page_id: wikiLinks.source_page_id,
        target_page_id: wikiLinks.target_page_id,
      }).from(wikiLinks)
        .where(and(
          eq(wikiLinks.org_id, user.org_id),
          or(
            inArray(wikiLinks.source_page_id, pageIds),
            inArray(wikiLinks.target_page_id, pageIds),
          ),
        ));

      const pageIdSet = new Set(pageIds);
      const otherIds = Array.from(new Set(
        candidateLinks
          .flatMap((row) => [row.source_page_id, row.target_page_id])
          .filter((id) => !pageIdSet.has(id)),
      ));
      const visibleIds = new Set(pageIds);
      if (otherIds.length > 0) {
        const visibleOthers = await db.select({ id: wikiPages.id })
          .from(wikiPages)
          .where(and(
            inArray(wikiPages.id, otherIds),
            eq(wikiPages.org_id, user.org_id),
            eq(wikiPages.is_deleted, false),
            visibleWikiPageCondition(user.id),
          ));
        for (const row of visibleOthers) {
          visibleIds.add(row.id);
        }
      }

      for (const row of candidateLinks) {
        if (!visibleIds.has(row.source_page_id) || !visibleIds.has(row.target_page_id)) continue;
        if (pageIdSet.has(row.source_page_id)) {
          linkCounts[row.source_page_id] = (linkCounts[row.source_page_id] || 0) + 1;
        }
        if (pageIdSet.has(row.target_page_id)) {
          linkCounts[row.target_page_id] = (linkCounts[row.target_page_id] || 0) + 1;
        }
      }
    }

    if (matchCount === undefined) {
      const [countResult] = await db.select({ count: sql<number>`count(*)` })
        .from(wikiPages)
        .where(and(...conditions));
      matchCount = Number(countResult?.count || 0);
    }

    return c.json({
      pages: pages.map(p => ({ ...p, link_count: linkCounts[p.id] || 0 })),
      total: matchCount,
      page,
      limit,
      search_mode: searchMode,
    });
  } catch (err) {
    console.error('Failed to fetch wiki pages:');
    return c.json({ error: 'Failed to fetch wiki pages', code: 'INTERNAL_ERROR' }, 500);
  }
});

/**
 * The map's lines between the drawn pages (lib/wiki-graph-edges.ts holds the rules). Each fact is read only for these
 * pages and only as the viewer may see it, so a source they cannot open gives no line and no name:
 * - link: stored wiki_links rows with both ends drawn (both pages are already visible). Their `context` is not sent.
 * - mention: wiki-page mentions in the drawn pages' own text that point at another drawn page.
 * - same_message: the origin message as guardedOriginMessageIdSql gives it, and only while that message is live (not
 *   deleted, not purged), in this org and in a channel the viewer can read. A reply joins its thread only when the
 *   thread's first message is live too, in the same org and channel; a reply whose root is gone gives no line.
 * - same_source: message citations that pass visibleMessageCitationPredicateSql (the rule behind
 *   visibleWikiCitationCountSql), of a live message in this org. A cited reply counts only while its thread's first
 *   message is live too, in the same org and channel (the same rule as same_message). Other kinds of source (email,
 *   apps, tasks) give no line: they are not checked here.
 * A channel is named only when guardedSpaceNameSql allows it and it is not a direct message or an agent chat.
 * Also returns the pages whose origin message passed those checks: the route sends a node's origin_message_id only for
 * them, so a deleted message's id never reaches the map.
 */
async function wikiGraphEdges(
  userId: string,
  orgId: string,
  nodes: Array<{ id: string; origin_message_id: string | null; tags: string[] | null }>,
) {
  if (nodes.length === 0) return { edges: [], liveOrigins: new Set<string>() };
  const nodeIds = nodes.map((n) => n.id);
  const drawn = new Set(nodeIds);
  const originIds = [...new Set(nodes.map((n) => n.origin_message_id).filter((id): id is string => Boolean(id)))];
  const namedPlace = (name: string | null, type: string | null) => (name && type !== 'dm' && type !== 'group_dm' && type !== 'agent_conversation' ? name : null);
  const threadRoot = alias(messages, 'graph_thread_root');
  type OriginRow = { id: string; parent_id: string | null; root_id: string | null; place: string | null; place_type: string | null };
  const loadOrigins = async (): Promise<OriginRow[]> => (originIds.length === 0 ? [] : db.select({
    id: messages.id,
    parent_id: messages.parent_id,
    root_id: threadRoot.id,
    place: guardedSpaceNameSql(userId, messages.space_id, orgId, spaces.name),
    place_type: spaces.type,
  })
    .from(messages)
    .leftJoin(threadRoot, and(
      eq(threadRoot.id, messages.parent_id),
      eq(threadRoot.org_id, orgId),
      eq(threadRoot.space_id, messages.space_id),
      eq(threadRoot.is_deleted, false),
    ))
    .leftJoin(spaces, and(eq(spaces.id, messages.space_id), eq(spaces.org_id, orgId)))
    .where(and(
      eq(messages.org_id, orgId),
      inArray(messages.id, originIds),
      eq(messages.is_deleted, false),
      sql`${messages.space_id} IN (${readableSpaceIdsSubquerySql(userId, orgId)})`,
    )));

  // A cited message counts only while it is live, in this org, and the citation passes the visibility rule. A cited
  // reply counts only while its thread's first message is live, in the same org and channel.
  const citedMessage = and(eq(messages.id, wikiCitations.source_id), eq(messages.org_id, orgId));
  const citedRoot = alias(messages, 'graph_cited_root');
  const citedRootLive = and(
    eq(citedRoot.id, messages.parent_id),
    eq(citedRoot.org_id, orgId),
    eq(citedRoot.space_id, messages.space_id),
    eq(citedRoot.is_deleted, false),
  );
  const visibleCitation = and(
    inArray(wikiCitations.page_id, nodeIds),
    eq(wikiCitations.source_type, 'message'),
    or(eq(wikiCitations.org_id, orgId), isNull(wikiCitations.org_id)),
    eq(messages.is_deleted, false),
    or(isNull(messages.parent_id), isNotNull(citedRoot.id)),
    visibleMessageCitationPredicateSql(userId, orgId, wikiCitations.source_id, wikiCitations.source_space_id, messages.id, messages.space_id),
  );
  // Only sources two or more drawn pages cite can make a line, so the bound below never spends rows on the rest.
  const sharedSources = db.select({ id: wikiCitations.source_id })
    .from(wikiCitations)
    .innerJoin(messages, citedMessage)
    .leftJoin(citedRoot, citedRootLive)
    .where(visibleCitation)
    .groupBy(wikiCitations.source_id)
    .having(sql`count(DISTINCT ${wikiCitations.page_id}) >= 2`);

  const [links, texts, origins, citations] = await Promise.all([
    db.select({ source: wikiLinks.source_page_id, target: wikiLinks.target_page_id })
      .from(wikiLinks)
      .where(and(
        eq(wikiLinks.org_id, orgId),
        inArray(wikiLinks.source_page_id, nodeIds),
        inArray(wikiLinks.target_page_id, nodeIds),
      )),
    db.select({ id: wikiPages.id, content: wikiPages.content })
      .from(wikiPages)
      .where(and(eq(wikiPages.org_id, orgId), inArray(wikiPages.id, nodeIds), ilike(wikiPages.content, '%wiki_page%'))),
    loadOrigins(),
    db.selectDistinct({
      page_id: wikiCitations.page_id,
      source_id: wikiCitations.source_id,
      place: guardedSpaceNameSql(userId, messages.space_id, orgId, spaces.name),
      place_type: spaces.type,
    })
      .from(wikiCitations)
      .innerJoin(messages, citedMessage)
      .leftJoin(citedRoot, citedRootLive)
      .leftJoin(spaces, and(eq(spaces.id, messages.space_id), eq(spaces.org_id, orgId)))
      .where(and(visibleCitation, inArray(wikiCitations.source_id, sharedSources)))
      .orderBy(wikiCitations.source_id, wikiCitations.page_id)
      .limit(nodeIds.length * 20),
  ]);

  const mentionsOf = new Map<string, string[]>();
  for (const row of texts) mentionsOf.set(row.id, nativeMentionIdsAmong(row.content, 'wiki_page', drawn));
  const originOf = new Map(origins.map((row) => [row.id, row]));
  const sourcesOf = new Map<string, WikiGraphNodeFacts['sources']>();
  for (const row of citations) {
    const source = { key: `message:${row.source_id}`, place: namedPlace(row.place, row.place_type) };
    const held = sourcesOf.get(row.page_id);
    if (held) held.push(source); else sourcesOf.set(row.page_id, [source]);
  }

  const liveOrigins = new Set<string>();
  const edges = buildWikiGraphEdges({
    links,
    nodes: nodes.map((node): WikiGraphNodeFacts => {
      const row = node.origin_message_id ? originOf.get(node.origin_message_id) : undefined;
      // No row: the message is deleted, purged, or not readable. A reply whose root is gone joins nothing.
      const live = Boolean(row && (row.parent_id === null || row.root_id !== null));
      if (live) liveOrigins.add(node.id);
      return {
        id: node.id,
        tags: node.tags ?? [],
        mentions: mentionsOf.get(node.id) ?? [],
        origin: live && row ? { message: row.id, root: row.parent_id ?? row.id, place: namedPlace(row.place, row.place_type) } : null,
        sources: sourcesOf.get(node.id) ?? [],
      };
    }),
  });
  return { edges, liveOrigins };
}

// GET /api/wiki/graph — knowledge graph data (must be before /:slug)
wikiRoutes.get('/graph', async (c) => {
  try {
    const user = c.get('user');
    const mode = c.req.query('mode') === 'space' ? 'space' : 'org';
    const spaceId = c.req.query('space_id') || c.req.query('spaceId') || null;
    const includeOrg = c.req.query('include_org') !== 'false';
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '200'), 25), 500);

    const conditions: any[] = [
      eq(wikiPages.org_id, user.org_id),
      eq(wikiPages.is_deleted, false),
      visibleWikiPageCondition(user.id),
    ];

    let scopeLabel = 'Company';
    if (mode === 'space') {
      if (!spaceId) {
        return c.json({ error: 'space_id is required for space graph mode', code: 'VALIDATION_ERROR' }, 400);
      }
      // Reading: a member of the space, or a member of the workspace (never a
      // guest) reading a public space before joining it. The pages in the
      // graph are still limited by wiki page visibility (above).
      const canRead = await canReadSpace(spaceId, user.id, user.org_id);
      if (!canRead) {
        return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
      }
      const [space] = await db.select({ name: spaces.name })
        .from(spaces)
        .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, user.org_id)))
        .limit(1);
      if (!space) {
        return c.json({ error: 'Space not found', code: 'NOT_FOUND' }, 404);
      }
      scopeLabel = space.name;
      conditions.push(wikiPageRelevantToSpaceCondition(spaceId, user.org_id, includeOrg)!);
    } else {
      conditions.push(eq(wikiPages.scope, 'org'));
    }

    const drawn = await db.select({
      id: wikiPages.id,
      slug: wikiPages.slug,
      title: wikiPages.title,
      type: wikiPages.type,
      scope: wikiPages.scope,
      space_id: guardedSpaceIdSql(user.id, wikiPages.space_id, user.org_id),
      origin_space_id: guardedSpaceIdSql(user.id, wikiPages.origin_space_id, user.org_id),
      origin_message_id: guardedOriginMessageIdSql(
        user.id,
        wikiPages.origin_message_id,
        wikiPages.origin_space_id,
        wikiPages.space_id,
        user.org_id,
      ),
      created_via: wikiPages.created_via,
      confidence: wikiPages.confidence,
      tags: wikiPages.tags,
      origin_space_name: guardedSpaceNameSql(user.id, wikiPages.origin_space_id, user.org_id, spaces.name),
      citation_count: visibleWikiCitationCountSql(user.id, user.org_id),
    })
      .from(wikiPages)
      .leftJoin(spaces, and(
        eq(spaces.id, wikiPages.origin_space_id),
        eq(spaces.org_id, user.org_id),
      ))
      .where(and(...conditions))
      .orderBy(desc(wikiWeightSql))
      .limit(limit);

    // The pages the viewer could see in this scope before the limit ("showing N of M"), read beside the lines.
    const [[counted], { edges, liveOrigins }] = await Promise.all([
      db.select({ count: sql<number>`count(*)::int` }).from(wikiPages).where(and(...conditions)),
      wikiGraphEdges(user.id, user.org_id, drawn),
    ]);
    // A node names its origin message only while that message is live and its thread root too (the line rules above);
    // guardedOriginMessageIdSql alone would still pass a deleted message in a readable channel.
    const nodes = drawn.map((node) => (liveOrigins.has(node.id) ? node : { ...node, origin_message_id: null }));

    return c.json({
      mode,
      space_id: mode === 'space' ? spaceId : null,
      scope_label: scopeLabel,
      include_org: includeOrg,
      nodes,
      edges,
      total: Math.max(Number(counted?.count ?? 0), nodes.length),
    });
  } catch (err) {
    console.error('Failed to fetch wiki graph:');
    return c.json({ error: 'Failed to fetch graph', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/wiki/log — activity log (Karpathy log.md equivalent)
wikiRoutes.get('/log', async (c) => {
  try {
    const user = c.get('user');
    const opFilter = c.req.query('operation');
    const page = Math.max(1, parseInt(c.req.query('page') || '1'));
    const limit = Math.min(parseInt(c.req.query('limit') || '50'), 100);
    const offset = (page - 1) * limit;

    const viewer = await peopleViewer(user.org_id, user.id);
    const conditions: any[] = [
      eq(wikiOpsLog.org_id, user.org_id),
      visibleWikiOpsLogCondition(user.id, user.org_id),
    ];
    if (opFilter) conditions.push(eq(wikiOpsLog.operation, opFilter));

    const rawEntries = await db.select({
      id: wikiOpsLog.id,
      operation: wikiOpsLog.operation,
      page_id: wikiOpsLog.page_id,
      details: wikiOpsLog.details,
      performed_by: viewer.guest
        ? sql<string | null>`CASE
            WHEN ${wikiOpsLog.performed_by} = 'system' THEN 'system'
            ELSE ${guardedPersonFieldSql(viewer, wikiOpsLog.performed_by)}
          END`
        : wikiOpsLog.performed_by,
      // A guest is told the name of an agent of their room only while it works.
      performed_by_name: guardedPersonFieldSql(viewer, wikiOpsLog.performed_by, viewer.guest ? sql`CASE WHEN ${visibleLiveMemberForOrg(user.org_id)} THEN ${users.name} END` : users.name),
      performed_by_kind: guardedPersonFieldSql(viewer, wikiOpsLog.performed_by, users.kind),
      created_at: wikiOpsLog.created_at,
      page_title: wikiPages.title,
      page_slug: wikiPages.slug,
    })
      .from(wikiOpsLog)
      .leftJoin(wikiPages, and(eq(wikiOpsLog.page_id, wikiPages.id), eq(wikiPages.org_id, user.org_id)))
      .leftJoin(users, eq(users.id, wikiOpsLog.performed_by))
      .where(and(...conditions))
      // Entries of one nightly check have the same time; the id keeps them in one order from page to page
      .orderBy(desc(wikiOpsLog.created_at), desc(wikiOpsLog.id))
      .limit(limit)
      .offset(offset);

    const readable = await sanitizeWikiOpsLogDetails(user.org_id, user.id, rawEntries);
    const entries = viewer.guest ? guestWikiOpsLogDetails(readable) : readable;

    const [countResult] = await db.select({ count: sql<number>`count(*)` })
      .from(wikiOpsLog)
      .leftJoin(wikiPages, and(eq(wikiOpsLog.page_id, wikiPages.id), eq(wikiPages.org_id, user.org_id)))
      .where(and(...conditions));

    return c.json({ entries, total: Number(countResult?.count || 0), page, limit });
  } catch (err) {
    console.error('Failed to fetch wiki log:');
    return c.json({ error: 'Failed to fetch log', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/wiki/stats — wiki statistics and health
wikiRoutes.get('/stats', async (c) => {
  try {
    const user = c.get('user');
    const orgId = user.org_id;

    const [totals] = await db.select({ count: sql<number>`count(*)` })
      .from(wikiPages)
      .where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.is_deleted, false), visibleWikiPageCondition(user.id)));

    const byType = await db.select({
      type: wikiPages.type,
      count: sql<number>`count(*)`,
    })
      .from(wikiPages)
      .where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.is_deleted, false), visibleWikiPageCondition(user.id)))
      .groupBy(wikiPages.type);

    const byConfidence = await db.select({
      band: sql<string>`CASE
        WHEN confidence >= 0.8 THEN 'high'
        WHEN confidence >= 0.5 THEN 'medium'
        ELSE 'low'
      END`,
      count: sql<number>`count(*)`,
    })
      .from(wikiPages)
      .where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.is_deleted, false), visibleWikiPageCondition(user.id)))
      .groupBy(sql`CASE WHEN confidence >= 0.8 THEN 'high' WHEN confidence >= 0.5 THEN 'medium' ELSE 'low' END`);

    const [linkCount] = await db.select({ count: sql<number>`count(*)` })
      .from(wikiLinks)
      .where(and(
        eq(wikiLinks.org_id, orgId),
        sql`EXISTS (
          SELECT 1 FROM wiki_pages
          WHERE wiki_pages.id = ${wikiLinks.source_page_id}
            AND wiki_pages.org_id = ${orgId}
            AND wiki_pages.is_deleted = false
            AND ${visibleWikiPageCondition(user.id)}
        )`,
        sql`EXISTS (
          SELECT 1 FROM wiki_pages
          WHERE wiki_pages.id = ${wikiLinks.target_page_id}
            AND wiki_pages.org_id = ${orgId}
            AND wiki_pages.is_deleted = false
            AND ${visibleWikiPageCondition(user.id)}
        )`,
      ));

    // Pages needing review (low confidence)
    const needsReview = await db.select({
      id: wikiPages.id,
      title: wikiPages.title,
      slug: wikiPages.slug,
      confidence: wikiPages.confidence,
      type: wikiPages.type,
    })
      .from(wikiPages)
      .where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.is_deleted, false), visibleWikiPageCondition(user.id), lowConfidencePageSql))
      .orderBy(wikiPages.confidence)
      .limit(10);

    // Recent ops
    const recentOps = await db.select({
      operation: wikiOpsLog.operation,
      count: sql<number>`count(*)`,
    })
      .from(wikiOpsLog)
      .leftJoin(wikiPages, and(eq(wikiOpsLog.page_id, wikiPages.id), eq(wikiPages.org_id, orgId)))
      .where(and(
        eq(wikiOpsLog.org_id, orgId),
        sql`${wikiOpsLog.created_at} > NOW() - INTERVAL '7 days'`,
        visibleWikiOpsLogCondition(user.id, orgId),
      ))
      .groupBy(wikiOpsLog.operation);

    return c.json({
      total: Number(totals?.count || 0),
      by_type: Object.fromEntries(byType.map(r => [r.type, Number(r.count)])),
      by_confidence: Object.fromEntries(byConfidence.map(r => [r.band, Number(r.count)])),
      total_links: Number(linkCount?.count || 0),
      needs_review: needsReview,
      recent_ops: Object.fromEntries(recentOps.map(r => [r.operation, Number(r.count)])),
    });
  } catch (err) {
    console.error('Failed to fetch wiki stats:');
    return c.json({ error: 'Failed to fetch stats', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/wiki/contradictions — unresolved contradictions
wikiRoutes.get('/contradictions', async (c) => {
  try {
    const user = c.get('user');
    const rawEntries = await db.select({
      id: wikiOpsLog.id,
      details: wikiOpsLog.details,
      created_at: wikiOpsLog.created_at,
    })
      .from(wikiOpsLog)
      .leftJoin(wikiPages, and(eq(wikiOpsLog.page_id, wikiPages.id), eq(wikiPages.org_id, user.org_id)))
      .where(and(
        eq(wikiOpsLog.org_id, user.org_id),
        eq(wikiOpsLog.operation, 'contradiction'),
        visibleWikiOpsLogCondition(user.id, user.org_id),
      ))
      .orderBy(desc(wikiOpsLog.created_at))
      .limit(50);

    const entries = await sanitizeWikiOpsLogDetails(user.org_id, user.id, rawEntries);

    return c.json({ contradictions: entries });
  } catch (err) {
    console.error('Failed to fetch contradictions:');
    return c.json({ error: 'Failed to fetch contradictions', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/wiki/export — export wiki pages. The export is the caller's
// private content, so no browser or proxy may keep it (check 14.3).
wikiRoutes.get('/export', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  try {
    const user = c.get('user');
    const format = c.req.query('format') || 'json';

    const viewer = await peopleViewer(user.org_id, user.id);

    const pages = await db.select({
      ...exportColumns,
      space_id: guardedSpaceIdSql(user.id, wikiPages.space_id, user.org_id),
      origin_space_id: guardedSpaceIdSql(user.id, wikiPages.origin_space_id, user.org_id),
      origin_message_id: guardedOriginMessageIdSql(
        user.id,
        wikiPages.origin_message_id,
        wikiPages.origin_space_id,
        wikiPages.space_id,
        user.org_id,
      ),
      origin_user_id: guardedPersonFieldSql(viewer, wikiPages.origin_user_id),
      user_id: guardedPersonFieldSql(viewer, wikiPages.user_id),
    })
      .from(wikiPages)
      .where(and(eq(wikiPages.org_id, user.org_id), eq(wikiPages.is_deleted, false), visibleWikiPageCondition(user.id)))
      .orderBy(desc(wikiWeightSql), desc(wikiPages.updated_at));

    if (format === 'md') {
      const md = pages.map(p =>
        `# ${p.title}\n\n> Type: ${p.type}${decisionState(p).is_reversed ? ' (reversed)' : ''} | Scope: ${p.scope} | Confidence: ${Math.round(p.confidence * 100)}% | v${p.version}\n\n${p.summary ? `*${p.summary}*\n\n` : ''}${p.content}\n\n---\n`
      ).join('\n');
      return new Response(md, {
        headers: { 'Content-Type': 'text/markdown', 'Content-Disposition': 'attachment; filename="wiki-export.md"', 'Cache-Control': 'private, no-store' },
      });
    }

    if (format === 'csv') {
      const csvCell = (value: string | number | null | undefined) =>
        typeof value === 'number' ? String(value) : escapeCsvField(neutralizeCsvCell(value ?? ''));
      const header = 'id,title,type,scope,confidence,version,summary,content,created_at,updated_at\r\n';
      const rows = pages.map((p) => `${[
        p.id,
        p.title,
        p.type,
        p.scope,
        p.confidence,
        p.version,
        p.summary,
        p.content,
        p.created_at?.toISOString?.() || String(p.created_at ?? ''),
        p.updated_at?.toISOString?.() || String(p.updated_at ?? ''),
      ].map(csvCell).join(',')}\r\n`).join('');
      return new Response(header + rows, {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="wiki-export.csv"',
          'Cache-Control': 'private, no-store',
        },
      });
    }

    // Default: JSON
    return c.json({ pages, exported_at: new Date().toISOString(), count: pages.length });
  } catch (err) {
    console.error('Failed to export wiki:');
    return c.json({ error: 'Failed to export', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/wiki/:slug — get single page with links and citations
const askKnowledgeSchema = z.object({
  query: z.string().min(2).max(1000),
  space_id: z.string().nullable().optional(),
  include_org: z.boolean().default(true),
  limit: z.number().int().min(1).max(12).default(6),
});

// GET /api/wiki/doctor - read-only knowledge health checks
wikiRoutes.get('/doctor', async (c) => {
  try {
    const user = c.get('user');
    const visiblePageBase = and(
      eq(wikiPages.org_id, user.org_id),
      eq(wikiPages.is_deleted, false),
      visibleWikiPageCondition(user.id),
    );

    const lowConfidence = await db.select({
      id: wikiPages.id,
      slug: wikiPages.slug,
      title: wikiPages.title,
      type: wikiPages.type,
      scope: wikiPages.scope,
      confidence: wikiPages.confidence,
      updated_at: wikiPages.updated_at,
    })
      .from(wikiPages)
      .where(and(visiblePageBase, lowConfidencePageSql))
      .orderBy(wikiPages.confidence)
      .limit(20);

    const [lowConfidenceCount] = await db.select({ count: sql<number>`count(*)` })
      .from(wikiPages)
      .where(and(visiblePageBase, lowConfidencePageSql));

    const stale = await db.select({
      id: wikiPages.id,
      slug: wikiPages.slug,
      title: wikiPages.title,
      type: wikiPages.type,
      scope: wikiPages.scope,
      confidence: wikiPages.confidence,
      updated_at: wikiPages.updated_at,
    })
      .from(wikiPages)
      .where(and(
        visiblePageBase,
        sql`${wikiPages.updated_at} < NOW() - INTERVAL '90 days'`,
      ))
      .orderBy(wikiPages.updated_at)
      .limit(20);

    const [staleCount] = await db.select({ count: sql<number>`count(*)` })
      .from(wikiPages)
      .where(and(
        visiblePageBase,
        sql`${wikiPages.updated_at} < NOW() - INTERVAL '90 days'`,
      ));

    // Reuse the readable pages for both ends. OFFSET 0 keeps the lookup on each page's own links.
    const readable = db.$with('wiki_pages').as(db.select({
      id: wikiPages.id,
      slug: wikiPages.slug,
      title: wikiPages.title,
      type: wikiPages.type,
      scope: wikiPages.scope,
      confidence: wikiPages.confidence,
      updated_at: wikiPages.updated_at,
    }).from(wikiPages).where(visiblePageBase));

    const noVisibleLinksOrCitations = and(
      sql`NOT EXISTS (
        SELECT 1 FROM wiki_links wl
        WHERE wl.org_id = ${user.org_id}
          AND (
            (wl.source_page_id = ${readable.id} AND wl.target_page_id IN (SELECT id FROM ${readable}))
            OR (wl.target_page_id = ${readable.id} AND wl.source_page_id IN (SELECT id FROM ${readable}))
          )
        OFFSET 0
      )`,
      sql`${visibleWikiCitationCountSql(user.id, user.org_id)} = 0`,
    );

    const orphaned = await db.with(readable).select()
      .from(readable)
      .where(noVisibleLinksOrCitations)
      .orderBy(desc(readable.updated_at))
      .limit(20);

    const [orphanedCount] = await db.with(readable).select({ count: sql<number>`count(*)` })
      .from(readable)
      .where(noVisibleLinksOrCitations);

    const rawContradictions = await db.select({
      id: wikiOpsLog.id,
      details: wikiOpsLog.details,
      created_at: wikiOpsLog.created_at,
      page_id: wikiOpsLog.page_id,
      page_slug: wikiPages.slug,
      page_title: wikiPages.title,
    })
      .from(wikiOpsLog)
      .leftJoin(wikiPages, and(eq(wikiOpsLog.page_id, wikiPages.id), eq(wikiPages.org_id, user.org_id)))
      .where(and(
        eq(wikiOpsLog.org_id, user.org_id),
        eq(wikiOpsLog.operation, 'contradiction'),
        visibleWikiOpsLogCondition(user.id, user.org_id),
      ))
      .orderBy(desc(wikiOpsLog.created_at))
      .limit(20);

    const contradictions = await sanitizeWikiOpsLogDetails(user.org_id, user.id, rawContradictions);

    const [contradictionsCount] = await db.select({ count: sql<number>`count(*)` })
      .from(wikiOpsLog)
      .leftJoin(wikiPages, and(eq(wikiOpsLog.page_id, wikiPages.id), eq(wikiPages.org_id, user.org_id)))
      .where(and(
        eq(wikiOpsLog.org_id, user.org_id),
        eq(wikiOpsLog.operation, 'contradiction'),
        visibleWikiOpsLogCondition(user.id, user.org_id),
      ));

    return c.json({
      generated_at: new Date().toISOString(),
      summary: {
        low_confidence: Number(lowConfidenceCount?.count ?? lowConfidence.length),
        stale: Number(staleCount?.count ?? stale.length),
        orphaned: Number(orphanedCount?.count ?? orphaned.length),
        contradictions: Number(contradictionsCount?.count ?? contradictions.length),
      },
      issues: {
        low_confidence: lowConfidence,
        stale,
        orphaned,
        contradictions,
      },
    });
  } catch (err) {
    console.error('Failed to run wiki doctor:');
    return c.json({ error: 'Failed to run knowledge doctor', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/wiki/ask - answer over visible knowledge using the shared retrieval gateway
wikiRoutes.post('/ask', async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json().catch(() => null);
    const parsed = askKnowledgeSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid request', code: 'VALIDATION_ERROR', issues: parsed.error.issues }, 400);
    }

    const { query, space_id, include_org, limit } = parsed.data;
    if (space_id) {
      const isMember = await requireSpaceMembership(space_id, user.id, user.org_id);
      if (!isMember) {
        return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
      }
    }

    const hits = await retrieveContext({
      query,
      org_id: user.org_id,
      user_id: user.id,
      space_id: space_id ?? undefined,
      include_org,
      types: ['wiki', 'decisions', 'notes'],
      limit,
    });

    const readableSpaceIds = await loadReadableSpaceIdSet(
      user.org_id,
      user.id,
      hits.flatMap((hit) => [
        typeof hit.metadata?.matched_space_id === 'string' ? hit.metadata.matched_space_id : null,
        typeof hit.metadata?.space_id === 'string' ? hit.metadata.space_id : null,
        typeof hit.metadata?.origin_space_id === 'string' ? hit.metadata.origin_space_id : null,
      ]),
    );

    const sources = hits.map((hit, index) => {
      const rawMatchedSpaceId = typeof hit.metadata?.matched_space_id === 'string' ? hit.metadata.matched_space_id : null;
      const rawSpaceId = typeof hit.metadata?.space_id === 'string' ? hit.metadata.space_id : null;
      const rawOriginSpaceId = typeof hit.metadata?.origin_space_id === 'string' ? hit.metadata.origin_space_id : null;
      const rawOriginMessageId = typeof hit.metadata?.origin_message_id === 'string' ? hit.metadata.origin_message_id : null;
      const guardedMatchedSpaceId = rawMatchedSpaceId && readableSpaceIds.has(rawMatchedSpaceId) ? rawMatchedSpaceId : null;
      const guardedSpaceId = rawSpaceId && readableSpaceIds.has(rawSpaceId) ? rawSpaceId : null;
      const guardedOriginSpaceId = rawOriginSpaceId && readableSpaceIds.has(rawOriginSpaceId) ? rawOriginSpaceId : null;
      const guardedOriginMessageId = rawOriginMessageId && (!rawOriginSpaceId || guardedOriginSpaceId !== null)
        ? rawOriginMessageId
        : null;
      return {
        index: index + 1,
        source_type: hit.source_type,
        source_id: hit.source_id,
        title: hit.title,
        excerpt: compactSourceText(hit.content, 500),
        score: hit.score,
        scope: hit.scope ?? null,
        confidence: hit.confidence ?? null,
        ...(hit.source_type === 'decision' ? { is_reversed: hit.metadata?.is_reversed === true } : {}),
        slug: typeof hit.metadata?.slug === 'string' ? hit.metadata.slug : null,
        type: typeof hit.metadata?.type === 'string' ? hit.metadata.type : hit.source_type,
        summary: typeof hit.metadata?.summary === 'string' ? hit.metadata.summary : null,
        space_id: guardedMatchedSpaceId ?? guardedSpaceId,
        origin_space_id: guardedOriginSpaceId,
        origin_message_id: guardedOriginMessageId,
        created_via: typeof hit.metadata?.created_via === 'string' ? hit.metadata.created_via : null,
      };
    });

    const providerReady = await hasUsableReasonProvider(user.org_id);
    if (!providerReady || sources.length === 0) {
      return c.json({
        answer: askKnowledgeFallback(query, sources.length, providerReady),
        mode: 'retrieval_only',
        model: null,
        sources,
      });
    }

    const answerContext = buildKnowledgeAnswerContext(sources.map((source, index) => ({ ...source, content: hits[index]!.content })));
    const contextBlock = answerContext.text;

    try {
      const orgConfig = await getOrgAIConfig(user.org_id);
      const result = await llm({
        task: 'reason',
        orgId: user.org_id,
        orgConfig,
        system: [
          'You answer questions about a workspace knowledge base.',
          'Use only the supplied sources.',
          'If the sources do not answer the question, say what is missing.',
          'A truncated source contains only part of its content. Do not infer that a fact is absent from the full source; disclose when the supplied context is insufficient.',
          'Cite sources inline using [1], [2], etc. Keep the answer concise.',
        ].join(' '),
        messages: [{
          role: 'user',
          content: `Question: ${query}\n\nSources:\n${contextBlock}`,
        }],
        maxTokens: 900,
      });

      return c.json({
        answer: result.text.trim(),
        mode: 'answered',
        model: result.model,
        sources,
        answer_context_coverage: answerContext.coverage,
      });
    } catch (err) {
      console.warn('[wiki/ask] reasoning call failed:');
      return c.json({
        answer: askKnowledgeFallback(query, sources.length, true),
        mode: 'retrieval_only',
        model: null,
        sources,
        answer_context_coverage: answerContext.coverage,
      });
    }
  } catch (err) {
    console.error('Failed to ask wiki:');
    return c.json({ error: 'Failed to ask knowledge', code: 'INTERNAL_ERROR' }, 500);
  }
});

wikiRoutes.get('/by-id/:id', async (c, next) => {
  const id = c.req.param('id');
  // The page with slug "by-id" has its version list at /by-id/history.
  if (id === 'history') return next();
  try {
    const user = c.get('user');
    const [page] = await db.select({ slug: wikiPages.slug })
      .from(wikiPages)
      .where(and(
        eq(wikiPages.org_id, user.org_id),
        eq(wikiPages.id, id),
        eq(wikiPages.is_deleted, false),
        visibleWikiPageCondition(user.id),
      ))
      .limit(1);
    if (!page) return c.json({ error: 'Page not found', code: 'NOT_FOUND' }, 404);
    return c.json(page);
  } catch {
    console.error('Failed to fetch wiki page slug');
    return c.json({ error: 'Failed to fetch page', code: 'INTERNAL_ERROR' }, 500);
  }
});

wikiRoutes.get('/:slug', async (c) => {
  try {
    const user = c.get('user');
    const slug = c.req.param('slug');

    const viewer = await peopleViewer(user.org_id, user.id);

    const [page] = await db.select({
      ...pageColumns,
      space_id: guardedSpaceIdSql(user.id, wikiPages.space_id, user.org_id),
      origin_space_id: guardedSpaceIdSql(user.id, wikiPages.origin_space_id, user.org_id),
      origin_message_id: guardedOriginMessageIdSql(
        user.id,
        wikiPages.origin_message_id,
        wikiPages.origin_space_id,
        wikiPages.space_id,
        user.org_id,
      ),
      origin_user_id: guardedPersonFieldSql(viewer, wikiPages.origin_user_id),
      user_id: guardedPersonFieldSql(viewer, wikiPages.user_id),
    })
      .from(wikiPages)
      .where(and(
        eq(wikiPages.org_id, user.org_id),
        eq(wikiPages.slug, slug),
        eq(wikiPages.is_deleted, false),
        visibleWikiPageCondition(user.id),
      ))
      .limit(1);

    if (!page) {
      return c.json({ error: 'Page not found', code: 'NOT_FOUND' }, 404);
    }

    // Get linked pages (outbound)
    const linkedPages = await db.select({
      slug: wikiPages.slug,
      title: wikiPages.title,
      type: wikiPages.type,
      summary: wikiPages.summary,
      confidence: wikiPages.confidence,
      context: wikiLinks.context,
    })
      .from(wikiLinks)
      .innerJoin(wikiPages, eq(wikiLinks.target_page_id, wikiPages.id))
      .where(and(
        eq(wikiLinks.source_page_id, page.id),
        eq(wikiLinks.org_id, user.org_id),
        eq(wikiPages.org_id, user.org_id),
        eq(wikiPages.is_deleted, false),
        visibleWikiPageCondition(user.id),
      ));

    // Get backlinks (inbound)
    const backlinks = await db.select({
      slug: wikiPages.slug,
      title: wikiPages.title,
      type: wikiPages.type,
      summary: wikiPages.summary,
      context: wikiLinks.context,
    })
      .from(wikiLinks)
      .innerJoin(wikiPages, eq(wikiLinks.source_page_id, wikiPages.id))
      .where(and(
        eq(wikiLinks.target_page_id, page.id),
        eq(wikiLinks.org_id, user.org_id),
        eq(wikiPages.org_id, user.org_id),
        eq(wikiPages.is_deleted, false),
        visibleWikiPageCondition(user.id),
      ));

    // Get citations
    const citations = await db.select({
      id: wikiCitations.id,
      page_id: wikiCitations.page_id,
      source_type: wikiCitations.source_type,
      source_id: wikiCitations.source_id,
      // The excerpt is a stored copy of the cited message's text: it goes when the message is deleted.
      excerpt: sql<string | null>`CASE WHEN ${messages.is_deleted} IS TRUE THEN NULL ELSE ${wikiCitations.excerpt} END`,
      created_at: wikiCitations.created_at,
      source_space_id: guardedSpaceIdSql(
        user.id,
        sql`COALESCE(${wikiCitations.source_space_id}, ${messages.space_id})`,
        user.org_id,
      ),
      source_user_id: guardedPersonFieldSql(
        viewer,
        sql`COALESCE(${wikiCitations.source_user_id}, ${messages.user_id})`,
      ),
    })
      .from(wikiCitations)
      .leftJoin(messages, and(
        eq(wikiCitations.source_id, messages.id),
        eq(wikiCitations.source_type, 'message'),
        eq(messages.org_id, user.org_id),
      ))
      .where(and(
        eq(wikiCitations.page_id, page.id),
        visibleWikiCitationCondition(user.id, user.org_id, page.id),
      ))
      .orderBy(desc(wikiCitations.created_at));

    let sourceCitations = await decorateEmailKnowledgeCitations(user.org_id, user.id, citations);
    if (citations.some(row => row.source_type === 'app_integration')) {
      const auth = await resourceSyncWebAuthority(c.req.header('authorization'));
      sourceCitations = await (await getAppIntegrationCaptureRuntime()).citations({org_id:auth.actor.org_id,user_id:auth.actor.actor_id,kind:'human',principal_id:auth.web_session.sid,access_expires_at:auth.web_session.expires_at}, sourceCitations);
    }
    return c.json({
      ...page,
      linked_pages: linkedPages,
      backlinks,
      citations: sourceCitations,
    });
  } catch (err) {
    console.error('Failed to fetch wiki page:');
    return c.json({ error: 'Failed to fetch page', code: 'INTERNAL_ERROR' }, 500);
  }
});


// POST /api/wiki — create a wiki page
const createPageSchema = z.object({
  title: z.string().min(1),
  content: z.string().min(1),
  type: z.enum(['concept', 'entity', 'decision', 'resource', 'procedure', 'preference', 'fact']),
  scope: z.enum(['org', 'space', 'user']).default('org'),
  space_id: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  confidence: z.number().min(0).max(1).optional(),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  related_slugs: z.array(z.string().regex(/^[a-z0-9-]+$/)).optional(),
});

wikiRoutes.post('/', async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json();
    const parsed = createPageSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    const { title, content, type, scope, space_id, summary, confidence, tags, metadata, related_slugs } = parsed.data;
    if (isKnowledgePageTooLong(content)) return c.json({ error: KNOWLEDGE_PAGE_TOO_LONG_ERROR, code: 'TEXT_TOO_LONG' }, 400);

    // W2-AI-001: a guest never writes team-wide (org) memory.
    if (!canWriteMemoryScope(user.role, scope)) {
      return c.json({ error: GUEST_ORG_MEMORY_ERROR, code: GUEST_ORG_MEMORY_CODE }, 403);
    }

    // Validate space_id belongs to org when scope is 'space'
    if (scope === 'space') {
      if (!space_id) {
        return c.json({ error: 'space_id is required when scope is space', code: 'VALIDATION_ERROR' }, 400);
      }
      // requireSpaceMembership binds the space to the active org, so a missing
      // space, a space in another org and a same-org space the caller is not
      // in all get one identical denial (W1-g).
      const isMember = await requireSpaceMembership(space_id, user.id, user.org_id);
      if (!isMember) {
        return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
      }
    }

    const baseSlug = slugify(title);

    const createPage = async (tx: CoreDatabaseTransaction) => {
      let created: Omit<typeof wikiPages.$inferSelect, 'previous_content'> | undefined;
      // Arbitrate concurrent creates via the (org_id, slug) unique index rather than a racy preflight SELECT.
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidateSlug = attempt === 0 ? baseSlug : `${baseSlug}-${randomUUID().slice(0, 8)}`;
        const [inserted] = await tx.insert(wikiPages).values({
          org_id: user.org_id,
          scope,
          space_id: scope === 'space' ? space_id : null,
          origin_space_id: scope === 'space' ? space_id : null,
          origin_user_id: user.id,
          created_via: 'manual',
          user_id: scope === 'user' ? user.id : null,
          type,
          title,
          slug: candidateSlug,
          summary: summary || null,
          content,
          metadata: metadata ?? null,
          confidence: confidence ?? 1.0,
          tags: tags && tags.length > 0 ? tags : [],
        })
          .onConflictDoNothing({ target: [wikiPages.org_id, wikiPages.slug] })
          .returning(pageColumns);
        if (inserted) {
          created = inserted;
          break;
        }
      }
      if (!created) throw new Error('Page insert returned no row');
      // A person tagged in the new page is told without a separate action.
      await enqueueSavedNativeMentionPublication(tx, { orgId: user.org_id, userId: user.id },
        { kind: 'wiki_page', id: created.id }, created.content, { previous: null });

      // Links and the log entry are saved with the page: a request sent again does not write them. No other writer can
      // hold the new page before this commits, so its links need no lock.
      if (related_slugs && related_slugs.length > 0) {
        const relatedPages = await tx.select({ id: wikiPages.id })
          .from(wikiPages)
          .where(and(
            eq(wikiPages.org_id, user.org_id),
            eq(wikiPages.is_deleted, false),
            visibleWikiPageCondition(user.id),
            inArray(wikiPages.slug, related_slugs),
          ));
        for (const related of relatedPages) {
          await tx.insert(wikiLinks).values({
            org_id: user.org_id,
            source_page_id: created.id,
            target_page_id: related.id,
          }).onConflictDoNothing();
        }
      }
      await tx.insert(wikiOpsLog).values({
        org_id: user.org_id,
        operation: 'create',
        page_id: created.id,
        details: { title, type, scope },
        performed_by: user.id,
      });
      // The notices too: a request sent again does not write them. If they fail, a job kept with the page writes them.
      await tx.transaction((notices) => writeWikiNotices(newWikiPageNotices(user.org_id, user.id, created), notices))
        .catch(async () => {
          console.warn('[wiki] notices about a new page failed');
          await queueNewWikiPageNotices(tx, { orgId: user.org_id, actorId: user.id, pageId: created.id });
        });
      return created;
    };
    // A request sent again with its Idempotency-Key is answered with the page the first one made.
    const { value: page, replayed } = await nativeCreate<Omit<typeof wikiPages.$inferSelect, 'previous_content'>>({
      orgId: user.org_id, userId: user.id, operation: 'wiki_page',
      key: nativeCreateKey(c.req.header('Idempotency-Key')), payload: parsed.data, create: createPage,
      replay: async (tx, id) => (await tx.select(pageColumns).from(wikiPages).where(and(
        eq(wikiPages.id, id), eq(wikiPages.org_id, user.org_id), eq(wikiPages.is_deleted, false), visibleWikiPageCondition(user.id),
      )).limit(1))[0],
    });
    if (!replayed) {
      try {
        await enqueue(QUEUE_NAMES.AGENT_JOBS, 'embed-content', { source_type: 'wiki_page', source_id: page.id });
      } catch {
        console.warn('[wiki] failed to enqueue embed-content for new page');
      }
    }
    return c.json(page, 201);
  } catch (err) {
    if (err instanceof NativeCreateError) return c.json({ error: err.message, code: err.code }, err.status);
    console.error('Failed to create wiki page:');
    return c.json({ error: 'Failed to create page', code: 'INTERNAL_ERROR' }, 500);
  }
});

// PATCH /api/wiki/:slug — update a wiki page
const updatePageSchema = z.object({
  title: z.string().min(1).optional(),
  content: z.string().min(1).optional(),
  summary: z.string().nullable().optional(),
  type: z.enum(['concept', 'entity', 'decision', 'resource', 'procedure', 'preference', 'fact']).optional(),
  confidence: z.number().min(0).max(1).optional(),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  related_slugs: z.array(z.string().regex(/^[a-z0-9-]+$/)).optional(),
  /** The version the editor opened. Without it the save is not compared with what others saved. */
  base_version: z.number().int().positive().optional(),
});

wikiRoutes.patch('/:slug', async (c) => {
  try {
    const user = c.get('user');
    const slug = c.req.param('slug');
    const body = await c.req.json();
    const parsed = updatePageSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    const [existing] = await db.select()
      .from(wikiPages)
      .where(and(eq(wikiPages.org_id, user.org_id), eq(wikiPages.slug, slug), eq(wikiPages.is_deleted, false), visibleWikiPageCondition(user.id)))
      .limit(1);

    if (!existing) {
      return c.json({ error: 'Page not found', code: 'NOT_FOUND' }, 404);
    }
    if (!canWriteMemoryScope(user.role, existing.scope)) {
      return c.json({ error: GUEST_ORG_MEMORY_ERROR, code: GUEST_ORG_MEMORY_CODE }, 403);
    }

    if (isKnowledgePageTooLong(parsed.data.content, existing.content)) {
      return c.json({ error: KNOWLEDGE_PAGE_TOO_LONG_ERROR, code: 'TEXT_TOO_LONG' }, 400);
    }

    const updates: Record<string, any> = {};
    if (parsed.data.title !== undefined) updates.title = parsed.data.title;
    if (parsed.data.summary !== undefined) updates.summary = parsed.data.summary;
    if (parsed.data.type !== undefined) updates.type = parsed.data.type;
    if (parsed.data.confidence !== undefined) updates.confidence = parsed.data.confidence;
    if (parsed.data.metadata !== undefined) updates.metadata = parsed.data.metadata ?? null;
    if (parsed.data.tags !== undefined) updates.tags = parsed.data.tags;

    const relatedSlugs = parsed.data.related_slugs;
    const baseVersion = parsed.data.base_version;
    const refusal = await db.transaction(async (tx) => {
      // The page row lock covers the comparison, the field update and the link replacement
      // (the same lock as lockWikiPageForLinkWrite). Another save may have landed since the
      // first read, so everything below looks at the locked row.
      const [current] = await tx.select({
        title: wikiPages.title, content: wikiPages.content, summary: wikiPages.summary, version: wikiPages.version,
      }).from(wikiPages)
        .where(and(eq(wikiPages.id, existing.id), eq(wikiPages.org_id, user.org_id), eq(wikiPages.is_deleted, false)))
        .limit(1).for('no key update');
      if (!current) return { status: 404, body: { error: 'Page not found', code: 'NOT_FOUND' } } as const;

      if (baseVersion !== undefined && baseVersion !== current.version) {
        // A new version may differ only in tags, confidence and the like. That is no conflict.
        const [opened] = await tx.select({ title: wikiPageVersions.title, content: wikiPageVersions.content })
          .from(wikiPageVersions)
          .where(and(
            eq(wikiPageVersions.page_id, existing.id),
            eq(wikiPageVersions.version, baseVersion),
            gte(wikiPageVersions.version, firstReadableWikiVersionSql(user.org_id, existing.id)),
          ))
          .limit(1);
        if (!opened || opened.title !== current.title || opened.content !== current.content) {
          return { status: 409, body: {
            error: 'This page was changed since you opened it', code: 'PAGE_CHANGED', current_version: current.version,
          } } as const;
        }
      }

      if (parsed.data.content !== undefined && parsed.data.content !== current.content) {
        // Another save may have made an over-limit page shorter in the meantime.
        if (isKnowledgePageTooLong(parsed.data.content, current.content)) {
          return { status: 400, body: { error: KNOWLEDGE_PAGE_TOO_LONG_ERROR, code: 'TEXT_TOO_LONG' } } as const;
        }
        updates.content = parsed.data.content;
        updates.previous_content = current.content;
      }
      if (updates.content !== undefined || (updates.title !== undefined && updates.title !== current.title)) {
        updates.version = current.version + 1;
      }
      if (Object.keys(updates).length === 0 && !relatedSlugs) {
        return { status: 400, body: { error: 'No fields to update', code: 'EMPTY_UPDATE' } } as const;
      }

      if (Object.keys(updates).length > 0) {
        await tx.update(wikiPages).set(updates).where(eq(wikiPages.id, existing.id));
      }
      // Keep the state from before the save in the history; a refused save leaves none.
      // Only snapshot when a new version is minted (content or title change).
      // The page row is locked by now: always the page first, then its history.
      if (updates.version !== undefined) {
        await tx.insert(wikiPageVersions).values({
          page_id: existing.id,
          version: current.version,
          title: current.title,
          content: current.content,
          summary: current.summary,
          edited_by: user.id,
        }).onConflictDoNothing();
      }
      // A person tagged in the saved page is told without a separate action.
      if (typeof updates.content === 'string') {
        await enqueueSavedNativeMentionPublication(tx, { orgId: user.org_id, userId: user.id },
          { kind: 'wiki_page', id: existing.id }, updates.content, { revision: String(updates.version), previous: current.content });
      }

      // Update links if provided
      if (relatedSlugs) {
        // Remove old outbound links
        await tx.delete(wikiLinks).where(eq(wikiLinks.source_page_id, existing.id));

        // Add new links
        const relatedPages = await tx.select({ id: wikiPages.id })
          .from(wikiPages)
          .where(and(
            eq(wikiPages.org_id, user.org_id),
            eq(wikiPages.is_deleted, false),
            visibleWikiPageCondition(user.id),
            inArray(wikiPages.slug, relatedSlugs),
          ));

        for (const related of relatedPages) {
          await tx.insert(wikiLinks).values({
            org_id: user.org_id,
            source_page_id: existing.id,
            target_page_id: related.id,
          }).onConflictDoNothing();
        }
      }
      return null;
    });
    if (refusal) return c.json(refusal.body, refusal.status);

    // Log operation
    await db.insert(wikiOpsLog).values({
      org_id: user.org_id,
      operation: 'update',
      page_id: existing.id,
      details: { updated_fields: Object.keys(updates) },
      performed_by: user.id,
    });

    if (updates.content !== undefined || updates.title !== undefined || updates.summary !== undefined) {
      try {
        await enqueue(QUEUE_NAMES.AGENT_JOBS, 'embed-content', { source_type: 'wiki_page', source_id: existing.id });
      } catch {
        console.warn('[wiki] failed to enqueue embed-content for updated page');
      }
    }

    // The change is saved: whether its notices are written does not alter the answer.
    await writeWikiNotices({ orgId: user.org_id, actorId: user.id, pageId: existing.id, slug,
      title: `Wiki updated: ${existing.title}`, body: changedParts(Object.keys(updates)) }, db).catch(() => {});

    return c.json({ success: true, slug });
  } catch (err) {
    console.error('Failed to update wiki page:');
    return c.json({ error: 'Failed to update page', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/wiki/:slug — soft delete
wikiRoutes.delete('/:slug', async (c) => {
  try {
    const user = c.get('user');
    const slug = c.req.param('slug');

    const [page] = await db.select({ id: wikiPages.id, scope: wikiPages.scope })
      .from(wikiPages)
      .where(and(eq(wikiPages.org_id, user.org_id), eq(wikiPages.slug, slug), eq(wikiPages.is_deleted, false), visibleWikiPageCondition(user.id)))
      .limit(1);

    if (!page) {
      return c.json({ error: 'Page not found', code: 'NOT_FOUND' }, 404);
    }
    if (!canWriteMemoryScope(user.role, page.scope)) {
      return c.json({ error: GUEST_ORG_MEMORY_ERROR, code: GUEST_ORG_MEMORY_CODE }, 403);
    }

    const [deleted] = await db.update(wikiPages).set({ is_deleted: true }).where(eq(wikiPages.id, page.id)).returning();
    // The chat it came from takes the page's mark off its message at once (lib/knowledge-events.ts).
    if (deleted) void emitKnowledgeChange('knowledge:deleted', deleted.space_id ?? deleted.origin_space_id, deleted);

    await db.insert(wikiOpsLog).values({
      org_id: user.org_id,
      operation: 'delete',
      page_id: page.id,
      performed_by: user.id,
    });

    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to delete wiki page:');
    return c.json({ error: 'Failed to delete page', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/wiki/:slug/history — version list
wikiRoutes.get('/:slug/history', async (c) => {
  try {
    const user = c.get('user');
    const slug = c.req.param('slug');

    const [page] = await db.select({ id: wikiPages.id })
      .from(wikiPages)
      .where(and(
        eq(wikiPages.org_id, user.org_id),
        eq(wikiPages.slug, slug),
        eq(wikiPages.is_deleted, false),
        visibleWikiPageCondition(user.id),
      ))
      .limit(1);

    if (!page) {
      return c.json({ error: 'Page not found', code: 'NOT_FOUND' }, 404);
    }

    const viewer = await peopleViewer(user.org_id, user.id);

    const versions = await db.select({
      ...getTableColumns(wikiPageVersions),
      edited_by: guardedPersonFieldSql(viewer, wikiPageVersions.edited_by),
    })
      .from(wikiPageVersions)
      .where(and(eq(wikiPageVersions.page_id, page.id), gte(wikiPageVersions.version, firstReadableWikiVersionSql(user.org_id, page.id))))
      .orderBy(desc(wikiPageVersions.version));

    return c.json({ versions });
  } catch (err) {
    console.error('Failed to fetch version history:');
    return c.json({ error: 'Failed to fetch history', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/wiki/:slug/history/:version — specific version
wikiRoutes.get('/:slug/history/:version', async (c) => {
  try {
    const user = c.get('user');
    const slug = c.req.param('slug');
    const versionNum = Number(c.req.param('version'));

    const [page] = await db.select({ id: wikiPages.id })
      .from(wikiPages)
      .where(and(
        eq(wikiPages.org_id, user.org_id),
        eq(wikiPages.slug, slug),
        eq(wikiPages.is_deleted, false),
        visibleWikiPageCondition(user.id),
      ))
      .limit(1);

    if (!page) {
      return c.json({ error: 'Page not found', code: 'NOT_FOUND' }, 404);
    }
    if (!/^[1-9]\d*$/.test(c.req.param('version')) || versionNum > 2_147_483_647) {
      return c.json({ error: 'Version not found', code: 'NOT_FOUND' }, 404);
    }

    const viewer = await peopleViewer(user.org_id, user.id);

    const [version] = await db.select({
      ...getTableColumns(wikiPageVersions),
      edited_by: guardedPersonFieldSql(viewer, wikiPageVersions.edited_by),
    })
      .from(wikiPageVersions)
      .where(and(
        eq(wikiPageVersions.page_id, page.id),
        eq(wikiPageVersions.version, versionNum),
        gte(wikiPageVersions.version, firstReadableWikiVersionSql(user.org_id, page.id)),
      ))
      .limit(1);

    if (!version) {
      return c.json({ error: 'Version not found', code: 'NOT_FOUND' }, 404);
    }

    return c.json(version);
  } catch (err) {
    console.error('Failed to fetch version:');
    return c.json({ error: 'Failed to fetch version', code: 'INTERNAL_ERROR' }, 500);
  }
});

