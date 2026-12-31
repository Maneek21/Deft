import { Hono } from 'hono';
import { eq, and, desc, sql } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { wikiOpsLog, wikiPages } from '@deft/db/schema';
import { visibleWikiPageCondition } from '../lib/wiki-visibility.js';
import { GUEST_ORG_MEMORY_CODE, GUEST_ORG_MEMORY_ERROR, canWriteMemoryScope } from '../lib/guest-org-memory.js';
import { guardedSpaceIdSql, readableSpaceIdsSubquerySql } from '../lib/wiki-provenance.js';

export const decisionRoutes = new Hono();

const MAX_PAGE = 1000;

function parseBoundedPagination(rawPage: string | undefined, rawLimit: string | undefined, defaultLimit: number) {
  const parsedPage = Number.parseInt(rawPage || '1', 10);
  const page = Number.isFinite(parsedPage) && parsedPage >= 1 ? Math.min(parsedPage, MAX_PAGE) : 1;
  const parsedLimit = Number.parseInt(rawLimit || String(defaultLimit), 10);
  const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(parsedLimit, 100) : defaultLimit;
  return { page, limit, offset: (page - 1) * limit };
}

// GET /api/decisions — list decisions for the org (backed by wiki_pages type='decision')
decisionRoutes.get('/', async (c) => {
  const user = c.get('user');
  const query = c.req.query('query')?.trim();
  const spaceId = c.req.query('space_id');
  const { page, limit, offset } = parseBoundedPagination(c.req.query('page'), c.req.query('limit'), 20);

  const conditions: any[] = [
    eq(wikiPages.org_id, user.org_id),
    eq(wikiPages.type, 'decision'),
    eq(wikiPages.is_deleted, false),
    visibleWikiPageCondition(user.id, user.org_id),
  ];

  if (query) {
    conditions.push(
      sql`${wikiPages}.search_vector @@ plainto_tsquery('english', ${query})`,
    );
  }

  if (spaceId) {
    conditions.push(
      eq(wikiPages.space_id, spaceId),
      sql`${wikiPages.space_id} IN (${readableSpaceIdsSubquerySql(user.id, user.org_id)})`,
    );
  }

  const results = await db
    .select({
      id: wikiPages.id,
      decision_text: wikiPages.title,
      space_id: guardedSpaceIdSql(user.id, wikiPages.space_id, user.org_id),
      tags: wikiPages.tags,
      confidence: wikiPages.confidence,
      // is_reversed derived: 'reversed' in tags. A low confidence alone does not reverse a decision.
      created_at: wikiPages.created_at,
      updated_at: wikiPages.updated_at,
    })
    .from(wikiPages)
    .where(and(...conditions))
    .orderBy(desc(wikiPages.created_at))
    .limit(limit)
    .offset(offset);

  // Map to stable response shape (consumers expect is_reversed boolean)
  const decisions = results.map((r) => ({
    ...r,
    is_reversed: (r.tags ?? []).includes('reversed'),
  }));

  return c.json({ decisions, page, limit });
});

// GET /api/decisions/:id — get single decision
decisionRoutes.get('/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');

  const [row] = await db
    .select({
      id: wikiPages.id,
      decision_text: wikiPages.title,
      space_id: guardedSpaceIdSql(user.id, wikiPages.space_id, user.org_id),
      tags: wikiPages.tags,
      confidence: wikiPages.confidence,
      created_at: wikiPages.created_at,
      updated_at: wikiPages.updated_at,
    })
    .from(wikiPages)
    .where(
      and(
        eq(wikiPages.id, id),
        eq(wikiPages.org_id, user.org_id),
        eq(wikiPages.type, 'decision'),
        eq(wikiPages.is_deleted, false),
        visibleWikiPageCondition(user.id, user.org_id),
      ),
    )
    .limit(1);

  if (!row) {
    return c.json({ error: 'Decision not found', code: 'NOT_FOUND' }, 404);
  }

  return c.json({
    ...row,
    is_reversed: (row.tags ?? []).includes('reversed'),
  });
});

// PATCH /api/decisions/:id — mark as reversed / re-activate (updates wiki_pages)
decisionRoutes.patch('/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const body = await c.req.json();

  // The decision is read and changed under one lock: two changes at the same time follow each other.
  const refusal = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: wikiPages.id, tags: wikiPages.tags, scope: wikiPages.scope })
      .from(wikiPages)
      .where(
        and(
          eq(wikiPages.id, id),
          eq(wikiPages.org_id, user.org_id),
          eq(wikiPages.type, 'decision'),
          eq(wikiPages.is_deleted, false),
          visibleWikiPageCondition(user.id, user.org_id),
        ),
      )
      .limit(1)
      .for('no key update');

    if (!existing) {
      return { status: 404, body: { error: 'Decision not found', code: 'NOT_FOUND' } } as const;
    }
    // W2-AI-001: a guest never writes team-wide (org) memory.
    if (!canWriteMemoryScope(user.role, existing.scope)) {
      return { status: 403, body: { error: GUEST_ORG_MEMORY_ERROR, code: GUEST_ORG_MEMORY_CODE } } as const;
    }

    const updates: Record<string, any> = {};

    if (typeof body.is_reversed === 'boolean') {
      if (body.is_reversed) {
        // The tag alone says that it was taken back: how sure the decision was stays as it is.
        const currentTags: string[] = existing.tags ?? [];
        updates.tags = currentTags.includes('reversed')
          ? currentTags
          : [...currentTags, 'reversed'];
      } else {
        const currentTags: string[] = existing.tags ?? [];
        updates.tags = currentTags.filter((t) => t !== 'reversed');
      }
    }

    if (body.tags !== undefined) {
      // Union provided tags with existing (after applying is_reversed mutation above)
      const base: string[] = updates.tags ?? existing.tags ?? [];
      const incoming: string[] = body.tags;
      const merged = Array.from(new Set([...base, ...incoming]));
      updates.tags = merged;
    }

    if (Object.keys(updates).length === 0) {
      return { status: 400, body: { error: 'No valid fields to update', code: 'VALIDATION_ERROR' } } as const;
    }

    updates.updated_at = new Date();

    const wasReversed = (existing.tags ?? []).includes('reversed');
    const isReversed = ((updates.tags as string[] | undefined) ?? existing.tags ?? []).includes('reversed');
    await tx
      .update(wikiPages)
      .set(updates)
      .where(and(eq(wikiPages.id, id), eq(wikiPages.org_id, user.org_id)));
    if (isReversed !== wasReversed) {
      await tx.insert(wikiOpsLog).values({
        org_id: user.org_id,
        operation: isReversed ? 'reverse' : 'reactivate',
        page_id: id,
        performed_by: user.id,
      });
    }
    return null;
  });
  if (refusal) return c.json(refusal.body, refusal.status);

  const [updated] = await db
    .select({
      id: wikiPages.id,
      decision_text: wikiPages.title,
      space_id: guardedSpaceIdSql(user.id, wikiPages.space_id, user.org_id),
      tags: wikiPages.tags,
      confidence: wikiPages.confidence,
      created_at: wikiPages.created_at,
      updated_at: wikiPages.updated_at,
    })
    .from(wikiPages)
    .where(and(eq(wikiPages.id, id), eq(wikiPages.org_id, user.org_id)))
    .limit(1);

  if (!updated) {
    return c.json({ error: 'Decision not found after update', code: 'NOT_FOUND' }, 404);
  }
  return c.json({
    ...updated,
    is_reversed: (updated.tags ?? []).includes('reversed'),
  });
});
