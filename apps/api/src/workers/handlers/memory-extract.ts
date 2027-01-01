import { cutText } from '../../lib/plain-text.js';
import { logId } from '../../lib/log-metadata.js';
// Handler: memory-extract — extracts memorable facts and decisions from classified messages
// and stores them as wiki pages (LLM Wiki pattern).
import type { JobData } from '../types.js';
import { db } from '../../lib/db.js';
import { lockWikiPageForLinkWrite } from '../../lib/wiki-page-link-lock.js';
import { guardNewWikiPageSlug, insertWikiPageWithRetry } from '../../lib/wiki-page-slug.js';
import { messages, wikiPages, wikiLinks, wikiCitations, wikiOpsLog, wikiPageVersions } from '@deft/db/schema';
import { eq, and, desc, sql, inArray } from 'drizzle-orm';
import { picturesAsLinks } from '../../lib/defty-pictures.js';
import { llm } from '../../lib/llm.js';
import { getOrgAIConfig, type OrgAIConfigRuntime } from '../../lib/org-ai-config.js';
import { enqueue, QUEUE_NAMES } from '../../lib/queues.js';
import { emitKnowledgeChange as emitRoomKnowledgeChange, type KnowledgeChangePage } from '../../lib/knowledge-events.js';

interface MemoryExtractJobData {
  messageId: string;
  spaceId: string;
  content: string;
  orgId: string;
  userId: string;
  facts: string[];
  decision: string | null;
}

interface WikiIngestResult {
  action: 'create' | 'update';
  slug?: string;        // for update: which page to update
  title?: string;       // for create: new page title
  type?: string;        // for create: page type
  content?: string;     // page content (full for create, appended text for update)
  summary?: string;     // one-liner summary
  related_slugs?: string[];
}

async function readMockWikiAction(): Promise<WikiIngestResult | null> {
  const testGlobal = globalThis as typeof globalThis & {
    __mockMemoryExtractResult?: unknown;
    __mockAnthropicResponse?: unknown;
    __mockAnthropicResponseNoAgMem?: unknown;
  };
  const factory =
    typeof testGlobal.__mockMemoryExtractResult === 'function'
      ? testGlobal.__mockMemoryExtractResult
      : typeof testGlobal.__mockAnthropicResponse === 'function'
        ? testGlobal.__mockAnthropicResponse
        : typeof testGlobal.__mockAnthropicResponseNoAgMem === 'function'
          ? testGlobal.__mockAnthropicResponseNoAgMem
          : null;

  if (!factory) return null;

  const raw = await (factory as () => unknown | Promise<unknown>)();
  if (raw && typeof raw === 'object' && 'action' in raw) {
    return raw as WikiIngestResult;
  }

  let text = '';
  if (typeof raw === 'string') {
    text = raw;
  } else if (raw && typeof raw === 'object') {
    const response = raw as {
      text?: () => Promise<string>;
      json?: () => Promise<unknown>;
    };
    if (typeof response.json === 'function') {
      const body = await response.json();
      const content = (body as any)?.content;
      if (Array.isArray(content)) {
        text = content.map((block) => block?.text).filter(Boolean).join('\n');
      } else {
        text = JSON.stringify(body);
      }
    } else if (typeof response.text === 'function') {
      const body = await response.text();
      try {
        const parsed = JSON.parse(body);
        const content = parsed?.content;
        text = Array.isArray(content)
          ? content.map((block) => block?.text).filter(Boolean).join('\n')
          : body;
      } catch {
        text = body;
      }
    }
  }

  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;
  return JSON.parse(jsonMatch[0]) as WikiIngestResult;
}

function emitKnowledgeChange(
  event: 'knowledge:created' | 'knowledge:updated',
  page: KnowledgeChangePage,
  messageId: string,
  sourceSpaceId?: string,
): void {
  // The room hears which page, never the page, and only one it may read (lib/knowledge-events.ts).
  void emitRoomKnowledgeChange(event, sourceSpaceId, page, messageId);
}

/**
 * Compute Jaccard-like token overlap between two strings after stripping
 * non-alphanumerics and lowercasing. Returns a fraction in [0, 1].
 */
