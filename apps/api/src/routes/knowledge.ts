import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { isKnowledgePageTooLong, KNOWLEDGE_PAGE_TOO_LONG_ERROR } from '@deft/shared';
import { eq, and, desc, ilike, ne, or, sql } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { wikiPages, wikiPageVersions, wikiCitations, messages, users, spaces } from '@deft/db/schema';
import { DEFTY_EMAIL } from '../lib/defty-identity.js';
import { picturesAsLinks } from '../lib/defty-pictures.js';
import { isAnswer, withForwardedAnswers } from '../lib/forwarded-answer.js';
import { emitKnowledgeChange } from '../lib/knowledge-events.js';
import { enqueue, QUEUE_NAMES } from '../lib/queues.js';
import { canReadSpace, requireSpaceMembership } from '../lib/space-membership.js';
import { visibleWikiPageCondition, wikiPageRelevantToSpaceCondition, writableWikiPageCondition } from '../lib/wiki-visibility.js';
import { isGuestRole } from '../lib/guest-org-memory.js';
import { enqueueSavedNativeMentionPublication } from '../lib/native-mentions.js';
import { toPlainText } from '../lib/plain-text.js';
import { createNativeKnowledge } from '../lib/native-context-create.js';
import { peopleViewer } from '../lib/people-visibility.js';
import { escapeSearchLike } from '../lib/search-like.js';
import { MESSAGE_KNOWLEDGE_IDS_PER_READ, messageKnowledgeSources } from '../lib/message-knowledge-sources.js';
import {
  guardedOriginMessageIdSql,
  guardedPersonFieldSql,
  guardedSpaceIdSql,
  guardedSpaceNameSql,
  latestVisibleMessageCitationSubquery,
  visibleMessageCitationPredicateSql,
} from '../lib/wiki-provenance.js';

export const knowledgeRoutes = new Hono();
export const knowledgeAggRoutes = new Hono();

const knowledgeSpaceIdSchema = z.string().trim().min(1).max(200);
// The messages a chat shows, comma separated, at most one read's worth.
const knowledgeSourceIdsSchema = z.string().max(MESSAGE_KNOWLEDGE_IDS_PER_READ * 201)
  .transform((value) => value.split(',').map((id) => id.trim()).filter(Boolean))
  .pipe(z.array(z.string().min(1).max(200)).max(MESSAGE_KNOWLEDGE_IDS_PER_READ));

/** The text of an entry as it is sent: null or blank empties it, which only an entry without a text may stay. */
const entryContentSchema = z.string().nullish();
const ENTRY_NEEDS_TEXT_ERROR = 'Write some text. An entry cannot be emptied.';

// Wiki's 7 canonical types
const WIKI_TYPES = ['concept', 'entity', 'decision', 'resource', 'procedure', 'preference', 'fact'] as const;
type WikiType = typeof WIKI_TYPES[number];

// Type mapping: legacy 4-type input -> wiki type (for backwards-compat POST/PATCH from old UI)
const LEGACY_TO_WIKI: Record<string, WikiType> = {
  decision: 'decision',
  resource: 'resource',
  action_item: 'procedure',
  note: 'fact',
};

// Map a wiki page row to the knowledge entry shape the panel expects
function toKnowledgeEntry(row: any) {
  return {
    id: row.id,
    type: row.type, // now expose wiki's 7 types directly
    title: row.title,
    content: row.content,
    metadata: row.metadata ?? null,
    source_message_id: row.source_message_id ?? null,
    source_space_id: row.source_space_id ?? null,
    origin_space_id: row.origin_space_id ?? null,
    origin_message_id: row.origin_message_id ?? null,
    origin_user_id: row.origin_user_id ?? null,
    created_via: row.created_via ?? null,
    space_id: row.space_id ?? null,
    space_name: row.space_name ?? null,
    created_by: row.user_id ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    author_name: row.author_name || null,
    author_avatar: row.author_avatar || null,
    slug: row.slug,
    scope: row.scope,
  };
}

