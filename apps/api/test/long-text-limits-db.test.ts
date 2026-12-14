/**
 * Long text has a clear limit: a comment on a task (50,000 characters) and a
 * Knowledge page (500,000) are accepted at exactly that length and refused one
 * character over it with one clear message, storing nothing, from the web and
 * from an assistant. An existing page or comment already over the limit can
 * still be opened, and a page already over the limit can still be saved when
 * the save makes it shorter or leaves the text alone. Made-up people.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { humanCommentOnTask, humanWikiUpsert, type HumanToolContext } from '../src/lib/mcp-tools/human.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set matching DATABASE_URL and DEFT_TEST_DATABASE_URL to a disposable test database';
const COMMENT = 50_000, PAGE = 500_000;
const COMMENT_REFUSED = 'Comment is too long (50,000 characters max).';
const PAGE_REFUSED = 'Page is too long (500,000 characters max).';
const orgId = randomUUID(), personId = randomUUID(), spaceId = randomUUID(), projectId = randomUUID(), taskId = randomUUID();
let client: pg.Client | undefined;
let app: Hono;
const q = async (text: string, values: unknown[] = []) => (await client!.query(text, values)).rows as any[];
const ctx: HumanToolContext = {
  org_id: orgId, user_id: personId, role: 'owner', principal_kind: 'human',
  scopes: ['read:workspace', 'read:tasks', 'write:tasks', 'read:wiki', 'write:wiki'],
};
const words = (length: number) => 'plain words '.repeat(Math.ceil(length / 12)).slice(0, length - 1) + '.';

async function call(method: string, path: string, body?: unknown) {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const response = await app.request(path, init);
  return { status: response.status, body: await response.json() as any };
}
function refused(result: { status: number; body: any }, error: string) {
  assert.equal(result.status, 400, JSON.stringify(result.body).slice(0, 200));
  assert.deepEqual(result.body, { error, code: 'TEXT_TOO_LONG' });
}
const toolText = (result: any) => String(result.content?.[0]?.text ?? '');

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Long text', `long-text-${orgId}`]);
  await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Rowan Ash','human',false)", [personId, `${personId}@example.test`]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'owner',true)", [randomUUID(), orgId, personId]);
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'long-text','public',$3)", [spaceId, orgId, personId]);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), spaceId, personId]);
  await q("INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,'Long text','LTX',$3)", [projectId, orgId, personId]);
  await q("INSERT INTO tasks(id,org_id,project_id,number,title,status,created_by) VALUES($1,$2,$3,1,'A task','in_progress',$4)", [taskId, orgId, projectId, personId]);
  const [{ taskRoutes }, { wikiRoutes }, { knowledgeRoutes }] = await Promise.all([
    import('../src/routes/tasks.js'), import('../src/routes/wiki.js'), import('../src/routes/knowledge.js'),
  ]);
  app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: personId, org_id: orgId, email: `${personId}@example.test`, role: 'owner' } as never);
    await next();
  });
  app.route('/tasks', taskRoutes);
  app.route('/wiki', wikiRoutes);
  app.route('/spaces', knowledgeRoutes);
});

// The test database is disposable; only the connections need closing.
after(async () => { await client?.end(); await closeDb(); });

test('a comment on a task: 50,000 characters are saved, one more is refused and nothing is stored', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const saved = await call('POST', `/tasks/${taskId}/comments`, { content: words(COMMENT) });
  assert.equal(saved.status, 201, JSON.stringify(saved.body).slice(0, 200));
  refused(await call('POST', `/tasks/${taskId}/comments`, { content: words(COMMENT + 1) }), COMMENT_REFUSED);
  const tool = await humanCommentOnTask({ task_id: taskId, content: words(COMMENT + 1), idempotency_key: randomUUID() }, ctx) as any;
  assert.equal(tool.isError, true);
  assert.equal(toolText(tool), COMMENT_REFUSED);
  assert.deepEqual((await q('SELECT char_length(content) AS n FROM task_comments WHERE task_id=$1', [taskId])).map((row) => row.n), [COMMENT]);
});

test('a comment already over the limit can still be opened', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const commentId = randomUUID();
  const longComment = words(COMMENT + 100);
  await q('INSERT INTO task_comments(id,org_id,task_id,user_id,content) VALUES($1,$2,$3,$4,$5)',
    [commentId, orgId, taskId, personId, longComment]);
  const listed = await call('GET', `/tasks/${taskId}/comments`);
  assert.equal(listed.status, 200, JSON.stringify(listed.body).slice(0, 200));
  const found = (listed.body as Array<{ id: string; content: string }>).find((row) => row.id === commentId);
  assert.ok(found);
  assert.equal(found.content.length, COMMENT + 100);
});

test('a Knowledge page: 500,000 characters are saved, one more is refused, on create and on edit', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const made = await call('POST', '/wiki', { title: 'Long page', type: 'fact', content: words(PAGE) });
  assert.equal(made.status, 201, JSON.stringify(made.body).slice(0, 200));
  refused(await call('POST', '/wiki', { title: 'Longer page', type: 'fact', content: words(PAGE + 1) }), PAGE_REFUSED);
  refused(await call('PATCH', `/wiki/${made.body.slug}`, { title: 'Not this', content: words(PAGE + 1) }), PAGE_REFUSED);
  refused(await call('POST', `/spaces/${spaceId}/knowledge`, { type: 'fact', title: 'Panel page', content: words(PAGE + 1) }), PAGE_REFUSED);
  const tool = await humanWikiUpsert({ title: 'Assistant page', content: words(PAGE + 1), idempotency_key: randomUUID() } as any, ctx) as any;
  assert.equal(tool.isError, true);
  assert.equal(toolText(tool), PAGE_REFUSED);
  assert.deepEqual(await q('SELECT title, char_length(content) AS n FROM wiki_pages WHERE org_id=$1', [orgId]), [{ title: 'Long page', n: PAGE }]);
});

test('a page already over the limit can still be opened and edited without making it longer', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = randomUUID(), slug = `old-long-page-${id}`;
  const original = words(PAGE + 100);
  await q("INSERT INTO wiki_pages(id,org_id,scope,space_id,user_id,type,title,slug,content,created_via) VALUES($1,$2,'space',$3,$4,'fact','Old long page',$5,$6,'manual')",
    [id, orgId, spaceId, personId, slug, original]);
  const length = async () => (await q('SELECT char_length(content) AS n FROM wiki_pages WHERE id=$1', [id]))[0].n;

  // Can still be opened on both Knowledge surfaces.
  const opened = await call('GET', `/wiki/${slug}`);
  assert.equal(opened.status, 200, JSON.stringify(opened.body).slice(0, 200));
  assert.equal(opened.body.content.length, PAGE + 100);
  const panel = await call('GET', `/spaces/${spaceId}/knowledge`);
  assert.equal(panel.status, 200, JSON.stringify(panel.body).slice(0, 200));
  const listed = (panel.body.entries as Array<{ id: string; content: string }>).find((entry) => entry.id === id);
  assert.ok(listed);
  assert.equal(listed.content.length, PAGE + 100);

  // Refused when made longer.
  refused(await call('PATCH', `/wiki/${slug}`, { content: words(PAGE + 101) }), PAGE_REFUSED);
  refused(await call('PATCH', `/spaces/${spaceId}/knowledge/${id}`, { content: words(PAGE + 101) }), PAGE_REFUSED);
  const toolLonger = await humanWikiUpsert({ slug, scope: 'space', space_id: spaceId, title: 'Old long page', content: words(PAGE + 101), idempotency_key: randomUUID() }, ctx) as any;
  assert.equal(toolLonger.isError, true);
  assert.equal(toolText(toolLonger), PAGE_REFUSED);
  assert.equal(await length(), PAGE + 100);

  // Allowed when leaving the text alone (metadata-only edit, or same text sent back).
  assert.equal((await call('PATCH', `/wiki/${slug}`, { title: 'Renamed old page' })).status, 200);
  assert.equal((await call('PATCH', `/wiki/${slug}`, { title: 'Renamed again', content: original })).status, 200);
  assert.equal((await call('PATCH', `/spaces/${spaceId}/knowledge/${id}`, { title: 'Panel renamed' })).status, 200);
  assert.equal((await call('PATCH', `/spaces/${spaceId}/knowledge/${id}`, { title: 'Panel renamed again', content: original })).status, 200);
  const toolSame = await humanWikiUpsert({ slug, scope: 'space', space_id: spaceId, title: 'Assistant renamed', content: original, idempotency_key: randomUUID() }, ctx) as any;
  assert.notEqual(toolSame.isError, true, toolText(toolSame));
  assert.equal(await length(), PAGE + 100);

  // Allowed when made shorter, even while still over the 500,000 limit.
  assert.equal((await call('PATCH', `/spaces/${spaceId}/knowledge/${id}`, { content: words(PAGE + 99) })).status, 200);
  assert.equal(await length(), PAGE + 99);
  assert.equal((await call('PATCH', `/wiki/${slug}`, { content: words(PAGE + 98) })).status, 200);
  assert.equal(await length(), PAGE + 98);
});