function tokenOverlap(a: string, b: string): number {
  const norm = (s: string) =>
    new Set(
      s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((t) => t.length >= 3),
    );
  const A = norm(a);
  const B = norm(b);
  if (A.size === 0 || B.size === 0) return 0;
  let intersection = 0;
  for (const t of A) if (B.has(t)) intersection += 1;
  const union = A.size + B.size - intersection;
  return intersection / union;
}

/**
 * Classifier defense-in-depth: Haiku sometimes returns the decision verbatim
 * in `memorable_facts` too, causing duplicate wiki pages per chat message.
 * Drop any fact whose token overlap with the decision exceeds the threshold.
 */
export function dedupeFactsAgainstDecision(
  facts: string[],
  decision: string | null,
): string[] {
  if (!decision) return facts;
  const threshold = 0.5;
  return facts.filter((f) => tokenOverlap(f, decision) < threshold);
}

/**
 * Return true if the fact text looks like a commitment/pledge.
 * Uses a lightweight keyword heuristic — fast, no LLM round-trip needed.
 */
function isCommitmentFact(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    /\bwill\s+(do|fix|handle|address|look|follow|check|send|get|make|finish|complete|review|update|reach)\b/.test(lower) ||
    /\bcommitt?ed?\s+to\b/.test(lower) ||
    /\bagreed?\s+to\b/.test(lower) ||
    /\bpromised?\s+to\b/.test(lower) ||
    /\btaking\s+ownership\b/.test(lower) ||
    /\baction\s+item\b/.test(lower) ||
    /\bfollowing?\s+up\b/.test(lower) ||
    /\bresponsible\s+for\b/.test(lower) ||
    /\bowing\s+to\b/.test(lower)
  );
}

/**
 * Generate a kebab-case slug from a title.
 */
function slugify(title: string): string {
  return title.toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
}

/**
 * Ask Haiku whether to create a new wiki page or update an existing one.
 */
async function decideWikiAction(
  fact: string,
  isDecision: boolean,
  existingPages: { title: string; slug: string; summary: string | null; type: string }[],
  orgConfig: OrgAIConfigRuntime,
): Promise<WikiIngestResult> {
  const mockedAction = await readMockWikiAction();
  if (mockedAction) return mockedAction;

  const pageList = existingPages.length > 0
    ? existingPages.map(p => `- "${p.title}" (slug: ${p.slug}, type: ${p.type})${p.summary ? ': ' + p.summary : ''}`).join('\n')
    : '(no existing pages)';

  const prompt = `You are a wiki knowledge manager. Given a new ${isDecision ? 'decision' : 'fact'} extracted from a team chat message, decide whether to UPDATE an existing wiki page or CREATE a new one.

New ${isDecision ? 'decision' : 'fact'}: "${fact}"

Existing wiki pages:
${pageList}

Rules:
- UPDATE if an existing page covers the same topic, entity, or concept. Return the slug of that page and the text to APPEND to it.
- CREATE if this is a genuinely new topic. Return a title, slug, type, full content, and summary.
- For type, choose from: concept, entity, decision, resource, procedure, preference, fact
- ${isDecision ? 'Decisions should use type "decision".' : 'Choose the most specific type that fits.'}
- For related_slugs, list slugs of existing pages that are related to this fact (0-3 max).
- Keep content concise but informative. Use markdown.
- Summary should be one sentence max.

Return ONLY valid JSON (no markdown fencing):
For UPDATE: {"action":"update","slug":"existing-slug","content":"Text to append","related_slugs":["slug1"]}
For CREATE: {"action":"create","title":"Page Title","slug":"page-slug","type":"fact","content":"Full content","summary":"One-liner","related_slugs":["slug1"]}`;

  try {
    const response = await llm({
      task: 'extract',
      messages: [{ role: 'user', content: prompt }],
      maxTokens: 500,
      orgConfig,
    });

    // Parse JSON from response
    const text = response.text.trim();
    // Try to extract JSON even if wrapped in code fences
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      console.warn('[memory-extract] LLM returned non-JSON, falling back to create:');
      return fallbackCreate(fact, isDecision);
    }

    const result = JSON.parse(jsonMatch[0]) as WikiIngestResult;

    // Validate required fields
    if (result.action === 'create' && (!result.title || !result.content)) {
      return fallbackCreate(fact, isDecision);
    }
    if (result.action === 'update' && (!result.slug || !result.content)) {
      return fallbackCreate(fact, isDecision);
    }

    return result;
  } catch (err) {
    console.error('[memory-extract] LLM call failed, using fallback:');
    return fallbackCreate(fact, isDecision);
  }
}

