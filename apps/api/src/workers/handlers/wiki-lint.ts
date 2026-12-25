import { logId, logNumber } from '../../lib/log-metadata.js';
// Handler: wiki-lint — daily health check for wiki pages
// Notes orphaned pages, stale content, low-confidence entries, and contradictions in
// wiki_ops_log for review. It never changes or removes a page; it brings back
// the pages that earlier versions of it removed.
import type { JobData } from '../types.js';
import { db } from '../../lib/db.js';
import { wikiPages, wikiLinks, wikiCitations, wikiOpsLog } from '@deft/db/schema';
import { eq, and, sql, lt, desc, gt, inArray, type SQL } from 'drizzle-orm';
import { llm } from '../../lib/llm.js';
import { getOrgAIConfig } from '../../lib/org-ai-config.js';

export async function handleWikiLint(job: JobData): Promise<void> {
  console.log('[wiki-lint] Starting daily wiki health check');

  // The notes of this run have the time it started, so the pages that come back stand above them in Activity.
  const startedAt = String((await db.execute(sql`SELECT localtimestamp::text AS now`)).rows[0]!.now);

  // First bring back what earlier versions of this check removed, also in an org with no page left
  let totalRestored = 0;
  const orgsWithDeletedPages = await db.selectDistinct({ org_id: wikiPages.org_id })
    .from(wikiPages)
    .where(eq(wikiPages.is_deleted, true));
  for (const { org_id } of orgsWithDeletedPages) {
    try {
      totalRestored += await restoreRemovedPages(org_id);
    } catch (err) {
      console.error(`[wiki-lint] Error restoring pages of org ${logId(org_id)}:`);
    }
  }

  // Run lint for each org that has wiki pages
  const orgIds = await db.selectDistinct({ org_id: wikiPages.org_id })
    .from(wikiPages)
    .where(eq(wikiPages.is_deleted, false));

  let totalOrphaned = 0;
  let totalStale = 0;
  let totalLowConfidence = 0;
  let totalContradictions = 0;

  for (const { org_id } of orgIds) {
    try {
      const results = await lintOrg(org_id, startedAt);
      totalOrphaned += results.orphaned;
      totalStale += results.stale;
      totalLowConfidence += results.lowConfidence;
      totalContradictions += results.contradictions;
    } catch (err) {
      console.error(`[wiki-lint] Error linting org ${logId(org_id)}:`);
    }
  }

  console.log(`[wiki-lint] Complete — restored: ${logNumber(totalRestored)}, orphaned: ${logNumber(totalOrphaned)}, stale: ${logNumber(totalStale)}, low-confidence: ${logNumber(totalLowConfidence)}, contradictions: ${logNumber(totalContradictions)}`);
}

/** The most pages that come back in one org in one run; the others follow in the next runs. */
const RESTORE_LIMIT = 500;

/**
 * Earlier versions of this check deleted pages with a low confidence and noted it as 'decayed'.
 * A deleted page whose latest entry is that note comes back as it was, once: the entry
 * written here is then its latest one, so a page somebody deletes afterwards stays deleted.
 *
 * Two deletes write no entry: taking over an agent (agent-ownership.ts) and the room's
 * knowledge panel (routes/knowledge.ts). Both also move updated_at, on a page that is
 * already deleted too, so a page changed after its note stays deleted. The removal set
 * updated_at just before its note; the 5 seconds allow for the clocks of app and database.
 * updated_at was written in UTC, the note's created_at in the time zone of the session.
 *
 * A starting entry (upgrade 171.4) does not count as the latest: it says which version the
 * readers of a page start with, not that somebody touched the page.
 */
