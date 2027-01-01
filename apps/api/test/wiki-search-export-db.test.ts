/**
 * Knowledge search without an exact word matches the typed text itself, and
 * the Knowledge export has the whole page but not its embedding.
 *
 * Run: pnpm --filter @deft/api test test/wiki-search-export-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { wikiRoutes } from '../src/routes/wiki.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const orgId = randomUUID();
const userId = randomUUID();
const otherId = randomUUID();
let client: pg.Client;

const app = new Hono();
app.use('*', async (c, next) => {
  c.set('user' as never, { id: userId, org_id: orgId, email: `${userId}@example.test`, sid: userId, role: 'member' } as never);
  await next();
});
app.route('/api/wiki', wikiRoutes);

const PAGES: Array<[title: string, content: string, owner: string | null]> = [
  ['Margin 50%off', 'xqa', null],
  ['Margin 50 percent off', 'xqb', null],
  ['Field snake_caseish', 'xqc', null],
  ['Field snakeXcaseish', 'xqd', null],
  ['Path C:\\templates', 'xqe', null],
  ['Path C:templates', 'xqf', null],
  ['Other 50%off', 'private to somebody else', otherId],
];

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$1)', [orgId, 'Search']);
  for (const id of [userId, otherId]) {
    await client.query("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$1||'@example.test','Mia','human',false)", [id]);
    await client.query("INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,'member')", [randomUUID(), orgId, id]);
  }
  const embedding = `[${Array.from({ length: 1536 }, () => '0.0123').join(',')}]`;
  for (const [index, [title, content, owner]] of PAGES.entries()) {
    await client.query(`INSERT INTO wiki_pages(id,org_id,scope,user_id,type,title,slug,content,embedding)
      VALUES($1,$2,$3::wiki_page_scope,$4,'fact',$5,$6,$7,$8::vector)`,
    [randomUUID(), orgId, owner ? 'user' : 'org', owner ?? userId, title, `page-${index}`, content, embedding]);
  }
});

after(async () => {
  if (url) {
    await client.query('DELETE FROM attention_events WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM attention_items WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM notifications WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM job_queue WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM native_reference_states WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM native_create_requests WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM wiki_links WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM wiki_ops_log WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM wiki_pages WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM org_members WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM orgs WHERE id=$1', [orgId]);
    await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [[userId, otherId]]);
    await client.end();
  }
  await closeDb();
});

async function search(q: string, extra = '') {
  const response = await app.request(`/api/wiki?q=${encodeURIComponent(q)}${extra}`);
  assert.equal(response.status, 200);
  const body = await response.json() as { pages: Array<Record<string, unknown>>; total: number; search_mode: string };
  assert.equal(body.search_mode, 'fallback', q);
  return { titles: body.pages.map((page) => page.title).sort(), total: body.total, keys: Object.keys(body.pages[0] ?? {}) };
}

test('%, _ and \\ in the typed text match themselves', { skip: !url }, async () => {
  assert.deepEqual((await search('0%of')).titles, ['Margin 50%off']);
  assert.deepEqual((await search('ake_casei')).titles, ['Field snake_caseish']);
  assert.deepEqual((await search('C:\\templa')).titles, ['Path C:\\templates']);
  assert.deepEqual(await search('%%'), { titles: [], total: 0, keys: [] });
});

test('the total counts every match the person may see, on every page', { skip: !url }, async () => {
  const first = await search('argi', '&limit=1');
  assert.equal(first.titles.length, 1);
  assert.equal(first.total, 2);
  assert.ok(!first.keys.includes('match_count'));
  assert.deepEqual(await search('argi', '&limit=1&page=9'), { titles: [], total: 2, keys: [] });
  assert.deepEqual(await search('argi', '&limit=0'), { titles: [], total: 2, keys: [] });
  assert.deepEqual(await search('body els'), { titles: [], total: 0, keys: [] }, 'a page of somebody else is not counted');
});

test('the export holds the whole page without its embedding', { skip: !url }, async () => {
  const response = await app.request('/api/wiki/export');
  assert.equal(response.status, 200);
  const { pages, count } = await response.json() as { pages: Array<Record<string, unknown>>; count: number };
  assert.equal(count, PAGES.length - 1);
  const columns = (await client.query(`SELECT column_name FROM information_schema.columns
    WHERE table_schema='public' AND table_name='wiki_pages'`)).rows.map((row) => row.column_name as string);
  assert.deepEqual(Object.keys(pages[0]!).sort(),
    columns.filter((name) => !['embedding', 'previous_content', 'search_vector'].includes(name)).sort());
});

async function createPage(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return app.request('/api/wiki', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

async function readPageBySlugAndId(created: { id: string; slug: string; title: string }) {
  const bySlug = await app.request(`/api/wiki/${encodeURIComponent(created.slug)}`);
  assert.equal(bySlug.status, 200, `GET by slug ${created.slug}`);
  const page = await bySlug.json() as { id?: string; slug?: string; title?: string };
  assert.equal(page.id, created.id);
  assert.equal(page.slug, created.slug);
  assert.equal(page.title, created.title);

  const byId = await app.request(`/api/wiki/by-id/${encodeURIComponent(created.id)}`);
  assert.equal(byId.status, 200, `GET by-id ${created.id}`);
  assert.deepEqual(await byId.json(), { slug: created.slug });
}

test('non-Latin and punctuation titles produce distinct reachable slugs', { skip: !url }, async () => {
  const firstRes = await createPage({ title: '東京', content: 'First Tokyo notes', type: 'concept', scope: 'org' });
  assert.equal(firstRes.status, 201);
  const first = await firstRes.json() as { id: string; slug: string; title: string };

  const secondRes = await createPage({ title: '東京', content: 'Second Tokyo notes', type: 'concept', scope: 'org' });
  assert.equal(secondRes.status, 201);
  const second = await secondRes.json() as { id: string; slug: string; title: string };

  const punctRes = await createPage({ title: '!!!', content: 'Punctuation notes', type: 'concept', scope: 'org' });
  assert.equal(punctRes.status, 201);
  const punct = await punctRes.json() as { id: string; slug: string; title: string };

  const slugs = [first.slug, second.slug, punct.slug];
  for (const slug of slugs) {
    assert.ok(slug.length > 0, 'slug must be non-empty');
    assert.match(slug, /^[a-z0-9-]+$/);
  }
  assert.equal(new Set(slugs).size, 3, 'each page gets a distinct slug');

  await readPageBySlugAndId(first);
  await readPageBySlugAndId(second);
  await readPageBySlugAndId(punct);
});

test('reserved static route titles get reachable slugs while static routes and ordinary names keep working', { skip: !url }, async () => {
  const reserved: Array<[title: string, segment: string, checkStatic: (body: Record<string, unknown>) => boolean]> = [
    ['Graph', 'graph', (body) => Array.isArray(body.nodes)],
    ['Log', 'log', (body) => Array.isArray(body.entries)],
    ['Stats', 'stats', (body) => typeof body.total === 'number' && typeof body.by_type === 'object'],
    ['Contradictions', 'contradictions', (body) => Array.isArray(body.contradictions)],
    ['Export', 'export', (body) => Array.isArray(body.pages)],
    ['Doctor', 'doctor', (body) => typeof body.issues === 'object'],
  ];

  for (const [title, segment, checkStatic] of reserved) {
    const res = await createPage({ title, content: `Notes for ${title}`, type: 'concept', scope: 'org' });
    assert.equal(res.status, 201, title);
    const created = await res.json() as { id: string; slug: string; title: string };
    assert.notEqual(created.slug, segment, `${title} must not take static segment ${segment}`);
    assert.match(created.slug, /^[a-z0-9-]+$/);
    await readPageBySlugAndId(created);

    const staticRes = await app.request(`/api/wiki/${segment}`);
    assert.equal(staticRes.status, 200, `GET /api/wiki/${segment}`);
    const staticBody = await staticRes.json() as Record<string, unknown>;
    assert.ok(checkStatic(staticBody), `static GET /api/wiki/${segment} response preserved`);
  }

  // Ordinary names, including POST-only ask and two-segment by-id, keep their direct slugs.
  for (const [title, expectedSlug] of [
    ['Ask', 'ask'],
    ['by-id', 'by-id'],
    ['Quarterly Roadmap', 'quarterly-roadmap'],
  ] as const) {
    const res = await createPage({ title, content: `Notes for ${title}`, type: 'concept', scope: 'org' });
    assert.equal(res.status, 201, title);
    const created = await res.json() as { id: string; slug: string; title: string };
    assert.equal(created.slug, expectedSlug);
    await readPageBySlugAndId(created);
  }

  const byIdHistory = await app.request('/api/wiki/by-id/history');
  assert.equal(byIdHistory.status, 200);
});

test('concurrent creates with the same title produce distinct pages and replay stays idempotent', { skip: !url }, async () => {
  const title = 'Sync Plan';
  const expectedBaseSlug = 'sync-plan';
  const keyA = `race-a-${randomUUID()}`;
  const keyB = `race-b-${randomUUID()}`;
  const payloadA = { title, content: 'First concurrent draft', type: 'concept', scope: 'org', related_slugs: ['page-0'] };
  const payloadB = { title, content: 'Second concurrent draft', type: 'concept', scope: 'org', related_slugs: ['page-0'] };

  // An uncommitted page holds the unique key without appearing in ordinary reads.
  // Release it once both inserts are waiting, so the two requests race for the same slug.
  let reqA: Promise<Response> | undefined;
  let reqB: Promise<Response> | undefined;
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query(`INSERT INTO wiki_pages(id,org_id,scope,type,title,slug,content)
      VALUES($1,$2,'org','concept',$3,$4,'Temporary page')`, [randomUUID(), orgId, title, expectedBaseSlug]);
    reqA = createPage(payloadA, { 'Idempotency-Key': keyA });
    reqB = createPage(payloadB, { 'Idempotency-Key': keyB });

    const deadline = Date.now() + 4_000;
    let waiting = 0;
    while (Date.now() < deadline) {
      const { rows } = await client.query<{ n: number }>(
        `SELECT count(DISTINCT pid)::int AS n FROM pg_locks
         WHERE NOT granted AND locktype = 'transactionid'
           AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
      );
      waiting = rows[0]?.n ?? 0;
      if (waiting === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }

    assert.equal(waiting, 2, 'both concurrent requests must reach the page insert together');
  } finally {
    await client.query('ROLLBACK');
    await Promise.allSettled([reqA, reqB]);
  }

  const [resA, resB] = await Promise.all([reqA, reqB]);
  assert.equal(resA.status, 201);
  assert.equal(resB.status, 201);
  const pageA = await resA.json() as { id: string; slug: string; title: string };
  const pageB = await resB.json() as { id: string; slug: string; title: string };

  assert.notEqual(pageA.id, pageB.id);
  assert.notEqual(pageA.slug, pageB.slug);
  assert.match(pageA.slug, /^[a-z0-9-]+$/);
  assert.match(pageB.slug, /^[a-z0-9-]+$/);
  assert.ok([pageA.slug, pageB.slug].includes(expectedBaseSlug));
  const suffixed = pageA.slug === expectedBaseSlug ? pageB.slug : pageA.slug;
  assert.ok(suffixed.startsWith(`${expectedBaseSlug}-`));

  await readPageBySlugAndId(pageA);
  await readPageBySlugAndId(pageB);

  const ids = [pageA.id, pageB.id];
  const checkCounts = async (label: string) => {
    const pages = await client.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM wiki_pages WHERE org_id = $1 AND title = $2',
      [orgId, title],
    );
    assert.equal(pages.rows[0]?.n, 2, `${label}: two wiki_pages rows`);

    const ops = await client.query<{ page_id: string; n: number }>(
      `SELECT page_id, count(*)::int AS n FROM wiki_ops_log
       WHERE org_id = $1 AND operation = 'create' AND page_id = ANY($2::text[])
       GROUP BY page_id`,
      [orgId, ids],
    );
    assert.equal(ops.rows.length, 2, `${label}: ops log for both pages`);
    assert.ok(ops.rows.every((row) => row.n === 1), `${label}: one ops log entry per page`);

    const links = await client.query<{ source_page_id: string; n: number }>(
      `SELECT source_page_id, count(*)::int AS n FROM wiki_links
       WHERE org_id = $1 AND source_page_id = ANY($2::text[])
       GROUP BY source_page_id`,
      [orgId, ids],
    );
    assert.equal(links.rows.length, 2, `${label}: related link for both pages`);
    assert.ok(links.rows.every((row) => row.n === 1), `${label}: one related link per page`);

    const notices = await client.query<{ page_id: string; link: string; n: number }>(
      `SELECT metadata->>'wiki_page_id' AS page_id, min(link) AS link, count(*)::int AS n FROM notifications
       WHERE org_id = $1 AND type = 'wiki_update' AND metadata->>'wiki_page_id' = ANY($2::text[])
       GROUP BY metadata->>'wiki_page_id'`,
      [orgId, ids],
    );
    assert.equal(notices.rows.length, 2, `${label}: notice for both pages`);
    assert.ok(notices.rows.every((row) => row.n === 1), `${label}: one notice per page`);
    const noticeLinkByPage = new Map(notices.rows.map((row) => [row.page_id, row.link]));
    assert.equal(noticeLinkByPage.get(pageA.id), `/knowledge?slug=${pageA.slug}`, `${label}: notice link A`);
    assert.equal(noticeLinkByPage.get(pageB.id), `/knowledge?slug=${pageB.slug}`, `${label}: notice link B`);
  };

  await checkCounts('after concurrent create');

  // Replaying an Idempotency-Key returns the original page without duplicating rows or side effects.
  const replayRes = await createPage(payloadA, { 'Idempotency-Key': keyA });
  assert.equal(replayRes.status, 201);
  const replayed = await replayRes.json() as { id: string; slug: string; title: string };
  assert.equal(replayed.id, pageA.id);
  assert.equal(replayed.slug, pageA.slug);

  await checkCounts('after idempotent replay');
});
