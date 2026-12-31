import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import pg from 'pg';
import { wikiRoutes } from '../src/routes/wiki.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID();
const member = randomUUID();

const formulaId = randomUUID();
const quotedId = randomUUID();
const plainId = randomUUID();

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Wiki CSV Export', $2)`, [org, `wcsv-${run}`]);
  await c.query(
    `INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, 'CSV Member', 'human', false, 'hash')`,
    [member, `wcsv-${run}@test.local`],
  );
  await c.query(
    `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`,
    [org, member],
  );
  await c.query(
    `INSERT INTO wiki_pages (id, org_id, scope, user_id, type, title, slug, summary, content, confidence, version, is_deleted) VALUES
      ($1, $4, 'org', $5, 'fact', '=SUM(A1:A2)', $6, '+cmd', '-1+1', 1, 1, false),
      ($2, $4, 'org', $5, 'fact', E'Say "hi", now\\nline 2', $7, 'a, b', E'line 1\\n"quoted"', 1, 1, false),
      ($3, $4, 'org', $5, 'fact', 'Plain title', $8, null, 'Plain body', 1, 1, false)`,
    [formulaId, quotedId, plainId, org, member, `wcsv-f-${run}`, `wcsv-q-${run}`, `wcsv-p-${run}`],
  );
});

after(async () => {
  await c.query(`DELETE FROM wiki_pages WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM org_members WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM users WHERE id = $1`, [member]);
  await c.query(`DELETE FROM orgs WHERE id = $1`, [org]);
  await c.end();
});

test('the Knowledge CSV writes its cells as the task export does', async () => {
  const app = new Hono();
  app.use('*', async (ctx, next) => {
    ctx.set('user', { id: member, org_id: org, email: `wcsv-${run}@test.local`, sid: 's', role: 'member' } as never);
    await next();
  });
  app.route('/api/wiki', wikiRoutes);

  const res = await app.request('/api/wiki/export?format=csv');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-disposition'), 'attachment; filename="wiki-export.csv"');
  const csv = await res.text();
  assert.ok(csv.startsWith('id,title,type,scope,confidence,version,summary,content,created_at,updated_at\n'));
  assert.equal(csv.includes('\r\n'), false, 'keeps LF line ends');

  for (const row of [
    `${formulaId},'=SUM(A1:A2),fact,org,1,1,'+cmd,'-1+1,`,
    `${quotedId},"Say ""hi"", now\nline 2",fact,org,1,1,"a, b","line 1\n""quoted""",`,
    `${plainId},Plain title,fact,org,1,1,,Plain body,`,
  ]) assert.ok(csv.includes(row), `${row}\n---\n${csv}`);
});