const INVALID_METADATA_URL_ERROR = 'metadata.url must be a valid http or https URL';

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function parseMetadata(value: unknown): { ok: true; value: Record<string, unknown> | null } | { ok: false; error: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: true, value: null };
  const cleaned: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  if ('url' in cleaned) {
    const rawUrl = cleaned.url;
    if (rawUrl === undefined || rawUrl === null || (typeof rawUrl === 'string' && rawUrl.trim() === '')) {
      delete cleaned.url;
    } else if (typeof rawUrl !== 'string') {
      return { ok: false, error: INVALID_METADATA_URL_ERROR };
    } else {
      const trimmed = rawUrl.trim();
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return { ok: false, error: INVALID_METADATA_URL_ERROR };
        }
        cleaned.url = trimmed;
      } catch {
        return { ok: false, error: INVALID_METADATA_URL_ERROR };
      }
    }
  }
  return { ok: true, value: cleaned };
}

async function latestMessageCitation(
  pageId: string,
  userId: string,
  orgId: string,
): Promise<{ source_message_id: string | null; source_space_id: string | null; recorded_space_id: string | null; message_space_id: string | null }> {
  const [row] = await db.select({
    source_message_id: wikiCitations.source_id,
    source_space_id: sql<string | null>`COALESCE(${wikiCitations.source_space_id}, ${messages.space_id})`,
    recorded_space_id: wikiCitations.source_space_id,
    message_space_id: messages.space_id,
  })
    .from(wikiCitations)
    .leftJoin(messages, and(
      eq(wikiCitations.source_id, messages.id),
      eq(wikiCitations.source_type, 'message'),
      eq(messages.org_id, orgId),
    ))
    .where(and(
      eq(wikiCitations.page_id, pageId),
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
    .limit(1);

  return {
    source_message_id: row?.source_message_id ?? null,
    source_space_id: row?.source_space_id ?? null,
    recorded_space_id: row?.recorded_space_id ?? null,
    message_space_id: row?.message_space_id ?? null,
  };
}

// GET /api/knowledge — cross-space knowledge aggregation
knowledgeAggRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');
    const typeFilter = c.req.query('type');
    const page = parseBoundedInt(c.req.query('page'), 1, 1, 100_000);
    const limit = parseBoundedInt(c.req.query('limit'), 50, 1, 100);
    const offset = (page - 1) * limit;

    const conditions: any[] = [
      eq(wikiPages.org_id, user.org_id),
      eq(wikiPages.is_deleted, false),
      visibleWikiPageCondition(user.id),
    ];

    if (typeFilter) {
      // Accept both wiki types and legacy aliases
      const wikiType = LEGACY_TO_WIKI[typeFilter] || (WIKI_TYPES.includes(typeFilter as WikiType) ? typeFilter : null);
      if (wikiType) {
        conditions.push(eq(wikiPages.type, wikiType as any));
      }
    }

    const viewer = await peopleViewer(user.org_id, user.id);
    const latestCitation = latestVisibleMessageCitationSubquery(user.id, user.org_id);

    const entries = await db.select({
      id: wikiPages.id,
      type: wikiPages.type,
      title: wikiPages.title,
      content: wikiPages.content,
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
      user_id: guardedPersonFieldSql(viewer, wikiPages.user_id),
      slug: wikiPages.slug,
      scope: wikiPages.scope,
      metadata: wikiPages.metadata,
      source_message_id: latestCitation.source_message_id,
      source_space_id: latestCitation.source_space_id,
      created_at: wikiPages.created_at,
      updated_at: wikiPages.updated_at,
      space_name: guardedSpaceNameSql(user.id, wikiPages.space_id, user.org_id, spaces.name),
      author_name: guardedPersonFieldSql(viewer, wikiPages.user_id, users.name),
      author_avatar: sql<string | null>`NULL`,
    })
      .from(wikiPages)
      .leftJoin(users, eq(wikiPages.user_id, users.id))
      .leftJoin(spaces, and(eq(wikiPages.space_id, spaces.id), eq(spaces.org_id, user.org_id)))
      .leftJoinLateral(latestCitation, sql`true`)
      .where(and(...conditions))
      .orderBy(desc(wikiPages.updated_at))
      .limit(limit)
      .offset(offset);

    const [countResult] = await db.select({ count: sql<number>`count(*)` })
      .from(wikiPages)
      .where(and(...conditions));

    return c.json({
      entries: entries.map(toKnowledgeEntry),
      total: Number(countResult?.count || 0),
      page,
      limit,
    });
  } catch (err) {
    console.error('Failed to fetch knowledge:');
    return c.json({ error: 'Failed to fetch knowledge', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/spaces/:spaceId/knowledge/sources?ids=a,b — the green dot (170):
// which of the named messages of this chat, thread replies included, are the
// source of a live Knowledge page the caller can open, as { sources: [{
// message_id, page_id, slug, title, updated }] } (lib/message-knowledge-sources.ts).
// At most MESSAGE_KNOWLEDGE_IDS_PER_READ ids per read. Read like the list below.
knowledgeRoutes.get('/:spaceId/knowledge/sources', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = knowledgeSpaceIdSchema.safeParse(c.req.param('spaceId'));
    const ids = knowledgeSourceIdsSchema.safeParse(c.req.query('ids') ?? '');
    if (!spaceId.success || !ids.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    if (!(await canReadSpace(spaceId.data, user.id, user.org_id))) {
      return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    }
    return c.json({ sources: await messageKnowledgeSources(user.org_id, user.id, spaceId.data, ids.data) });
  } catch (err) {
    console.error('Failed to list knowledge sources:');
    return c.json({ error: 'Failed to list knowledge sources', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/spaces/:spaceId/knowledge — list entries for a space
// Returns wiki pages where:
//   1. space_id matches exactly (space-scoped pages)
//   2. OR origin_space_id matches (org memory that originated in this space)
//   3. OR a wiki citation links the page to a message sent in this space
knowledgeRoutes.get('/:spaceId/knowledge', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('spaceId');
    const typeFilter = c.req.query('type');
    const limitParam = parseBoundedInt(c.req.query('limit'), 50, 1, 100);

    // Reading: a member of the space, or a member of the workspace (never a
    // guest) reading a public space before joining it. Which pages are listed
    // is still decided by wiki page visibility (visibleWikiPageCondition): a
    // page scoped to the space itself is shown only to people in the space.
    const canRead = await canReadSpace(spaceId, user.id, user.org_id);
    if (!canRead) {
      return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    }

    const conditions: any[] = [
      eq(wikiPages.org_id, user.org_id),
      eq(wikiPages.is_deleted, false),
      visibleWikiPageCondition(user.id),
      wikiPageRelevantToSpaceCondition(spaceId, user.org_id)!,
    ];

    if (typeFilter) {
      const wikiType = LEGACY_TO_WIKI[typeFilter] || (WIKI_TYPES.includes(typeFilter as WikiType) ? typeFilter : null);
      if (wikiType) {
        conditions.push(eq(wikiPages.type, wikiType as any));
      }
    }

    const viewer = await peopleViewer(user.org_id, user.id);
    const latestCitation = latestVisibleMessageCitationSubquery(user.id, user.org_id);

    const entries = await db
      .select({
        id: wikiPages.id,
        type: wikiPages.type,
        title: wikiPages.title,
        content: wikiPages.content,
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
        user_id: guardedPersonFieldSql(viewer, wikiPages.user_id),
        slug: wikiPages.slug,
        scope: wikiPages.scope,
        metadata: wikiPages.metadata,
        source_message_id: latestCitation.source_message_id,
        source_space_id: latestCitation.source_space_id,
        created_at: wikiPages.created_at,
        updated_at: wikiPages.updated_at,
        space_name: guardedSpaceNameSql(user.id, wikiPages.space_id, user.org_id, spaces.name),
        author_name: guardedPersonFieldSql(viewer, wikiPages.user_id, users.name),
        author_avatar: guardedPersonFieldSql(viewer, wikiPages.user_id, users.avatar_url),
      })
      .from(wikiPages)
      .leftJoin(users, eq(wikiPages.user_id, users.id))
      .leftJoin(spaces, and(eq(wikiPages.space_id, spaces.id), eq(spaces.org_id, user.org_id)))
      .leftJoinLateral(latestCitation, sql`true`)
      .where(and(...conditions))
      .orderBy(desc(wikiPages.updated_at))
      .limit(limitParam);

    return c.json({ entries: entries.map(toKnowledgeEntry) });
  } catch (err) {
    console.error('Failed to fetch knowledge:');
    return c.json({ error: 'Failed to fetch knowledge', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/spaces/:spaceId/knowledge — create entry (writes to wiki_pages)
knowledgeRoutes.post('/:spaceId/knowledge/capture-discussion', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('spaceId');
    const body = await c.req.json().catch(() => ({}));
    const lookbackMinutes = Math.min(
      Math.max(Number(body?.lookback_minutes ?? 120), 15),
      8 * 60,
    );

    const isMember = await requireSpaceMembership(spaceId, user.id, user.org_id);
    if (!isMember) {
      return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    }

    await enqueue(QUEUE_NAMES.AGENT_JOBS, 'chat-knowledge-batch', {
      orgId: user.org_id,
      spaceId,
      lookbackMs: lookbackMinutes * 60 * 1000,
      quietMs: 0,
      requestedByUserId: user.id,
      source: 'manual_capture_discussion',
    }, { maxAttempts: 2 });

    return c.json({
      queued: true,
      lookback_minutes: lookbackMinutes,
      message: 'Recent discussion capture queued',
    });
  } catch (err) {
    console.error('Failed to queue discussion capture:');
    return c.json({ error: 'Failed to queue discussion capture', code: 'INTERNAL_ERROR' }, 500);
  }
});

knowledgeRoutes.post('/:spaceId/knowledge', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('spaceId');
    const body = await c.req.json();
    const { type, title, source_message_id } = body;
    let content = body.content;

    const isMember = await requireSpaceMembership(spaceId, user.id, user.org_id);
    if (!isMember) {
      return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    }

    const parsedMetadata = parseMetadata(body.metadata);
    if (!parsedMetadata.ok) {
      return c.json({ error: parsedMetadata.error, code: 'VALIDATION_ERROR' }, 400);
    }
    const metadata = parsedMetadata.value;

    if (!type || !title) {
      return c.json({ error: 'type and title are required', code: 'VALIDATION_ERROR' }, 400);
    }

    // Accept both legacy 4-type names and wiki's 7 types
    const wikiType: WikiType | undefined =
      LEGACY_TO_WIKI[type] ||
      (WIKI_TYPES.includes(type as WikiType) ? (type as WikiType) : undefined);

    if (!wikiType) {
      return c.json({ error: `Invalid type. Valid types: ${WIKI_TYPES.join(', ')} (also accepts: decision, resource, action_item, note)`, code: 'VALIDATION_ERROR' }, 400);
    }

    let sourceMessageId: string | null = null;
    let sourceSpaceId: string | null = null;
    let sourceMessageExcerpt: string | null = null;
    if (typeof source_message_id === 'string' && source_message_id.trim()) {
      const [sourceMessage] = await withForwardedAnswers(user.org_id, await db.select({
        id: messages.id,
        space_id: messages.space_id,
        content: messages.content,
        metadata: messages.metadata,
        by_defty: eq(users.email, DEFTY_EMAIL),
      })
        .from(messages)
        .innerJoin(users, eq(users.id, messages.user_id))
        .where(and(
          eq(messages.id, source_message_id.trim()),
          eq(messages.org_id, user.org_id),
          eq(messages.space_id, spaceId),
          eq(messages.is_deleted, false),
        ))
        .limit(1));

      if (!sourceMessage) {
        return c.json({ error: 'source_message_id must reference a visible message in this space', code: 'VALIDATION_ERROR' }, 400);
      }

      sourceMessageId = sourceMessage.id;
      sourceSpaceId = sourceMessage.space_id;
      sourceMessageExcerpt = toPlainText(sourceMessage.content).slice(0, 200);
      // Saved from an answer of Defty, or from a forward of one, the text is Defty's.
      if (typeof content === 'string' && isAnswer(sourceMessage)) content = picturesAsLinks(content);
    }
    if (isKnowledgePageTooLong(content)) return c.json({ error: KNOWLEDGE_PAGE_TOO_LONG_ERROR, code: 'TEXT_TOO_LONG' }, 400);

    const entry = await createNativeKnowledge(db, user, { space_id: spaceId,
      source_space_id: sourceSpaceId, source_message_id: sourceMessageId,
      type: wikiType, title, content: content || '', metadata });

    if (!entry) {
      return c.json({ error: 'Failed to create entry', code: 'INTERNAL_ERROR' }, 500);
    }

    if (sourceMessageId) {
      await db.insert(wikiCitations).values({
        org_id: user.org_id,
        page_id: entry.id,
        source_type: 'message',
        source_id: sourceMessageId,
        source_space_id: sourceSpaceId,
        source_user_id: user.id,
        excerpt: sourceMessageExcerpt,
      });
    }

    // Enqueue embed-content for the new page
    try {
      await enqueue(QUEUE_NAMES.AGENT_JOBS, 'embed-content', { source_type: 'wiki_page', source_id: entry.id });
    } catch (err) {
      console.warn('[knowledge] failed to enqueue embed-content for new page');
    }

    const result = toKnowledgeEntry({
      ...entry,
      author_name: null,
      author_avatar: null,
      metadata,
      source_message_id: sourceMessageId,
      source_space_id: sourceSpaceId,
      origin_space_id: entry.origin_space_id,
      origin_message_id: entry.origin_message_id,
      origin_user_id: entry.origin_user_id,
      created_via: entry.created_via,
    });

    // The room hears which page, never the page (lib/knowledge-events.ts).
    void emitKnowledgeChange('knowledge:created', spaceId, entry, sourceMessageId);

    return c.json(result, 201);
  } catch (err) {
    console.error('Failed to create knowledge entry:');
    return c.json({ error: 'Failed to create entry', code: 'INTERNAL_ERROR' }, 500);
  }
});

// PATCH /api/spaces/:spaceId/knowledge/:id — update entry
knowledgeRoutes.patch('/:spaceId/knowledge/:id', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('spaceId');
    const entryId = c.req.param('id');
    const body = await c.req.json();

    const isMember = await requireSpaceMembership(spaceId, user.id, user.org_id);
    if (!isMember) {
      return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    }

    const content = entryContentSchema.safeParse(body.content);
    if (!content.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    const parsedMetadata = body.metadata !== undefined ? parseMetadata(body.metadata) : null;
    if (parsedMetadata && !parsedMetadata.ok) {
      return c.json({ error: parsedMetadata.error, code: 'VALIDATION_ERROR' }, 400);
    }
    const panelEntryAccess = and(
      eq(wikiPages.id, entryId),
      eq(wikiPages.org_id, user.org_id),
      wikiPageRelevantToSpaceCondition(spaceId, user.org_id)!,
      writableWikiPageCondition(user.id, user.org_id),
      eq(wikiPages.is_deleted, false),
      // W2-AI-001: a guest never writes team-wide (org) memory.
      // The answer about a page this person may not change is the same whatever the text is.
      ...(isGuestRole(user.role) ? [ne(wikiPages.scope, 'org')] : []),
    );
    const emptied = content.data !== undefined && !content.data?.trim();
    if (emptied || isKnowledgePageTooLong(body.content)) {
      const [stored] = await db.select({ content: wikiPages.content }).from(wikiPages)
        .where(panelEntryAccess).limit(1);
      if (!stored) return c.json({ error: 'Entry not found', code: 'NOT_FOUND' }, 404);
      if (isKnowledgePageTooLong(body.content, stored.content)) {
        return c.json({ error: KNOWLEDGE_PAGE_TOO_LONG_ERROR, code: 'TEXT_TOO_LONG' }, 400);
      }
      if (emptied && stored.content.trim()) {
        return c.json({ error: ENTRY_NEEDS_TEXT_ERROR, code: 'TEXT_REQUIRED' }, 400);
      }
      // An entry that never had a text keeps none: only its other fields are saved.
      if (emptied) delete body.content;
    }

    const updates: Record<string, unknown> = {};
    if (body.title !== undefined) updates.title = body.title;
    if (body.content !== undefined) updates.content = body.content;
    if (parsedMetadata) updates.metadata = parsedMetadata.value;
    if (body.type !== undefined) {
      const wikiType = LEGACY_TO_WIKI[body.type] || (WIKI_TYPES.includes(body.type as WikiType) ? body.type : null);
      if (wikiType) updates.type = wikiType;
    }
    updates.updated_at = new Date();

    let tooLong = false;
    const updated = await db.transaction(async (tx) => {
      const [before] = body.content === undefined && body.title === undefined ? [] : await tx.select({
        title: wikiPages.title, content: wikiPages.content, summary: wikiPages.summary, version: wikiPages.version,
      }).from(wikiPages)
        .where(and(eq(wikiPages.id, entryId), eq(wikiPages.org_id, user.org_id))).for('update');
      // Another save may have made an over-limit page shorter in the meantime.
      tooLong = isKnowledgePageTooLong(body.content, before?.content);
      if (tooLong) return undefined;
      const newText = before !== undefined
        && ((body.content !== undefined && body.content !== before.content) || (body.title !== undefined && body.title !== before.title));
      if (newText) updates.version = before.version + 1;
      const [row] = await tx.update(wikiPages)
        .set(updates)
        .where(panelEntryAccess)
        .returning();
      // A new text or title is a new version, and the one before stays in the history, as on the Knowledge page.
      if (row && newText) {
        await tx.insert(wikiPageVersions).values({ page_id: row.id, ...before, edited_by: user.id }).onConflictDoNothing();
      }
      // A person tagged in the saved page is told, as on the Knowledge page.
      if (row && body.content !== undefined && typeof row.content === 'string') {
        await enqueueSavedNativeMentionPublication(tx, { orgId: user.org_id, userId: user.id },
          { kind: 'wiki_page', id: row.id }, row.content, { revision: crypto.randomUUID(), previous: before?.content ?? null });
      }
      return row;
    });

    if (tooLong) return c.json({ error: KNOWLEDGE_PAGE_TOO_LONG_ERROR, code: 'TEXT_TOO_LONG' }, 400);
    if (!updated) {
      return c.json({ error: 'Entry not found', code: 'NOT_FOUND' }, 404);
    }

    // Re-enqueue embed-content if content was changed
    if (body.content !== undefined) {
      try {
        await enqueue(QUEUE_NAMES.AGENT_JOBS, 'embed-content', { source_type: 'wiki_page', source_id: updated.id });
      } catch (err) {
        console.warn('[knowledge] failed to enqueue embed-content for updated page');
      }
    }

    const viewer = await peopleViewer(user.org_id, user.id);
    const [guardedUpdated] = await db.select({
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
      space_name: guardedSpaceNameSql(user.id, wikiPages.space_id, user.org_id, spaces.name),
    })
      .from(wikiPages)
      .leftJoin(spaces, and(eq(wikiPages.space_id, spaces.id), eq(spaces.org_id, user.org_id)))
      .where(and(eq(wikiPages.id, updated.id), eq(wikiPages.org_id, user.org_id)))
      .limit(1);
    const { recorded_space_id: recordedSpaceId, message_space_id: messageSpaceId, ...citation } = await latestMessageCitation(updated.id, user.id, user.org_id);
    const result = toKnowledgeEntry({
      ...updated,
      ...(guardedUpdated ?? {}),
      author_name: null,
      author_avatar: null,
      metadata: updated.metadata ?? null,
      ...citation,
    });

    // The notice names a message only of the room it goes to: the message must be in this room, and a room recorded
    // beside the citation, if any, must be this room too. Otherwise it names none.
    const ownMessage = messageSpaceId === spaceId && (recordedSpaceId === null || recordedSpaceId === spaceId);
    const emitSpaces = new Set<string>([spaceId]);
    const homeSpaceId = updated.space_id ?? updated.origin_space_id;
    if (homeSpaceId) emitSpaces.add(homeSpaceId);
    for (const targetSpaceId of emitSpaces) {
      const targetMessageId = targetSpaceId === spaceId && ownMessage ? citation.source_message_id : null;
      void emitKnowledgeChange('knowledge:updated', targetSpaceId, updated, targetMessageId);
    }

    return c.json(result);
  } catch (err) {
    console.error('Failed to update knowledge entry:');
    return c.json({ error: 'Failed to update entry', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/spaces/:spaceId/knowledge/:id — soft delete
knowledgeRoutes.delete('/:spaceId/knowledge/:id', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('spaceId');
    const entryId = c.req.param('id');

    const isMember = await requireSpaceMembership(spaceId, user.id, user.org_id);
    if (!isMember) {
      return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    }

    const [deleted] = await db.update(wikiPages)
      .set({ is_deleted: true })
      .where(and(
        eq(wikiPages.id, entryId),
        eq(wikiPages.org_id, user.org_id),
        wikiPageRelevantToSpaceCondition(spaceId, user.org_id)!,
        writableWikiPageCondition(user.id, user.org_id),
        eq(wikiPages.is_deleted, false),
        // W2-AI-001: a guest never writes team-wide (org) memory.
        ...(isGuestRole(user.role) ? [ne(wikiPages.scope, 'org')] : []),
      ))
      .returning();

    if (!deleted) {
      return c.json({ error: 'Entry not found', code: 'NOT_FOUND' }, 404);
    }

    const emitSpaces = new Set<string>([spaceId]);
    const homeSpaceId = deleted.space_id ?? deleted.origin_space_id;
    if (homeSpaceId) emitSpaces.add(homeSpaceId);
    for (const targetSpaceId of emitSpaces) {
      void emitKnowledgeChange('knowledge:deleted', targetSpaceId, deleted);
    }

    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to delete knowledge entry:');
    return c.json({ error: 'Failed to delete entry', code: 'INTERNAL_ERROR' }, 500);
  }
});

async function handleKnowledgeSearch(c: Context, spaceId?: string) {
  try {
    const user = c.get('user');
    const query = c.req.query('q') || '';
    const typeFilter = c.req.query('type');

    if (spaceId !== undefined) {
      const canRead = await canReadSpace(spaceId, user.id, user.org_id);
      if (!canRead) {
        return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
      }
    }

    if (!query) {
      return c.json({ entries: [] });
    }

    const pattern = `%${escapeSearchLike(query)}%`;
    const conditions: any[] = [
      eq(wikiPages.org_id, user.org_id),
      eq(wikiPages.is_deleted, false),
      visibleWikiPageCondition(user.id, user.org_id),
      or(ilike(wikiPages.title, pattern), ilike(wikiPages.content, pattern)),
    ];

    if (spaceId !== undefined) {
      conditions.push(wikiPageRelevantToSpaceCondition(spaceId, user.org_id)!);
    }

    if (typeFilter) {
      const wikiType = LEGACY_TO_WIKI[typeFilter] || (WIKI_TYPES.includes(typeFilter as WikiType) ? typeFilter : null);
      if (wikiType) {
        conditions.push(eq(wikiPages.type, wikiType as any));
      }
    }

    const viewer = await peopleViewer(user.org_id, user.id);
    const latestCitation = latestVisibleMessageCitationSubquery(user.id, user.org_id);

    const entries = await db
      .select({
        id: wikiPages.id,
        type: wikiPages.type,
        title: wikiPages.title,
        content: wikiPages.content,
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
        user_id: guardedPersonFieldSql(viewer, wikiPages.user_id),
        slug: wikiPages.slug,
        scope: wikiPages.scope,
        metadata: wikiPages.metadata,
        source_message_id: latestCitation.source_message_id,
        source_space_id: latestCitation.source_space_id,
        created_at: wikiPages.created_at,
        updated_at: wikiPages.updated_at,
        space_name: guardedSpaceNameSql(user.id, wikiPages.space_id, user.org_id, spaces.name),
        author_name: guardedPersonFieldSql(viewer, wikiPages.user_id, users.name),
        author_avatar: sql<string | null>`NULL`,
      })
      .from(wikiPages)
      .leftJoin(users, eq(wikiPages.user_id, users.id))
      .leftJoin(spaces, and(eq(wikiPages.space_id, spaces.id), eq(spaces.org_id, user.org_id)))
      .leftJoinLateral(latestCitation, sql`true`)
      .where(and(...conditions))
      .orderBy(desc(wikiPages.updated_at))
      .limit(20);

    return c.json({ entries: entries.map(toKnowledgeEntry) });
  } catch (err) {
    console.error('Failed to search knowledge:');
    return c.json({ error: 'Failed to search', code: 'INTERNAL_ERROR' }, 500);
  }
}

// GET /api/spaces/:spaceId/knowledge/search — search entries relevant to a space
knowledgeRoutes.get('/:spaceId/knowledge/search', (c) => handleKnowledgeSearch(c, c.req.param('spaceId')));

// GET /api/spaces/knowledge/search — legacy cross-space visible search endpoint
knowledgeRoutes.get('/knowledge/search', (c) => handleKnowledgeSearch(c));
