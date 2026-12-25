import { Hono } from 'hono';
import { eq, and, desc, ilike, sql } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { wikiOpsLog, wikiPages } from '@deft/db/schema';
import { visibleWikiPageCondition } from '../lib/wiki-visibility.js';
import { GUEST_ORG_MEMORY_CODE, GUEST_ORG_MEMORY_ERROR, canWriteMemoryScope } from '../lib/guest-org-memory.js';
import { guardedSpaceIdSql, readableSpaceIdsSubquerySql } from '../lib/wiki-provenance.js';

export const decisionRoutes = new Hono();

// GET /api/decisions — list decisions for the org (backed by wiki_pages type='decision')
decisionRoutes.get('/', async (c) => {
  const user = c.get('user');
  const query = c.req.query('query');
  const spaceId = c.req.query('space_id');
  const page = parseInt(c.req.query('page') || '1', 10);
  const limit = Math.min(parseInt(c.req.query('limit') || '20', 10), 100);
  const offset = (page - 1) * limit;

  const conditions: any[] = [
    eq(wikiPages.org_id, user.org_id),
    eq(wikiPages.type, 'decision'),
    eq(wikiPages.is_deleted, false),
    visibleWikiPageCondition(user.id),
  ];

  if (query) {
    conditions.push(
      sql`(${ilike(wikiPages.title, `%${query}%`)} OR ${ilike(wikiPages.content, `%${query}%`)})`,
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
        visibleWikiPageCondition(user.id),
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

  const [existing] = await db
    .select({ id: wikiPages.id, tags: wikiPages.tags, scope: wikiPages.scope })
    .from(wikiPages)
    .where(
      and(
        eq(wikiPages.id, id),
        eq(wikiPages.org_id, user.org_id),
        eq(wikiPages.type, 'decision'),
        eq(wikiPages.is_deleted, false),
        visibleWikiPageCondition(user.id),
      ),
    )
    .limit(1);

  if (!existing) {
    return c.json({ error: 'Decision not found', code: 'NOT_FOUND' }, 404);
  }
  // W2-AI-001: a guest never writes team-wide (org) memory.
  if (!canWriteMemoryScope(user.role, existing.scope)) {
    return c.json({ error: GUEST_ORG_MEMORY_ERROR, code: GUEST_ORG_MEMORY_CODE }, 403);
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
    return c.json({ error: 'No valid fields to update', code: 'VALIDATION_ERROR' }, 400);
  }

  updates.updated_at = new Date();

  const wasReversed = (existing.tags ?? []).includes('reversed');
  const isReversed = ((updates.tags as string[] | undefined) ?? existing.tags ?? []).includes('reversed');
  await db.transaction(async (tx) => {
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
  });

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
    .where(eq(wikiPages.id, id))
    .limit(1);

  if (!updated) {
    return c.json({ error: 'Decision not found after update', code: 'NOT_FOUND' }, 404);
  }
  return c.json({
    ...updated,
    is_reversed: (updated.tags ?? []).includes('reversed'),
  });
});