/**
 * Fallback: create a simple wiki page without LLM assistance.
 */
function fallbackCreate(fact: string, isDecision: boolean): WikiIngestResult {
  const title = fact.length > 60 ? fact.slice(0, 57) + '...' : fact;
  return {
    action: 'create',
    title,
    slug: slugify(title),
    type: isDecision ? 'decision' : 'fact',
    content: fact,
    summary: fact.length > 100 ? fact.slice(0, 97) + '...' : fact,
    related_slugs: [],
  };
}

/**
 * Execute the wiki ingest: create or update a page based on the LLM decision.
 * spaceId is the origin space — stored as a hint on the page so the in-chat
 * knowledge panel can surface pages extracted from that space's conversation.
 * scope stays 'org' for memory-extracted facts (they are org-wide knowledge).
 */
function isForeignKeyViolation(err: unknown): boolean {
  const anyErr = err as any;
  const cause = anyErr?.cause ?? anyErr;
  return cause?.code === '23503'
    || (typeof anyErr?.message === 'string' && anyErr.message.includes('23503'));
}

async function insertCitationWithProvenanceFallback(values: typeof wikiCitations.$inferInsert): Promise<void> {
  try {
    await db.insert(wikiCitations).values(values);
  } catch (err) {
    if (!isForeignKeyViolation(err)) throw err;
    await db.insert(wikiCitations).values({
      ...values,
      source_space_id: null,
      source_user_id: null,
    });
  }
}

