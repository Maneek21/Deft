/**
 * Knowledge health (GET /api/wiki/doctor) reads wiki_links once per request
 * instead of rescanning the links table for every readable page, while
 * returning the exact same orphaned pages and count across private, deleted,
 * cross-workspace, self-linked, hidden-target, and citation-only pages.
 *
 * Run: DEFT_TEST_DATABASE_URL=... npx tsx --test test/wiki-health-plan-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test, type TestContext } from 'node:test';
import pg from 'pg';
import { desc, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { wikiPages } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { wikiRoutes } from '../src/routes/wiki.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const PAGES = 40;
const LINKS = 600;
const CITATIONS = 200;
const run = randomUUID().slice(0, 8);
const otherOrg = randomUUID();
const emptyOrg = randomUUID();
const fixedUpdatedAt = new Date(Date.now() + 10_000);
fixedUpdatedAt.setUTCMilliseconds(123);
const fixedUpdatedAtIso = fixedUpdatedAt.toISOString();
const fixedUpdatedAtPg = fixedUpdatedAtIso.replace('T', ' ').replace('Z', '');
let fx: DrivesFixture;

const id = (label: string) => `${run}-${label}`;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('wiki-plan', {
    routes: [{ path: '/api/wiki', app: wikiRoutes }],
  });
  const { client, orgId, people: { owner, member } } = fx;
  await client.query(`INSERT INTO orgs(id, name, slug) VALUES ($1, $1, $1)`, [otherOrg]);
  await client.query(`INSERT INTO orgs(id, name, slug) VALUES ($1, $1, $1)`, [emptyOrg]);
  await client.query(
    `INSERT INTO org_members(id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', true)`,
    [randomUUID(), emptyOrg, member],
  );

  // Bulk readable pages in our workspace (all unlinked -> orphaned, slightly older so special pages land in top 20).
  await client.query(
    `INSERT INTO wiki_pages(id, org_id, scope, type, title, slug, content, user_id, created_via, updated_at)
     SELECT $1 || '-p' || n, $2, 'org', 'concept', 'Page ' || n, 'page-' || $1 || '-' || n, 'Body ' || n, $3, 'wiki_create',
            NOW() - INTERVAL '2 hours' - (n * INTERVAL '1 second')
     FROM generate_series(1, $4::int) n`,
    [run, orgId, owner, PAGES],
  );

  // Special-case pages for exact orphan classification as `member`:
  // - paired-a <-> paired-b: linked pair (neither orphaned)
  // - self-link: links to itself (not orphaned)
  // - hidden-target-src -> private-other (owner's private page): link target unreadable by member -> src IS orphaned
  // - deleted-target-src -> deleted-page: link target deleted -> src IS orphaned
  // - cited-only: no links, has a non-message citation -> NOT orphaned
  const special: Array<[string, string, string, boolean]> = [
    ['paired-a', 'org', owner, false],
    ['paired-b', 'org', owner, false],
    ['self-link', 'org', owner, false],
    ['hidden-target-src', 'org', member, false],
    ['private-other', 'user', owner, false],
    ['deleted-target-src', 'org', member, false],
    ['deleted-page', 'org', owner, true],
    ['cited-only', 'org', member, false],
  ];
  for (const [label, scope, author, deleted] of special) {
    const updatedAt = label === 'hidden-target-src' ? fixedUpdatedAtPg : null;
    await client.query(
      `INSERT INTO wiki_pages(id, org_id, scope, type, title, slug, content, user_id, is_deleted, created_via, updated_at)
       VALUES ($1, $2, $3, 'concept', $4, $5, 'Body', $6, $7, 'wiki_create', COALESCE($8::timestamp, NOW()))`,
      [id(label), orgId, scope, label, `${label}-${run}`, author, deleted, updatedAt],
    );
  }
  await client.query(
    `INSERT INTO wiki_links(id, org_id, source_page_id, target_page_id) VALUES
     ($1, $5, $6, $7),
     ($2, $5, $8, $8),
     ($3, $5, $9, $10),
     ($4, $5, $11, $12)`,
    [
      id('l-pair'), id('l-self'), id('l-priv'), id('l-del'),
      orgId,
      id('paired-a'), id('paired-b'),
      id('self-link'),
      id('hidden-target-src'), id('private-other'),
      id('deleted-target-src'), id('deleted-page'),
    ],
  );
  await client.query(
    `INSERT INTO wiki_citations(id, org_id, page_id, source_type, source_id)
     VALUES ($1, $2, $3, 'task', $4)`,
    [id('cit-one'), orgId, id('cited-only'), id('task-ref')],
  );

  // Other workspace's pages, links, and citations to detect per-page rescans.
  await client.query(
    `INSERT INTO wiki_pages(id, org_id, scope, type, title, slug, content, user_id, created_via)
     SELECT $1 || '-o' || n, $2, 'org', 'concept', 'Other ' || n, 'other-' || $1 || '-' || n, 'Body ' || n, $3, 'wiki_create'
     FROM generate_series(1, $4::int) n`,
    [run, otherOrg, owner, LINKS + 1],
  );
  await client.query(
    `INSERT INTO wiki_links(id, org_id, source_page_id, target_page_id)
     SELECT $1 || '-ol' || n, $2, $1 || '-o' || n, $1 || '-o' || (n + 1)
     FROM generate_series(1, $3::int) n`,
    [run, otherOrg, LINKS],
  );
  await client.query(
    `INSERT INTO wiki_citations(id, org_id, page_id, source_type, source_id)
     SELECT $1 || '-oc' || n, $2, $1 || '-o' || n, 'task', $1 || '-t' || n
     FROM generate_series(1, $3::int) n`,
    [run, otherOrg, CITATIONS],
  );
});

after(async () => {
  if (!skip) {
    await fx.client.query('DELETE FROM wiki_citations WHERE id LIKE $1', [`${run}-%`]);
    await fx.client.query('DELETE FROM wiki_links WHERE id LIKE $1', [`${run}-%`]);
    await fx.client.query('DELETE FROM wiki_pages WHERE id LIKE $1', [`${run}-%`]);
    await fx.client.query('DELETE FROM org_members WHERE org_id = $1', [emptyOrg]);
    await fx.client.query('DELETE FROM orgs WHERE id = ANY($1)', [[otherOrg, emptyOrg]]);
    await fx.teardown();
  }
  await closeDb();
});

type Plan = { 'Relation Name'?: string; 'CTE Name'?: string; 'Actual Loops': number; 'Actual Rows': number; Plans?: Plan[]; [key: string]: unknown };

function rowsRead(node: Plan, table: string): number {
  const own = (node['Relation Name'] === table || node['CTE Name'] === table)
    ? node['Actual Loops'] * (node['Actual Rows'] + Number(node['Rows Removed by Filter'] ?? 0) + Number(node['Rows Removed by Join Filter'] ?? 0))
    : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + rowsRead(child, table), 0);
}

type Said = { text: string; values: unknown[] | undefined };

async function heard<T>(t: TestContext, work: () => Promise<T>): Promise<{ answer: T; said: Said[] }> {
  const query = t.mock.method(pg.Client.prototype, 'query');
  try {
    const answer = await work();
    const said = query.mock.calls.filter((call) => call.this !== fx.client).map((call): Said => {
      const asked = call.arguments[0] as unknown as string | { text: string; values?: unknown[] };
      const values = call.arguments[1] as unknown as unknown[] | undefined;
      return typeof asked === 'string' ? { text: asked, values } : { text: asked.text, values: asked.values ?? values };
    });
    return { answer, said };
  } finally {
    query.mock.restore();
  }
}

test('GET /api/wiki/doctor classifies orphaned pages accurately and reads wiki_links and wiki_citations once', { skip, timeout: 60_000 }, async (t) => {
  const { answer: res, said } = await heard(t, () => fx.request(fx.people.member, 'GET', '/api/wiki/doctor'));
  assert.equal(res.status, 200);
  const body = await res.json() as {
    summary: { orphaned: number };
    issues: { orphaned: Array<Record<string, unknown> & { id: string; updated_at: string }> };
  };

  // Expected orphaned for `member`: 40 bulk pages + hidden-target-src + deleted-target-src = 42.
  assert.equal(body.summary.orphaned, PAGES + 2, `expected ${PAGES + 2} orphaned pages, got ${body.summary.orphaned}`);
  assert.equal(body.issues.orphaned.length, 20, 'orphaned list stays capped at 20');
  const listedIds = new Set(body.issues.orphaned.map((p) => p.id));
  assert.ok(listedIds.has(id('hidden-target-src')), 'page linking only to hidden private page must be orphaned');
  assert.ok(listedIds.has(id('deleted-target-src')), 'page linking only to deleted page must be orphaned');
  for (const excluded of ['paired-a', 'paired-b', 'self-link', 'private-other', 'deleted-page', 'cited-only']) {
    assert.ok(!listedIds.has(id(excluded)), `${excluded} must not appear in orphaned list`);
  }
  assert.ok(!body.issues.orphaned.some((p) => p.id.startsWith(`${run}-o`)), 'other workspace pages must not appear');

  // Byte-for-byte parity with Drizzle's previous typed select: ISO UTC updated_at and no extra window-count key.
  const expectedOrphaned = await db.select({
    id: wikiPages.id,
    slug: wikiPages.slug,
    title: wikiPages.title,
    type: wikiPages.type,
    scope: wikiPages.scope,
    confidence: wikiPages.confidence,
    updated_at: wikiPages.updated_at,
  })
    .from(wikiPages)
    .where(inArray(wikiPages.id, body.issues.orphaned.map((p) => p.id)))
    .orderBy(desc(wikiPages.updated_at));
  assert.equal(
    JSON.stringify(body.issues.orphaned),
    JSON.stringify(expectedOrphaned),
    'orphaned page JSON must match Drizzle UTC output byte for byte with no extra keys',
  );
  const hiddenTargetRow = body.issues.orphaned.find((p) => p.id === id('hidden-target-src'));
  assert.equal(hiddenTargetRow?.updated_at, fixedUpdatedAtIso);

  const orphanQueries = said.filter(({ text }) => text.includes('wiki_links'));
  assert.equal(orphanQueries.length, 1, 'orphaned pages and total count must run in a single query');

  await fx.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try {
    for (const setting of ['enable_hashjoin', 'enable_mergejoin', 'enable_material', 'enable_memoize']) {
      await fx.client.query(`SET LOCAL ${setting} = off`);
    }
    await fx.client.query("SET LOCAL work_mem = '64MB'");
    const counts = (await fx.client.query(
      'SELECT (SELECT count(*) FROM wiki_links) AS links, (SELECT count(*) FROM wiki_pages) AS pages, (SELECT count(*) FROM wiki_citations) AS citations',
    )).rows[0];
    const heldLinks = Number(counts.links);
    const heldPages = Number(counts.pages);
    const heldCitations = Number(counts.citations);
    for (const stmt of orphanQueries) {
      const textPlan = (await fx.client.query(`EXPLAIN ${stmt.text}`, stmt.values))
        .rows.map((r) => String(r['QUERY PLAN'])).join('\n');
      // A list of pages is looked up in a hash, never walked through once per page.
      const lists = [...textPlan.matchAll(/^\s*SubPlan (\d+)\r?\n\s*->\s+CTE Scan on (?:readable|linked|cited)_pages/gm)].map(([, number]) => number);
      const hashed = lists.filter((number) => textPlan.includes(`hashed SubPlan ${number})`)).length;
      assert.ok(hashed > 0, `no list is looked up in a hash:\n${textPlan}`);
      assert.equal(hashed, lists.length, `a list is walked through once per page:\n${textPlan}`);
      const plan = await fx.client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${stmt.text}`, stmt.values);
      const root = plan.rows[0]['QUERY PLAN'][0].Plan as Plan;
      const links = rowsRead(root, 'wiki_links');
      const pages = rowsRead(root, 'wiki_pages');
      const citations = rowsRead(root, 'wiki_citations');
      t.diagnostic(`orphan stmt: wiki_links=${links}/${heldLinks}, wiki_pages=${pages}/${heldPages}, wiki_citations=${citations}/${heldCitations}, hashed lookups=${hashed}`);
      assert.ok(links <= 2 * heldLinks, `wiki_links scanned ${links} rows for ${heldLinks} rows in table`);
      assert.ok(pages <= 4 * heldPages, `wiki_pages scanned ${pages} rows for ${heldPages} rows in table`);
      assert.ok(citations <= 2 * heldCitations, `wiki_citations scanned ${citations} rows for ${heldCitations} rows in table`);
    }
  } finally {
    await fx.client.query('ROLLBACK');
  }
});

test('GET /api/wiki/doctor returns 0 orphaned count and empty list in one query when no page is orphaned', { skip, timeout: 60_000 }, async (t) => {
  const emptyApp = new Hono();
  emptyApp.use('*', async (c, next) => {
    c.set('user' as never, { id: fx.people.member, org_id: emptyOrg, email: 'empty@test.local', role: 'member', sid: 's' } as never);
    await next();
  });
  emptyApp.route('/api/wiki', wikiRoutes);

  const { answer: res, said } = await heard(t, () => emptyApp.request('/api/wiki/doctor'));
  assert.equal(res.status, 200);
  const body = await res.json() as {
    summary: { orphaned: number };
    issues: { orphaned: unknown[] };
  };
  assert.equal(body.summary.orphaned, 0);
  assert.deepEqual(body.issues.orphaned, []);
  const orphanQueries = said.filter(({ text }) => text.includes('wiki_links'));
  assert.equal(orphanQueries.length, 1, 'empty orphaned result also runs a single query');
});