async function restoreRemovedPages(orgId: string): Promise<number> {
  return db.transaction(async (tx) => {
    // A second worker waits here, and then reads what this one wrote.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`wiki-lint-restore:${orgId}`}, 0))`);
    // Each join below is on equal ids, so a hash or merge join always fits. When the table statistics are older than the
    // pages, the planner expects one row and picks nested loops, which can read the whole log again for each page.
    await tx.execute(sql`SET LOCAL enable_nestloop = off`);
    const untouchedSince = (removedAt: SQL) => sql`page.updated_at AT TIME ZONE 'UTC' <= ${removedAt} + INTERVAL '5 seconds'`;
    const restored = await tx.execute(sql`
      WITH latest AS (
        SELECT DISTINCT ON (entry.page_id) entry.page_id, entry.removal,
          entry.created_at AT TIME ZONE current_setting('TimeZone') AS removed_at
        FROM (
          SELECT log.page_id, log.created_at,
            (log.operation = 'lint' AND log.performed_by = 'system' AND log.details->>'issue' = 'decayed') IS TRUE AS removal
          FROM wiki_ops_log log
          WHERE log.org_id = ${orgId}
            AND log.page_id IN (SELECT id FROM wiki_pages WHERE org_id = ${orgId} AND is_deleted = true)
            AND (log.operation = 'update' AND log.performed_by = 'system' AND log.details->'changed_fields' @> '["scope"]'::jsonb) IS NOT TRUE
        ) entry
        ORDER BY entry.page_id, entry.created_at DESC, entry.removal
      ), removed AS (
        SELECT latest.page_id, latest.removed_at
        FROM latest JOIN wiki_pages page ON page.id = latest.page_id AND page.org_id = ${orgId}
        WHERE latest.removal AND ${untouchedSince(sql`latest.removed_at`)}
        ORDER BY latest.removed_at, latest.page_id
        LIMIT ${RESTORE_LIMIT}
      ), restored AS (
        UPDATE wiki_pages page SET is_deleted = false
        FROM removed
        WHERE page.id = removed.page_id AND page.org_id = ${orgId}
          AND page.is_deleted = true AND ${untouchedSince(sql`removed.removed_at`)}
        RETURNING page.id, page.title
      )
      INSERT INTO wiki_ops_log (id, org_id, operation, page_id, details, performed_by)
      SELECT gen_random_uuid()::text, ${orgId}, 'lint', restored.id,
        jsonb_build_object('issue', 'restored', 'message', 'Page "' || restored.title || '" is back. The daily check had removed it for its low confidence.'),
        'system'
      FROM restored
      RETURNING id
    `);
    return restored.rows.length;
  });
}

