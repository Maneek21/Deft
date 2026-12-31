/**
 * Fix verification — search_decisions + search_knowledge migrated to retrieveContext.
 *
 * Run: pnpm --filter @deft/api test -- agent-context-search-tools
 *
 * This test seeds a wiki_pages row of type='decision' and verifies that
 * executeToolCall('search_decisions') finds it via FTS tokenisation rather than
 * literal substring matching (the old ilike '%query%' path would miss a
 * natural-language question like "Where should we host our deployments?").
 *
 * Similarly it seeds a wiki_pages row of type='concept' and verifies that
 * executeToolCall('search_knowledge') finds it via FTS.
 *
 * Covers:
 *  1. search_decisions with natural-language query returns seeded decision
 *  2. search_decisions with empty query returns all org decisions (fallback path)
 *  3. search_knowledge with natural-language query returns seeded wiki page
 *  4. search_knowledge with type='decision' filter returns only decisions
 *  5. agent-context.ts no longer contains ilike substring pattern for search_decisions
 *  6. agent-context.ts no longer queries the deprecated spaceKnowledge table in search_knowledge
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import pg from 'pg';
import { executeToolCall } from '../src/lib/agent-context.js';
import { INVALID_FILTER, refusedLookup } from '../src/lib/lookup-refusal.js';
import { TASK_PRIORITY_MESSAGE, TASK_STATUS_MESSAGE } from '../src/lib/task-priority.js';

const DATABASE_URL =
  process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';

// Use the shared dev org so FK constraints (org_id) are satisfied.
const ORG_ID = '1d7d869a-5e68-48d5-832e-11d8f3bb1dd6';
const USER_ID = 'search-tools-test-user';
const USER_EMAIL = 'search-tools-test@test.local';

const seededIds: { table: string; id: string }[] = [];

async function withClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

// Unique term suffix so our rows don't clash with existing data.
const SUFFIX = Date.now();
const DECISION_ID = `search-tools-decision-${SUFFIX}`;
const WIKI_ID = `search-tools-wiki-${SUFFIX}`;
const RELATED_SOURCE_ID = `search-tools-related-source-${SUFFIX}`;
const RELATED_TARGET_ID = `search-tools-related-target-${SUFFIX}`;
// Unique search term that won't appear in other DB rows — prevents score competition.
const WIKI_UNIQUE_TERM = `xyzpipelineuniq${SUFFIX}`;
const RELATED_SOURCE_SLUG = `search-tools-related-source-${SUFFIX}`;
const RELATED_TARGET_SLUG = `search-tools-related-target-${SUFFIX}`;

before(async () => {
  await withClient(async (c) => {
    // Ensure test user + org membership exist.
    await c.query(
      `INSERT INTO users (id, email, name, is_agent)
       VALUES ($1, $2, 'Search Tools Test User', false)
       ON CONFLICT (id) DO NOTHING`,
      [USER_ID, USER_EMAIL],
    );
    await c.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active)
       VALUES (gen_random_uuid()::text, $1, $2, 'member', true)
       ON CONFLICT (org_id, user_id) DO NOTHING`,
      [ORG_ID, USER_ID],
    );

    // Seed a decision wiki page about deployment hosting.
    // The content uses "deployment hosting migration" so FTS can tokenise it.
    await c.query(
      `INSERT INTO wiki_pages
         (id, org_id, type, scope, title, slug, content, confidence, is_deleted, created_at, updated_at)
       VALUES ($1, $2, 'decision', 'org', $3, $4,
         'We decided to move our deployments to Cloudflare Workers for edge execution. Priya will draft the deployment hosting migration plan by Friday.',
         1.0, false, NOW(), NOW())`,
      [
        DECISION_ID,
        ORG_ID,
        `Cloudflare Workers deployment decision ${SUFFIX}`,
        `cloudflare-workers-decision-${SUFFIX}`,
      ],
    );
    seededIds.push({ table: 'wiki_pages', id: DECISION_ID });

    // Seed a concept wiki page with a unique term so only this row matches.
    // The unique term is included in both the content and the test query to
    // guarantee a FTS match without competing against other DB rows.
    await c.query(
      `INSERT INTO wiki_pages
         (id, org_id, type, scope, title, slug, content, confidence, is_deleted, created_at, updated_at)
       VALUES ($1, $2, 'concept', 'org', $3, $4, $5,
         1.0, false, NOW(), NOW())`,
      [
        WIKI_ID,
        ORG_ID,
        `CI CD pipeline knowledge ${SUFFIX}`,
        `cicd-pipeline-knowledge-${SUFFIX}`,
        `Our automated deployment pipeline ${WIKI_UNIQUE_TERM} runs on GitHub Actions. Deployment setup requires configuring pipeline secrets.`,
      ],
    );
    seededIds.push({ table: 'wiki_pages', id: WIKI_ID });

    await c.query(
      `INSERT INTO wiki_pages
         (id, org_id, type, scope, title, slug, content, confidence, is_deleted, created_at, updated_at)
       VALUES
         ($1, $2, 'concept', 'org', $3, $4,
          'Source page for wiki_write related slug regression.',
          1.0, false, NOW(), NOW()),
         ($5, $2, 'resource', 'org', $6, $7,
          'Target page for wiki_write related slug regression.',
          1.0, false, NOW(), NOW())`,
      [
        RELATED_SOURCE_ID,
        ORG_ID,
        `Related source ${SUFFIX}`,
        RELATED_SOURCE_SLUG,
        RELATED_TARGET_ID,
        `Related target ${SUFFIX}`,
        RELATED_TARGET_SLUG,
      ],
    );
    seededIds.push({ table: 'wiki_pages', id: RELATED_SOURCE_ID });
    seededIds.push({ table: 'wiki_pages', id: RELATED_TARGET_ID });
  });
});

after(async () => {
  await withClient(async (c) => {
    const wikiIds = seededIds.filter((row) => row.table === 'wiki_pages').map((row) => row.id);
    if (wikiIds.length > 0) {
      await c.query(
        `DELETE FROM wiki_ops_log
         WHERE page_id = ANY($1::text[])`,
        [wikiIds],
      );
      await c.query(
        `DELETE FROM wiki_links
         WHERE source_page_id = ANY($1::text[]) OR target_page_id = ANY($1::text[])`,
        [wikiIds],
      );
    }
    for (const { table, id } of [...seededIds].reverse()) {
      await c.query(`DELETE FROM ${table} WHERE id = $1`, [id]);
    }
    await c.query(`DELETE FROM org_members WHERE user_id = $1`, [USER_ID]);
    await c.query(`DELETE FROM users WHERE id = $1`, [USER_ID]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe('search_decisions + search_knowledge migrate to retrieveContext', () => {
  test('1. search_decisions: natural-language query finds decision via FTS tokenisation', async () => {
    // This is the core regression test.
    // Old code: ilike '%Where should we host our deployments?%' → 0 results.
    // New code: FTS plainto_tsquery tokenises → matches "deployment" → finds the row.
    const { result, citations } = await executeToolCall(
      'search_decisions',
      { query: 'Where should we host our deployments?' },
      ORG_ID,
      USER_ID,
    );

    assert.ok(Array.isArray(result), 'result should be an array');
    const found = result.find((r: any) => r.id === DECISION_ID);
    assert.ok(
      found !== undefined,
      `Expected to find decision ${DECISION_ID} in results. Got: ${JSON.stringify(result.map((r: any) => r.id))}`,
    );

    // Verify response shape.
    assert.ok(typeof found.decision === 'string', 'item.decision should be a string');
    assert.ok(typeof found.context === 'string', 'item.context should be a string');
    assert.ok(typeof found.is_reversed === 'boolean', 'item.is_reversed should be a boolean');
    assert.ok('tags' in found, 'item should have a tags field');
    assert.ok('when' in found, 'item should have a when field');

    // Citation must be present.
    assert.ok(
      citations.some((c: any) => c.id === DECISION_ID && c.type === 'decision'),
      'Citation for the seeded decision must be present',
    );
  });

  test('1b. search_decisions: only the tag makes a decision reversed, with a query and in the listing', async () => {
    try {
      for (const [confidence, tags, reversed] of [[0.2, null, false], [0.2, ['infra'], false], [0.2, ['reversed'], true], [1, ['reversed'], true]] as const) {
        await withClient((c) => c.query('UPDATE wiki_pages SET confidence = $2, tags = $3 WHERE id = $1', [DECISION_ID, confidence, tags]));
        for (const query of ['Where should we host our deployments?', '']) {
          const { result } = await executeToolCall('search_decisions', { query }, ORG_ID, USER_ID);
          const found = result.find((r: any) => r.id === DECISION_ID);
          assert.ok(found, `found with "${query}"`);
          assert.equal(found.is_reversed, reversed, `confidence ${confidence}, tags ${JSON.stringify(tags)}, query "${query}"`);
        }
      }
    } finally {
      await withClient((c) => c.query('UPDATE wiki_pages SET confidence = 1, tags = NULL WHERE id = $1', [DECISION_ID]));
    }
  });

  test('2. search_decisions: empty query returns all decisions (listing fallback)', async () => {
    const { result } = await executeToolCall(
      'search_decisions',
      { query: '' },
      ORG_ID,
      USER_ID,
    );

    assert.ok(Array.isArray(result), 'result should be an array');
    // The seeded decision should appear in the all-decisions list.
    const found = result.find((r: any) => r.id === DECISION_ID);
    assert.ok(
      found !== undefined,
      `Seeded decision should appear in empty-query listing. Got: ${JSON.stringify(result.map((r: any) => r.id))}`,
    );
  });

  test('3. search_knowledge: natural-language query finds wiki page via FTS tokenisation', async () => {
    // Use the unique term so only our seeded row scores highly — no interference
    // from existing DB rows that may also contain "deployment" or "pipeline".
    const { result, citations } = await executeToolCall(
      'search_knowledge',
      { query: `deployment pipeline ${WIKI_UNIQUE_TERM}` },
      ORG_ID,
      USER_ID,
    );

    assert.ok(Array.isArray(result), 'result should be an array');
    const found = result.find((r: any) => r.id === WIKI_ID);
    assert.ok(
      found !== undefined,
      `Expected to find wiki page ${WIKI_ID} in results. Got: ${JSON.stringify(result.map((r: any) => r.id))}`,
    );

    // Verify response shape.
    assert.ok(typeof found.type === 'string', 'item.type should be a string');
    assert.ok(typeof found.title === 'string', 'item.title should be a string');
    assert.ok(typeof found.content === 'string', 'item.content should be a string');
    assert.ok('metadata' in found, 'item should have a metadata field');
    assert.ok('created_at' in found, 'item should have a created_at field');

    // Citation must be present.
    assert.ok(
      citations.some((c: any) => c.id === WIKI_ID && c.type === 'knowledge'),
      'Citation for the seeded wiki page must be present',
    );
  });

  test('4. search_knowledge: type=decision filter returns only decisions', async () => {
    const { result } = await executeToolCall(
      'search_knowledge',
      { query: 'deployment migration', type: 'decision' },
      ORG_ID,
      USER_ID,
    );

    assert.ok(Array.isArray(result), 'result should be an array');
    // All returned items must be decisions.
    for (const item of result as any[]) {
      assert.strictEqual(
        item.type,
        'decision',
        `All results should be type=decision, got: ${item.type}`,
      );
    }
  });

  test('5. wiki_search returns full wiki rows for retrieveContext hits without ANY-array crash', async () => {
    const { result, citations } = await executeToolCall(
      'wiki_search',
      { query: `deployment pipeline ${WIKI_UNIQUE_TERM}`, limit: 5 },
      ORG_ID,
      USER_ID,
    );

    assert.ok(Array.isArray(result.pages), 'wiki_search result.pages should be an array');
    const found = result.pages.find((r: any) => r.id === WIKI_ID);
    assert.ok(
      found !== undefined,
      `Expected wiki_search to return seeded wiki page ${WIKI_ID}. Got: ${JSON.stringify(result.pages.map((r: any) => r.id))}`,
    );
    assert.equal(found.slug, `cicd-pipeline-knowledge-${SUFFIX}`);
    assert.ok(Array.isArray(found.linked_pages), 'wiki_search should include linked_pages array');
    assert.ok(
      citations.some((c: any) => c.id === WIKI_ID && c.type === 'wiki'),
      'wiki_search should cite the seeded wiki page',
    );
  });

  test('6. wiki_write updates related_slugs without ANY-array crash', async () => {
    const { result } = await executeToolCall(
      'wiki_write',
      {
        slug: RELATED_SOURCE_SLUG,
        summary: `Updated summary ${SUFFIX}`,
        related_slugs: [RELATED_TARGET_SLUG],
      },
      ORG_ID,
      USER_ID,
    );

    assert.deepEqual(result, {
      success: true,
      slug: RELATED_SOURCE_SLUG,
      action: 'updated',
    });

    await withClient(async (c) => {
      const link = await c.query(
        `SELECT id FROM wiki_links
         WHERE org_id = $1 AND source_page_id = $2 AND target_page_id = $3`,
        [ORG_ID, RELATED_SOURCE_ID, RELATED_TARGET_ID],
      );
      assert.equal(link.rows.length, 1, 'wiki_write should create the requested related wiki link');
    });
  });

  test('7. agent-context.ts search_decisions no longer uses ilike substring pattern', () => {
    const __filename = fileURLToPath(import.meta.url);
    const contextPath = join(dirname(__filename), '../src/lib/agent-context.ts');
    const src = readFileSync(contextPath, 'utf8');

    // Find the search_decisions case block — it must NOT contain the old ilike pattern.
    const caseStart = src.indexOf("case 'search_decisions':");
    const caseEnd = src.indexOf("case 'get_user_activity':", caseStart);
    const caseBlock = src.slice(caseStart, caseEnd);

    assert.ok(
      !caseBlock.includes(`ilike(wikiPages.title`),
      'search_decisions must not use ilike on wikiPages.title (use retrieveContext instead)',
    );
    assert.ok(
      !caseBlock.includes(`ilike(wikiPages.content`),
      'search_decisions must not use ilike on wikiPages.content (use retrieveContext instead)',
    );
    assert.ok(
      caseBlock.includes('retrieveContext'),
      'search_decisions must call retrieveContext for query path',
    );
  });

  test('8. agent-context.ts search_knowledge no longer queries deprecated spaceKnowledge table', () => {
    const __filename = fileURLToPath(import.meta.url);
    const contextPath = join(dirname(__filename), '../src/lib/agent-context.ts');
    const src = readFileSync(contextPath, 'utf8');

    const caseStart = src.indexOf("case 'search_knowledge':");
    const caseEnd = src.indexOf('\n    case ', caseStart + 1);
    const caseBlock = src.slice(caseStart, caseEnd);

    assert.ok(
      !caseBlock.includes('spaceKnowledge'),
      'search_knowledge must not query the deprecated spaceKnowledge table (use retrieveContext instead)',
    );
    assert.ok(
      caseBlock.includes('retrieveContext'),
      'search_knowledge must call retrieveContext',
    );
  });

  test('9. search_tasks and list_my_tasks reject invalid status and priority filters and keep valid ones', async () => {
    const tag = `flt${randomUUID().replaceAll('-', '').slice(0, 8)}`;
    const projectId = randomUUID();
    const prefix = `F${tag.slice(3, 8).toUpperCase()}`;
    const cancelledTaskId = randomUUID();
    const activeTaskId = randomUUID();

    await withClient(async (c) => {
      await c.query(
        `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter)
         VALUES ($1, $2, $3, $4, $5, 2)`,
        [projectId, ORG_ID, `Filter Project ${tag}`, prefix, USER_ID],
      );
      await c.query(
        `INSERT INTO tasks (id, org_id, project_id, number, title, created_by, assignee_id, status, priority, due_date)
         VALUES
           ($1, $3, $4, 1, $5, $7, $7, 'cancelled', 'p0', NULL),
           ($2, $3, $4, 2, $6, $7, $7, 'todo', 'p2', NOW() - INTERVAL '3 days')`,
        [
          cancelledTaskId,
          activeTaskId,
          ORG_ID,
          projectId,
          `Cancelled item ${tag}`,
          `Overdue item ${tag}`,
          USER_ID,
        ],
      );
    });

    try {
      for (const badStatus of ['open', 123]) {
        const res = await executeToolCall('search_tasks', { query: tag, status: badStatus }, ORG_ID, USER_ID);
        assert.deepEqual(res, { result: { error: TASK_STATUS_MESSAGE, code: INVALID_FILTER }, citations: [] });
        assert.ok(refusedLookup(res.result), 'a plan stops at such a step instead of going on without an answer');
      }
      for (const badPriority of ['urgent', 'P0', 42]) {
        const res = await executeToolCall('search_tasks', { query: tag, priority: badPriority }, ORG_ID, USER_ID);
        assert.deepEqual(res, { result: { error: TASK_PRIORITY_MESSAGE, code: INVALID_FILTER }, citations: [] });
        assert.ok(refusedLookup(res.result), 'a plan stops at such a step instead of going on without an answer');
      }

      const exact = await executeToolCall('search_tasks', { query: tag, status: 'cancelled', priority: 'p0' }, ORG_ID, USER_ID);
      assert.ok(Array.isArray(exact.result));
      assert.deepEqual(exact.result.map((t: any) => t.id), [cancelledTaskId]);

      const overdue = await executeToolCall('search_tasks', { query: tag, overdue: true }, ORG_ID, USER_ID);
      assert.ok(Array.isArray(overdue.result));
      assert.deepEqual(overdue.result.map((t: any) => t.id), [activeTaskId]);

      for (const params of [{ query: tag }, { query: tag, status: null, priority: null }, { query: tag, status: '', priority: '' }]) {
        const all = await executeToolCall('search_tasks', params, ORG_ID, USER_ID);
        assert.ok(Array.isArray(all.result));
        const ids = new Set(all.result.map((t: any) => t.id));
        assert.equal(ids.has(cancelledTaskId), true);
        assert.equal(ids.has(activeTaskId), true);
      }

      for (const badStatus of ['open', 123]) {
        const res = await executeToolCall('list_my_tasks', { status: badStatus }, ORG_ID, USER_ID);
        assert.deepEqual(res, { result: { error: TASK_STATUS_MESSAGE, code: INVALID_FILTER }, citations: [] });
        assert.ok(refusedLookup(res.result), 'a plan stops at such a step instead of going on without an answer');
      }

      const myCancelled = await executeToolCall('list_my_tasks', { status: 'cancelled' }, ORG_ID, USER_ID);
      assert.ok(Array.isArray(myCancelled.result));
      assert.equal(myCancelled.result.some((t: any) => t.id === cancelledTaskId), true);
      assert.equal(myCancelled.result.some((t: any) => t.id === activeTaskId), false);

      const myDefault = await executeToolCall('list_my_tasks', {}, ORG_ID, USER_ID);
      assert.ok(Array.isArray(myDefault.result));
      assert.equal(myDefault.result.some((t: any) => t.id === activeTaskId), true);
      assert.equal(myDefault.result.some((t: any) => t.id === cancelledTaskId), false);
    } finally {
      await withClient(async (c) => {
        await c.query(`DELETE FROM tasks WHERE project_id = $1`, [projectId]);
        await c.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
      });
    }
  });
});