async function executeWikiIngest(
  result: WikiIngestResult,
  orgId: string,
  userId: string,
  messageId: string,
  extraTags: string[] = [],
  referencedUserIds: string[] = [],
  spaceId?: string,
): Promise<string | null> {
  if (result.action === 'update' && result.slug) {
    // Find the existing page
    const [existing] = await db.select()
      .from(wikiPages)
      .where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.slug, result.slug), eq(wikiPages.is_deleted, false)))
      .limit(1);

    if (!existing) {
      // Page not found — fall back to create
      console.warn("[memory-extract] Page \"<redacted>\" not found for update, creating instead");
      result.action = 'create';
      result.title = result.title || result.slug.replace(/-/g, ' ');
      result.type = result.type || 'fact';
      // Fall through to create logic below
    } else {
      // Append new content to existing page
      const updatedContent = picturesAsLinks(existing.content + '\n\n' + result.content, existing.content);
      const updateValues = {
        content: updatedContent,
        previous_content: existing.content,
        // origin_space_id, origin_message_id and origin_user_id are left as
        // they are: where a page came from is set once, when it is made, and
        // this message is added as a citation below. A company page's origin
        // room decides which guests read it, so it never moves to a later room.
        created_via: existing.created_via ?? 'memory_extract',
        version: existing.version + 1,
      };
      await db.update(wikiPages).set(updateValues).where(eq(wikiPages.id, existing.id));

      // Add citation
      await insertCitationWithProvenanceFallback({
        org_id: orgId,
        page_id: existing.id,
        source_type: 'message',
        source_id: messageId,
        source_space_id: spaceId ?? null,
        source_user_id: userId,
        excerpt: result.content!.slice(0, 200),
      });

      // Add new links
      if (result.related_slugs && result.related_slugs.length > 0) {
        await createLinksForPage(existing.id, orgId, result.related_slugs);
      }

      // Log
      await db.insert(wikiOpsLog).values({
        org_id: orgId,
        operation: 'update',
        page_id: existing.id,
        details: { source_message_id: messageId, appended_text: cutText(result.content!, 200) },
        performed_by: 'system',
      });

      console.log("[memory-extract] Updated wiki page \"<redacted>\" (v<redacted>)");
      // The notice names the page only; its reach comes from the stored row.
      emitKnowledgeChange('knowledge:updated', existing, messageId, spaceId);

      // Enqueue embedding regeneration for the updated page.
      try {
        await enqueue(QUEUE_NAMES.AGENT_JOBS, 'embed-content', { source_type: 'wiki_page', source_id: existing.id });
      } catch (err) {
        console.warn(`[memory-extract] failed to enqueue embed-content for wiki_page ${logId(existing.id)} (message ${logId(messageId)})`);
      }

      return existing.slug;
    }
  }

  // CREATE a new page
  if (result.action === 'create') {
    const normalizedSlug = (typeof result.slug === 'string' ? slugify(result.slug) : '')
      || (typeof result.title === 'string' ? slugify(result.title) : '');
    const baseSlug = guardNewWikiPageSlug(normalizedSlug, 'untitled');

    const validTypes = ['concept', 'entity', 'decision', 'resource', 'procedure', 'preference', 'fact'] as const;
    const pageType = validTypes.includes(result.type as any) ? (result.type as typeof validTypes[number]) : 'fact';

    // Build insert values — space_id is an origin hint for the in-chat panel.
    // If the space doesn't exist (FK violation), fall back to null gracefully.
    const insertValues = {
      org_id: orgId,
      scope: 'org' as const, // memory-extracted facts are org-wide knowledge
      space_id: null,
      origin_space_id: spaceId || null,
      origin_message_id: messageId,
      origin_user_id: userId,
      created_via: 'memory_extract',
      type: pageType,
      summary: result.summary || null,
      content: picturesAsLinks(result.content || ''),
      confidence: 0.9, // auto-extracted, slightly below human-created (1.0)
      tags: extraTags.length > 0 ? extraTags : [],
      referenced_user_ids: referencedUserIds.length > 0 ? referencedUserIds : [],
    };

    // The (org_id, slug) unique index arbitrates concurrent creates.
    const page = await insertWikiPageWithRetry(baseSlug, async (slug) => {
      const row = {
        ...insertValues,
        title: result.title || slug.replace(/-/g, ' '),
        slug,
      };
      try {
        return await db.insert(wikiPages)
          .values(row)
          .onConflictDoNothing({ target: [wikiPages.org_id, wikiPages.slug] })
          .returning();
      } catch (err) {
        // FK violation on space_id (e.g. space deleted, test fixture, or non-existent space)
        // Drizzle wraps the pg error — check original cause or message for FK code 23503.
        if (isForeignKeyViolation(err)) {
          console.warn(`[memory-extract] provenance reference missing, creating page without invalid origin FK`);
          return await db.insert(wikiPages)
            .values({
              ...row,
              origin_space_id: null,
              origin_message_id: null,
              origin_user_id: null,
            })
            .onConflictDoNothing({ target: [wikiPages.org_id, wikiPages.slug] })
            .returning();
        }
        throw err;
      }
    });

    // Add citation
    await insertCitationWithProvenanceFallback({
      org_id: orgId,
      page_id: page.id,
      source_type: 'message',
      source_id: messageId,
      source_space_id: spaceId ?? null,
      source_user_id: userId,
      excerpt: result.content!.slice(0, 200),
    });

    // Add links
    if (result.related_slugs && result.related_slugs.length > 0) {
      await createLinksForPage(page.id, orgId, result.related_slugs);
    }

    // Log
    await db.insert(wikiOpsLog).values({
      org_id: orgId,
      operation: 'create',
      page_id: page.id,
      details: { source_message_id: messageId, title: result.title, type: pageType },
      performed_by: 'system',
    });

    console.log("[memory-extract] Created wiki page \"<redacted>\" (type: <redacted>)");
    emitKnowledgeChange('knowledge:created', page, messageId, spaceId);

    // Enqueue embedding generation for the new page.
    try {
      await enqueue(QUEUE_NAMES.AGENT_JOBS, 'embed-content', { source_type: 'wiki_page', source_id: page.id });
    } catch (err) {
      console.warn(`[memory-extract] failed to enqueue embed-content for wiki_page <redacted> (message ${logId(messageId)})`);
    }

    return page.slug;
  }

  return null;
}

