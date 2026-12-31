import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import pg from 'pg';
import { knowledgeRoutes } from '../src/routes/knowledge.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID();
const member = randomUUID();
const spaceId = randomUUID();

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Entry Link', $2)`, [org, `kel-${run}`]);
  await c.query(
    `INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, 'KEL Member', 'human', false, 'hash')`,
    [member, `kel-${run}@test.local`],
  );
  await c.query(
    `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`,
    [org, member],
  );
  await c.query(
    `INSERT INTO spaces (id, org_id, name, type, created_by, is_archived) VALUES ($1, $2, 'kel room', 'private', $3, false)`,
    [spaceId, org, member],
  );
  await c.query(
    `INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`,
    [spaceId, member],
  );
});

after(async () => {
  await c.query(`DELETE FROM job_queue WHERE name = 'embed-content' AND data->>'source_id' IN (SELECT id FROM wiki_pages WHERE org_id = $1)`, [org]).catch(() => {});
  await c.query(`DELETE FROM wiki_ops_log WHERE org_id = $1`, [org]).catch(() => {});
  await c.query(`DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = $1)`, [org]).catch(() => {});
  await c.query(`DELETE FROM wiki_citations WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = $1)`, [org]);
  await c.query(`DELETE FROM wiki_pages WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM space_members WHERE space_id = $1`, [spaceId]);
  await c.query(`DELETE FROM spaces WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM org_members WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM users WHERE id = $1`, [member]);
  await c.query(`DELETE FROM orgs WHERE id = $1`, [org]);
  await c.end();
});

function app() {
  const hono = new Hono();
  hono.use('*', async (ctx, next) => {
    ctx.set('user', { id: member, org_id: org, email: `kel-${run}@test.local`, sid: 's', role: 'member' } as never);
    await next();
  });
  hono.route('/api/spaces', knowledgeRoutes);
  return hono;
}

async function call(method: string, path: string, body?: unknown) {
  const res = await app().request(path, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, text, body: json };
}

async function pageCount(): Promise<number> {
  const { rows } = await c.query(`SELECT count(*)::int AS n FROM wiki_pages WHERE org_id = $1 AND is_deleted = false`, [org]);
  return Number(rows[0]!.n);
}

test('POST rejects non-string metadata.url with 400 and stores nothing; null, missing, and text work', async () => {
  const beforeCount = await pageCount();
  for (const bad of [{ url: 42 }, { url: { href: 'https://example.test' } }]) {
    const res = await call('POST', `/api/spaces/${spaceId}/knowledge`, {
      type: 'resource', title: 'Bad link', content: 'body', metadata: bad,
    });
    assert.equal(res.status, 400, res.text);
    assert.equal(res.body?.code, 'VALIDATION_ERROR');
  }
  assert.equal(await pageCount(), beforeCount, 'rejected POST stored nothing');

  for (const [label, metadata] of [
    ['null url', { url: null }],
    ['missing url', {}],
    ['text url', { url: 'https://docs.example.test' }],
  ] as const) {
    const res = await call('POST', `/api/spaces/${spaceId}/knowledge`, {
      type: 'resource', title: `Good ${label}`, content: 'body', metadata,
    });
    assert.equal(res.status, 201, `${label}: ${res.text}`);
  }
  assert.equal(await pageCount(), beforeCount + 3);
});

test('PATCH rejects non-string metadata.url and leaves stored row intact; valid values and stored bad entry still work', async () => {
  const storedId = randomUUID();
  await c.query(
    `INSERT INTO wiki_pages (id, org_id, scope, space_id, origin_space_id, user_id, type, title, slug, content, metadata, confidence, is_deleted)
     VALUES ($1, $2, 'space', $3, $3, $4, 'resource', 'Legacy bad link', $5, 'body', '{"url": 99}'::jsonb, 1, false)`,
    [storedId, org, spaceId, member, `kel-legacy-${run}`],
  );

  // Stored entry with a non-string url can still be listed.
  const listed = await call('GET', `/api/spaces/${spaceId}/knowledge`);
  assert.equal(listed.status, 200, listed.text);
  assert.ok(listed.body.entries.some((e: any) => e.id === storedId));

  // PATCH rejects number and object url, leaving stored metadata intact.
  for (const bad of [{ url: 123 }, { url: { href: 'https://example.test' } }]) {
    const res = await call('PATCH', `/api/spaces/${spaceId}/knowledge/${storedId}`, {
      title: 'Should not save', metadata: bad,
    });
    assert.equal(res.status, 400, res.text);
    assert.equal(res.body?.code, 'VALIDATION_ERROR');
  }
  const { rows: afterBad } = await c.query(`SELECT title, metadata FROM wiki_pages WHERE id = $1`, [storedId]);
  assert.equal(afterBad[0]!.title, 'Legacy bad link');
  assert.deepEqual(afterBad[0]!.metadata, { url: 99 });

  // Stored entry can still be edited without metadata, then with null / missing / text url, then deleted.
  assert.equal((await call('PATCH', `/api/spaces/${spaceId}/knowledge/${storedId}`, { title: 'Renamed legacy' })).status, 200);
  assert.equal((await call('PATCH', `/api/spaces/${spaceId}/knowledge/${storedId}`, { metadata: { url: null } })).status, 200);
  assert.equal((await call('PATCH', `/api/spaces/${spaceId}/knowledge/${storedId}`, { metadata: {} })).status, 200);
  assert.equal((await call('PATCH', `/api/spaces/${spaceId}/knowledge/${storedId}`, { metadata: { url: 'https://fixed.example.test' } })).status, 200);
  assert.equal((await call('DELETE', `/api/spaces/${spaceId}/knowledge/${storedId}`)).status, 200);
});