async function lintOrg(orgId: string, startedAt: string): Promise<{
  orphaned: number;
  stale: number;
  lowConfidence: number;
  contradictions: number;
}> {
  let orphaned = 0;
  let stale = 0;
  let lowConfidence = 0;
  let contradictions = 0;

  // A page stays as it is until somebody edits it, so each kind of note is written once in 90 days, not every night.
  // The counts are of the pages found, noted before or not.
  const noted = new Set((await db.selectDistinct({ pageId: wikiOpsLog.page_id, issue: sql<string>`${wikiOpsLog.details}->>'issue'` })
    .from(wikiOpsLog)
    .where(and(
      eq(wikiOpsLog.org_id, orgId),
      eq(wikiOpsLog.operation, 'lint'),
      inArray(sql`${wikiOpsLog.details}->>'issue'`, ['orphaned', 'stale', 'low_confidence']),
      gt(wikiOpsLog.created_at, sql`NOW() - INTERVAL '90 days'`),
    ))).map((note) => `${note.issue}:${note.pageId}`));
  const writeNote = async (pageId: string, issue: 'orphaned' | 'stale' | 'low_confidence', message: string) => {
    if (noted.has(`${issue}:${pageId}`)) return;
    await db.insert(wikiOpsLog).values({
      org_id: orgId,
      operation: 'lint',
      page_id: pageId,
      details: { issue, message },
      performed_by: 'system',
      created_at: sql`${startedAt}::timestamp`,
    });
  };

  // 1. Find orphaned pages — no inbound or outbound links
  const orphanedPages = await db.execute(sql`
    SELECT wp.id, wp.title, wp.slug
    FROM wiki_pages wp
    WHERE wp.org_id = ${orgId}
      AND wp.is_deleted = false
      AND NOT EXISTS (
        SELECT 1 FROM wiki_links wl
        WHERE wl.source_page_id = wp.id OR wl.target_page_id = wp.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM wiki_citations wc
        WHERE wc.page_id = wp.id
      )
  `);

  const orphanRows = (orphanedPages as any).rows ?? orphanedPages;
  if (Array.isArray(orphanRows) && orphanRows.length > 0) {
    orphaned = orphanRows.length;
    for (const page of orphanRows) {
      await writeNote(page.id, 'orphaned', `Page "${page.title}" has no links to or from other pages`);
    }
  }

  // 2. Find stale pages — not updated in 90+ days AND confidence < 0.7
  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  const stalePages = await db.select({ id: wikiPages.id, title: wikiPages.title, confidence: wikiPages.confidence })
    .from(wikiPages)
    .where(and(
      eq(wikiPages.org_id, orgId),
      eq(wikiPages.is_deleted, false),
      lt(wikiPages.updated_at, ninetyDaysAgo),
      lt(wikiPages.confidence, 0.7),
    ));

  for (const page of stalePages) {
    stale++;
    await writeNote(page.id, 'stale', `Page "${page.title}" is stale (not updated in 90+ days, confidence ${page.confidence})`);
  }

  // 3. Flag low-confidence pages (< 0.5) for review, except reversed decisions:
  // reversing a decision sets confidence=0.2 and adds the 'reversed' tag, so it is low on purpose.
  const lowConfPages = await db.select({ id: wikiPages.id, title: wikiPages.title, confidence: wikiPages.confidence })
    .from(wikiPages)
    .where(and(
      eq(wikiPages.org_id, orgId),
      eq(wikiPages.is_deleted, false),
      lt(wikiPages.confidence, 0.5),
      sql`NOT COALESCE(${wikiPages.type} = 'decision' AND 'reversed' = ANY(${wikiPages.tags}), false)`,
    ));

  for (const page of lowConfPages) {
    lowConfidence++;
    await writeNote(page.id, 'low_confidence', `Page "${page.title}" has low confidence (${page.confidence}) — consider reviewing`);
  }

  // 4. Contradiction detection — compare linked pages for conflicting claims
  try {
    // Get pages that are linked to each other
    const linkedPairs = await db.execute(sql`
      SELECT
        wp1.id as page1_id, wp1.title as page1_title, wp1.slug as page1_slug,
        wp1.content as page1_content,
        wp2.id as page2_id, wp2.title as page2_title, wp2.slug as page2_slug,
        wp2.content as page2_content,
        localtimestamp::text as read_at
      FROM wiki_links wl
      JOIN wiki_pages wp1 ON wl.source_page_id = wp1.id AND wp1.is_deleted = false
      JOIN wiki_pages wp2 ON wl.target_page_id = wp2.id AND wp2.is_deleted = false
      WHERE wl.org_id = ${orgId}
      LIMIT 20
    `);

    const pairs = ((linkedPairs as any).rows ?? linkedPairs) as any[];
    if (Array.isArray(pairs) && pairs.length > 0) {
      // Batch pairs into groups of 5 for a single LLM call
      const batchSize = Math.min(pairs.length, 5);
      const batch = pairs.slice(0, batchSize);

      const pairDescriptions = batch.map((p: any, i: number) =>
        `Pair ${i + 1}:\n  Page A: "${p.page1_title}" — ${(p.page1_content as string).slice(0, 300)}\n  Page B: "${p.page2_title}" — ${(p.page2_content as string).slice(0, 300)}`
      ).join('\n\n');

      const prompt = `You are a wiki consistency checker. Review these linked wiki page pairs and identify any CONTRADICTIONS — where one page makes a claim that conflicts with another.

${pairDescriptions}

Rules:
- Only flag genuine contradictions (one says X, another says not-X or something incompatible).
- Differences in scope or detail are NOT contradictions.
- Return ONLY valid JSON array (no markdown fencing).
- Each item: {"pair": 1, "page_a": "slug", "page_b": "slug", "description": "what contradicts"}
- Return [] if no contradictions found.`;

      const orgConfig = await getOrgAIConfig(orgId);
      const response = await llm({
        task: 'extract',
        messages: [{ role: 'user', content: prompt }],
        maxTokens: 400,
        orgConfig,
      });

      const text = response.text.trim();
      const jsonMatch = text.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const found: { pair: number; page_a: string; page_b: string; description: string }[] = JSON.parse(jsonMatch[0]);
        for (const c of found) {
          const pair = batch[c.pair - 1];
          if (!pair) continue;
          contradictions++;
          await db.insert(wikiOpsLog).values({
            org_id: orgId,
            operation: 'contradiction',
            page_id: pair.page1_id,
            details: {
              issue: 'contradiction',
              page_a: { id: pair.page1_id, title: pair.page1_title, slug: pair.page1_slug },
              page_b: { id: pair.page2_id, title: pair.page2_title, slug: pair.page2_slug },
              description: c.description,
            },
            performed_by: 'system',
            // It is about the pages as they were read, before the wait for the model.
            created_at: sql`${pair.read_at}::timestamp`,
          });
        }
      }
    }
  } catch (err) {
    console.warn('[wiki-lint] Contradiction detection failed:');
  }

  return { orphaned, stale, lowConfidence, contradictions };
}