/**
 * Create wiki_links from a page to other pages by their slugs.
 */
async function createLinksForPage(pageId: string, orgId: string, slugs: string[]): Promise<void> {
  if (slugs.length === 0) return;

  const targetPages = await db.select({ id: wikiPages.id, slug: wikiPages.slug })
    .from(wikiPages)
    .where(and(
      eq(wikiPages.org_id, orgId),
      eq(wikiPages.is_deleted, false),
      inArray(wikiPages.slug, slugs),
    ));

  await db.transaction(async (tx) => {
    if (!await lockWikiPageForLinkWrite(tx, orgId, pageId)) return;
    for (const target of targetPages) {
      if (target.id === pageId) continue; // no self-links
      await tx.insert(wikiLinks).values({
        org_id: orgId,
        source_page_id: pageId,
        target_page_id: target.id,
      }).onConflictDoNothing();
    }
  });
}

/**
 * Cascade ingest: after a wiki page is created/updated, find related pages
 * and update them to stay consistent. Uses full-text search to pre-filter,
 * then Haiku to decide what to update. (Karpathy LLM Wiki pattern)
 */
async function cascadeIngest(
  triggerPageSlug: string,
  requestedSlug: string,
  newContent: string,
  orgId: string,
  messageId: string,
  orgConfig: OrgAIConfigRuntime,
): Promise<void> {
  try {
    // Pre-filter: find top 20 candidate pages via full-text search
    const searchQuery = newContent.replace(/[^a-zA-Z0-9\s]/g, '').slice(0, 500);
    if (searchQuery.trim().length < 3) return;

    const candidates = await db.select({
      id: wikiPages.id,
      slug: wikiPages.slug,
      title: wikiPages.title,
      summary: wikiPages.summary,
      content: wikiPages.content,
      version: wikiPages.version,
    })
      .from(wikiPages)
      .where(and(
        eq(wikiPages.org_id, orgId),
        eq(wikiPages.is_deleted, false),
        sql`${wikiPages.slug} != ${triggerPageSlug}`,
        // A collision must not turn the originally named page into an update target.
        requestedSlug && requestedSlug !== triggerPageSlug
          ? sql`${wikiPages.slug} != ${requestedSlug}` : undefined,
        sql`search_vector @@ plainto_tsquery('english', ${searchQuery})`,
      ))
      .orderBy(sql`ts_rank(search_vector, plainto_tsquery('english', ${searchQuery})) DESC`)
      .limit(20);

    if (candidates.length === 0) return;

    // Ask Haiku which pages need updating
    const candidateList = candidates.map(p =>
      `- "${p.title}" (slug: ${p.slug}): ${p.summary || p.content.slice(0, 100)}`
    ).join('\n');

    const prompt = `You are a wiki knowledge manager performing cascade updates. A wiki page was just updated with new information. Your job: identify which OTHER existing pages should be updated to stay consistent.

New information added to "${triggerPageSlug}":
"${newContent.slice(0, 1000)}"

Candidate pages that might need updating:
${candidateList}

Rules:
- Only select pages that NEED updating to stay consistent with the new information.
- For each page, provide the TEXT TO APPEND (not a full rewrite).
- If no pages need updating, return an empty array.
- Be conservative — only update pages where the new info is clearly relevant.
- Max 3 pages per cascade.

Return ONLY valid JSON (no markdown fencing):
[{"slug":"page-slug","append_text":"Text to append to the page."}]
Return [] if no updates needed.`;

    const response = await llm({
      task: 'extract',
      messages: [{ role: 'user', content: prompt }],
      maxTokens: 600,
      orgConfig,
    });

    const text = response.text.trim();
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) return;

    const updates: { slug: string; append_text: string }[] = JSON.parse(jsonMatch[0]);
    if (!Array.isArray(updates) || updates.length === 0) return;

    // Apply cascade updates (max 3)
    for (const update of updates.slice(0, 3)) {
      const page = candidates.find(c => c.slug === update.slug);
      if (!page || !update.append_text) continue;

      // Snapshot version before update
      await db.insert(wikiPageVersions).values({
        page_id: page.id,
        version: page.version,
        title: page.title,
        content: page.content,
        summary: page.summary,
        edited_by: 'system',
      }).onConflictDoNothing();

      // Append content
      await db.update(wikiPages).set({
        content: picturesAsLinks(page.content + '\n\n' + update.append_text, page.content),
        previous_content: page.content,
        version: page.version + 1,
      }).where(eq(wikiPages.id, page.id));

      // Log the cascade
      await db.insert(wikiOpsLog).values({
        org_id: orgId,
        operation: 'cascade_update',
        page_id: page.id,
        details: { triggered_by: triggerPageSlug, appended_text: cutText(update.append_text, 200) },
        performed_by: 'system',
      });

      console.log("[cascade-ingest] Updated \"<redacted>\" (triggered by \"<redacted>\")");

      // Enqueue embedding regeneration for the cascade-updated page.
      try {
        await enqueue(QUEUE_NAMES.AGENT_JOBS, 'embed-content', { source_type: 'wiki_page', source_id: page.id });
      } catch (err) {
        console.warn(`[cascade-ingest] failed to enqueue embed-content for wiki_page ${logId(page.id)} (message ${logId(messageId)})`);
      }
    }
  } catch (err) {
    // Non-critical: cascade failure shouldn't block the main ingest
    console.warn('[cascade-ingest] Failed:');
  }
}

