// The notices about a new Knowledge page that could not be written with it are
// written later by the job queue: once, and to those who may read it then.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { nativeMentionReaches } from '../src/lib/native-mentions.js';
import { wikiRoutes } from '../src/routes/wiki.js';
import { _getAgentJobHandlerForTest as handlerOf } from '../src/workers/index.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID(), room = randomUUID();
const author = randomUUID(), stays = randomUUID(), leaves = randomUUID(), joins = randomUUID(), outside = randomUUID();
const app = new Hono();
app.use('*', async (ctx, next) => { ctx.set('user' as never, { id: author, org_id: org, role: 'member' } as never); await next(); });
app.route('/', wikiRoutes);
const make = async (title: string) => {
  const res = await app.request('/', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title, content: `Text [[deft:person:${author}]]`, type: 'fact', scope: 'space', space_id: room }) });
  assert.equal(res.status, 201);
  return await res.json() as { id: string; slug: string };
};
const told = async (pageId: string) => (await c.query(`SELECT user_id, title, body, link FROM notifications WHERE org_id = $1 AND metadata->>'wiki_page_id' = $2 AND type = 'wiki_update'`, [org, pageId])).rows;
const jobs = async (pageId: string) => (await c.query(`SELECT id, name, queue, data, org_id FROM job_queue WHERE org_id = $1 AND name = 'wiki-page-notices' AND data->>'pageId' = $2`, [org, pageId])).rows;
const inRoom = (user: string) => c.query('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [room, user]);

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)', [org, 'Late notices', `late-notices-${org}`]);
  for (const id of [author, stays, leaves, joins, outside]) {
    await c.query(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, 'Person', 'human', false)`, [id, `${id}@example.test`]);
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`, [org, id]);
  }
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'press', 'private', $3)`, [room, org, author]);
  for (const user of [author, stays, leaves]) await inRoom(user);
  // No notice of this workspace can be stored while it is there.
  await c.query(`CREATE FUNCTION late_notices_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no notices now'; END $$`);
});
after(async () => {
  await c.query('DROP TRIGGER IF EXISTS late_notices ON notifications');
  await c.query('DROP FUNCTION IF EXISTS late_notices_refuse()');
  await c.query('DELETE FROM job_queue WHERE org_id = $1', [org]);
  await c.end();
});

test('a page whose notices fail is made, and its readers are told once later', async () => {
  await c.query(`CREATE TRIGGER late_notices BEFORE INSERT ON notifications FOR EACH ROW WHEN (NEW.org_id = '${org}') EXECUTE FUNCTION late_notices_refuse()`);
  const page = await make('Late page');
  assert.deepEqual(await told(page.id), []);
  const [job, ...more] = await jobs(page.id);
  assert.ok(job && more.length === 0, 'one job');
  assert.deepEqual(job.data, { orgId: org, actorId: author, pageId: page.id }, 'ids only');
  const run = async (data = job.data) => (await handlerOf(job.name))!({ id: job.id, name: job.name, attempts: 0, data, orgId: org } as never);
  // Still not possible: it fails, so that the queue tries again, and tells nobody by half.
  await assert.rejects(run());
  assert.deepEqual(await told(page.id), []);

  await c.query('DROP TRIGGER late_notices ON notifications');
  await c.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [room, leaves]);
  await inRoom(joins);
  await run({ ...job.data, orgId: randomUUID() });
  assert.deepEqual(await told(page.id), [], 'not for another workspace');
  await Promise.all([run(), run()]);
  await run();
  const rows = await told(page.id);
  assert.deepEqual(rows.map((row) => row.user_id).sort(), [stays, joins].sort(), 'who may read it now, once each');
  assert.deepEqual([rows[0].title, rows[0].body, rows[0].link], ['New wiki page: Late page', 'A new fact page was created', `/knowledge?slug=${page.slug}`]);
});

test('a page whose notices are written leaves no job, and one that was deleted meanwhile tells nobody', async () => {
  const page = await make('Prompt page');
  assert.equal((await told(page.id)).length, 2);
  assert.deepEqual(await jobs(page.id), []);
  const gone = await make('Gone page');
  await c.query(`DELETE FROM notifications WHERE org_id = $1`, [org]);
  await c.query('UPDATE wiki_pages SET is_deleted = true WHERE id = $1', [gone.id]);
  await (await handlerOf('wiki-page-notices'))!({ id: randomUUID(), name: 'wiki-page-notices', attempts: 0, data: { orgId: org, actorId: author, pageId: gone.id }, orgId: org } as never);
  assert.deepEqual(await told(gone.id), []);
});

test('somebody who names themself is not told by it, somebody else is', async (t) => {
  const before = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  t.after(() => { if (before === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED; else process.env.DEFT_NATIVE_MENTIONS_ENABLED = before; });
  const page = await make('Names');
  const text = `[[deft:person:${author}]] and [[deft:person:${stays}]] and [[deft:person:${outside}]]`;
  const reaches = (person: string) => nativeMentionReaches({ orgId: org, userId: author }, { kind: 'wiki_page', id: page.id }, text, person);
  assert.deepEqual([await reaches(author), await reaches(stays), await reaches(outside)], [false, true, false]);
});
