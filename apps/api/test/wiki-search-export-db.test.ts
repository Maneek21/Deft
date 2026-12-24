/**
 * The Knowledge export has the whole page but not its embedding.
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
    await client.query('DELETE FROM wiki_pages WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM org_members WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM orgs WHERE id=$1', [orgId]);
    await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [[userId, otherId]]);
    await client.end();
  }
  await closeDb();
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