export async function handleMemoryExtract(job: JobData): Promise<void> {
  const { messageId, spaceId, content, orgId, userId, facts, decision } =
    job.data as MemoryExtractJobData;

  const sourceIsLive = async () => (await db.select({ id: messages.id }).from(messages).where(and(
    eq(messages.id, messageId), eq(messages.org_id, orgId), eq(messages.space_id, spaceId),
    eq(messages.user_id, userId), eq(messages.is_deleted, false),
  )).limit(1)).length > 0;
  if (!(await sourceIsLive())) return;

  // BYOK — resolve once, reuse across decideWikiAction + cascadeIngest below.
  const orgConfig = await getOrgAIConfig(orgId);

  // Fetch existing wiki pages for context (lightweight: title, slug, summary, type)
  const existingPages = await db.select({
    title: wikiPages.title,
    slug: wikiPages.slug,
    summary: wikiPages.summary,
    type: wikiPages.type,
  })
    .from(wikiPages)
    .where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.is_deleted, false)))
    .orderBy(desc(wikiPages.updated_at))
    .limit(50);

  // Defense-in-depth: drop any memorable_fact that duplicates the decision
  // (Haiku occasionally returns the same content in both fields, producing two wiki pages)
  const dedupedFacts = dedupeFactsAgainstDecision(facts ?? [], decision ?? null);

  // Process each fact through the wiki ingest pipeline
  const allItems: { text: string; isDecision: boolean }[] = [
    ...dedupedFacts.map(f => ({ text: f, isDecision: false })),
  ];
  if (decision) {
    allItems.push({ text: decision, isDecision: true });
  }

  for (const item of allItems) {
    try {
      // LLM-powered wiki ingest
      const result = await decideWikiAction(item.text, item.isDecision, existingPages, orgConfig);
      if (!(await sourceIsLive())) return;

      // Determine tags and referenced_user_ids for commitment facts.
      const extraTags: string[] = isCommitmentFact(item.text) ? ['commitment'] : [];
      const referencedUserIds: string[] = isCommitmentFact(item.text) ? [userId] : [];

      const savedSlug = await executeWikiIngest(result, orgId, userId, messageId, extraTags, referencedUserIds, spaceId);

      // Cascade ingest: update related pages (Karpathy pattern)
      if (savedSlug && result.content) {
        const requestedSlug = typeof result.slug === 'string' && result.slug
          ? result.slug : slugify(typeof result.title === 'string' ? result.title : '');
        await cascadeIngest(savedSlug, requestedSlug, result.content, orgId, messageId, orgConfig);
      }

    } catch (err) {
      console.error("[memory-extract] Failed to process \"<redacted>\":");
    }
  }

}
