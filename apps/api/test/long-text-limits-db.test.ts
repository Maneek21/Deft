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
import { issuePersonalMcpToken } from '../src/lib/mcp-token.js';
import { humanCommentOnTask, humanWikiUpsert, type HumanToolContext } from '../src/lib/mcp-tools/human.js';
import type { ToolContext } from '../src/lib/mcp-tools/types.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set matching DATABASE_URL and DEFT_TEST_DATABASE_URL to a disposable test database';
const COMMENT = 50_000, PAGE = 500_000;
const COMMENT_REFUSED = 'Comment is too long (50,000 characters max).';
const PAGE_REFUSED = 'Page is too long (500,000 characters max).';
const orgId = randomUUID(), personId = randomUUID(), spaceId = randomUUID(), projectId = randomUUID(), taskId = randomUUID();
const agentTaskId = randomUUID(), employeeId = randomUUID(), employeeUserId = randomUUID();
const employeeSlug = `scout-${employeeId}`;
let client: pg.Client | undefined;
let app: Hono;
let taskUpdate: typeof import('../src/lib/mcp-tools/writes.js').taskUpdate;
let executeTaskUpdate: typeof import('../src/lib/mcp-tools/writes.js').executeTaskUpdate;
let wikiCreate: typeof import('../src/lib/mcp-tools/wiki-create.js').wikiCreate;
let wikiUpdate: typeof import('../src/lib/mcp-tools/wiki-create.js').wikiUpdate;
let memoryWrite: typeof import('../src/lib/mcp-tools/memory.js').memoryWrite;
let memoryUpdate: typeof import('../src/lib/mcp-tools/memory-update.js').memoryUpdate;
let executeMemoryUpdate: typeof import('../src/lib/mcp-tools/memory-update.js').executeMemoryUpdate;
const q = async (text: string, values: unknown[] = []) => (await client!.query(text, values)).rows as any[];
const ctx: HumanToolContext = {
  org_id: orgId, user_id: personId, role: 'owner', principal_kind: 'human',
  scopes: ['read:workspace', 'read:tasks', 'write:tasks', 'read:wiki', 'write:wiki'],
};
const agentCtx: ToolContext = {
  org_id: orgId, employee_id: employeeId, employee_slug: employeeSlug, trust_level: 'autonomous',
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
  const { tokenId } = await issuePersonalMcpToken({
    orgId, userId: personId, createdBy: personId, name: 'Personal text limits', scopes: ctx.scopes,
  });
  ctx.token_id = tokenId;
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'long-text','public',$3)", [spaceId, orgId, personId]);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), spaceId, personId]);
  await q("INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,'Long text','LTX',$3)", [projectId, orgId, personId]);
  await q("INSERT INTO tasks(id,org_id,project_id,number,title,status,created_by) VALUES($1,$2,$3,1,'A task','in_progress',$4)", [taskId, orgId, projectId, personId]);
  await q("INSERT INTO tasks(id,org_id,project_id,number,title,status,created_by) VALUES($1,$2,$3,2,'Before update','in_progress',$4)", [agentTaskId, orgId, projectId, personId]);
  await q("INSERT INTO users(id,email,name,kind,is_agent,agent_employee_id) VALUES($1,$2,'Scout','agent',true,$3)", [employeeUserId, `${employeeUserId}@example.test`, employeeId]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, employeeUserId]);
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by)
    VALUES($1,$2,$3,'Scout',$4,'custom','Made-up agent.','autonomous',true,true,'custom_mcp',$5)`, [employeeId, orgId, employeeUserId, employeeSlug, personId]);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), spaceId, employeeUserId]);
  const [{ taskRoutes }, { wikiRoutes }, { knowledgeRoutes }, writesMod, memoryMod, memoryUpdateMod, wikiCreateMod] = await Promise.all([
    import('../src/routes/tasks.js'), import('../src/routes/wiki.js'), import('../src/routes/knowledge.js'),
    import('../src/lib/mcp-tools/writes.js'), import('../src/lib/mcp-tools/memory.js'), import('../src/lib/mcp-tools/memory-update.js'),
    import('../src/lib/mcp-tools/wiki-create.js'),
  ]);
  taskUpdate = writesMod.taskUpdate;
  executeTaskUpdate = writesMod.executeTaskUpdate;
  wikiCreate = wikiCreateMod.wikiCreate;
  wikiUpdate = wikiCreateMod.wikiUpdate;
  memoryWrite = memoryMod.memoryWrite;
  memoryUpdate = memoryUpdateMod.memoryUpdate;
  executeMemoryUpdate = memoryUpdateMod.executeMemoryUpdate;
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
  const tool = await humanWikiUpsert({ title: 'Assistant page', content: words(PAGE + 1) } as any, ctx) as any;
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
  const toolLonger = await humanWikiUpsert({ slug, scope: 'space', space_id: spaceId, title: 'Old long page', content: words(PAGE + 101) }, ctx) as any;
  assert.equal(toolLonger.isError, true);
  assert.equal(toolText(toolLonger), PAGE_REFUSED);
  assert.equal(await length(), PAGE + 100);

  // Allowed when leaving the text alone (metadata-only edit, or same text sent back).
  assert.equal((await call('PATCH', `/wiki/${slug}`, { title: 'Renamed old page' })).status, 200);
  assert.equal((await call('PATCH', `/wiki/${slug}`, { title: 'Renamed again', content: original })).status, 200);
  assert.equal((await call('PATCH', `/spaces/${spaceId}/knowledge/${id}`, { title: 'Panel renamed' })).status, 200);
  assert.equal((await call('PATCH', `/spaces/${spaceId}/knowledge/${id}`, { title: 'Panel renamed again', content: original })).status, 200);
  const toolSame = await humanWikiUpsert({ slug, scope: 'space', space_id: spaceId, title: 'Assistant renamed', content: original }, ctx) as any;
  assert.notEqual(toolSame.isError, true, toolText(toolSame));
  assert.equal(await length(), PAGE + 100);

  // Allowed when made shorter, even while still over the 500,000 limit.
  assert.equal((await call('PATCH', `/spaces/${spaceId}/knowledge/${id}`, { content: words(PAGE + 99) })).status, 200);
  assert.equal(await length(), PAGE + 99);
  assert.equal((await call('PATCH', `/wiki/${slug}`, { content: words(PAGE + 98) })).status, 200);
  assert.equal(await length(), PAGE + 98);
});

test('a personal wiki retry key cannot authorize an unverified create or edit', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = randomUUID(), slug = `keyed-page-${id}`;
  const original = words(PAGE + 100);
  const state = async () => ({
    pages: await q('SELECT id, title, content, version FROM wiki_pages WHERE org_id=$1 ORDER BY id', [orgId]),
    history: await q('SELECT v.id FROM wiki_page_versions v JOIN wiki_pages p ON p.id=v.page_id WHERE p.org_id=$1 ORDER BY v.id', [orgId]),
    receipts: await q('SELECT id FROM native_create_requests WHERE org_id=$1 ORDER BY id', [orgId]),
    operations: await q('SELECT id FROM wiki_ops_log WHERE org_id=$1 ORDER BY id', [orgId]),
  });
  const denied = async (input: Parameters<typeof humanWikiUpsert>[0]) => {
    const before = await state();
    const result = await humanWikiUpsert({ ...input, idempotency_key: randomUUID() }, ctx);
    assert.equal(result.isError, true);
    assert.equal(toolText(result), 'UNKNOWN_COMPLETION: Check the original receipt before trying again.');
    assert.deepEqual(await state(), before);
  };
  await denied({ title: 'Assistant page', content: words(PAGE + 1) });
  await denied({ title: 'New keyed page', content: 'Within the limit.' });
  await q("INSERT INTO wiki_pages(id,org_id,scope,space_id,user_id,type,title,slug,content,created_via) VALUES($1,$2,'space',$3,$4,'fact','Old keyed page',$5,$6,'manual')",
    [id, orgId, spaceId, personId, slug, original]);
  const target = { slug, scope: 'space', space_id: spaceId };
  await denied({ ...target, title: 'Old long page', content: words(PAGE + 101) });
  await denied({ ...target, title: 'Assistant renamed', content: original });
  await denied({ ...target, title: 'Raced upsert', content: words(PAGE + 50) });
});

test('a save that waited for another one is measured against the page as it is then', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const waiting = async () => {
    await q('SELECT pg_stat_clear_snapshot()');
    return (await q('SELECT count(*)::int AS n FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))'))[0].n as number;
  };
  // The page is over the limit when the save reads it. While the save waits for
  // the row, another save makes the page short; the waiting one must not make it long again.
  const raced = async (title: string, id: string, save: (content: string) => Promise<string>) => {
    let answer = Promise.resolve('');
    await q('BEGIN');
    try {
      await q("UPDATE wiki_pages SET content='Made short.' WHERE id=$1", [id]);
      answer = save(words(PAGE + 50));
      const until = Date.now() + 20_000;
      while (await waiting() === 0) {
        assert.ok(Date.now() < until, `${title}: the save never waited for the row`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally { await q('COMMIT'); }
    const said = await answer;
    assert.ok(said.includes(PAGE_REFUSED), `${title}: ${said.slice(0, 200)}`);
    assert.deepEqual(await q('SELECT content FROM wiki_pages WHERE id=$1', [id]), [{ content: 'Made short.' }], title);
    assert.deepEqual(await q('SELECT id FROM wiki_page_versions WHERE page_id=$1', [id]), [], `${title}: a refused save leaves no history entry`);
  };
  const longPage = async (title: string) => {
    const id = randomUUID(), slug = `raced-${id}`;
    await q("INSERT INTO wiki_pages(id,org_id,scope,space_id,user_id,type,title,slug,content,created_via) VALUES($1,$2,'space',$3,$4,'fact',$5,$6,$7,'manual')",
      [id, orgId, spaceId, personId, title, slug, words(PAGE + 100)]);
    return { id, slug };
  };
  const patched = async (path: string, content: string) => {
    const result = await call('PATCH', path, { content });
    return result.status === 400 ? String(result.body.error) : JSON.stringify(result);
  };

  const page = await longPage('Raced page');
  await raced('Raced page', page.id, (content) => patched(`/wiki/${page.slug}`, content));
  const entry = await longPage('Raced entry');
  await raced('Raced entry', entry.id, (content) => patched(`/spaces/${spaceId}/knowledge/${entry.id}`, content));
  const upserted = await longPage('Raced upsert');
  await raced('Raced upsert', upserted.id, async (content) => toolText(await humanWikiUpsert({
    slug: upserted.slug, scope: 'space', space_id: spaceId, title: 'Raced upsert', content,
  }, ctx)));

  const key = randomUUID();
  const remember = async (body: string) => toolText(await memoryWrite({
    caller_employee_slug: employeeSlug, title: 'Raced memory', body, type: 'fact', idempotency_key: key,
  }, agentCtx));
  const memoryId = JSON.parse(await remember('A short start.')).page_id as string;
  await q('UPDATE wiki_pages SET content=$2 WHERE id=$1', [memoryId, words(PAGE + 100)]);
  await raced('Raced memory', memoryId, remember);
});

test('nobody is asked to approve a page that is too long to be saved', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const asking: ToolContext = { ...agentCtx, trust_level: 'conservative' };
  const queued = async () => (await q('SELECT action FROM agent_actions WHERE org_id=$1 ORDER BY created_at', [orgId])).map((row) => row.action);
  const before = await queued();
  const pageId = randomUUID();
  await q("INSERT INTO wiki_pages(id,org_id,scope,space_id,user_id,type,title,slug,content,created_via) VALUES($1,$2,'space',$3,$4,'fact','Asked page',$5,$6,'manual')",
    [pageId, orgId, spaceId, personId, `asked-${pageId}`, words(PAGE + 100)]);
  const create = (content: string) => wikiCreate({
    caller_employee_slug: employeeSlug, title: 'Asked new page', content, type: 'fact', scope: 'space', space_id: spaceId,
  } as Parameters<typeof wikiCreate>[0], asking);
  const update = (content: string) => wikiUpdate({ caller_employee_slug: employeeSlug, page_id: pageId, patch: { content } }, asking);

  for (const result of [await create(words(PAGE + 1)), await update(words(PAGE + 101))]) {
    assert.equal(result.isError, true);
    assert.equal(toolText(result), PAGE_REFUSED);
  }
  assert.deepEqual(await queued(), before);

  // At the limit, or an older long page made no longer: the person is asked as before.
  for (const result of [await create(words(PAGE)), await update(words(PAGE + 99))]) assert.notEqual(result.isError, true, toolText(result));
  assert.deepEqual(await queued(), [...before, 'wiki_create', 'wiki_update']);
});

test('MCP task_update refuses an over-limit comment before saving any task field and accepts 50,000 characters', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const over = await taskUpdate({ caller_employee_slug: employeeSlug, task_id: agentTaskId, patch: { title: 'Half done', comment: words(COMMENT + 1) } }, agentCtx);
  assert.equal(over.isError, true);
  assert.equal(toolText(over), COMMENT_REFUSED);
  const overExec = await executeTaskUpdate({ caller_employee_slug: employeeSlug, task_id: agentTaskId, patch: { title: 'Half done', comment: words(COMMENT + 1) } }, agentCtx, { skipReceipt: true });
  assert.equal(overExec.isError, true);
  assert.equal(toolText(overExec), COMMENT_REFUSED);
  assert.deepEqual(await q('SELECT title FROM tasks WHERE id=$1', [agentTaskId]), [{ title: 'Before update' }]);
  assert.deepEqual(await q('SELECT id FROM task_comments WHERE task_id=$1', [agentTaskId]), []);

  const exact = await taskUpdate({ caller_employee_slug: employeeSlug, task_id: agentTaskId, patch: { title: 'Updated cleanly', comment: words(COMMENT) } }, agentCtx);
  assert.notEqual(exact.isError, true, toolText(exact));
  assert.deepEqual(await q('SELECT title FROM tasks WHERE id=$1', [agentTaskId]), [{ title: 'Updated cleanly' }]);
  assert.deepEqual((await q('SELECT char_length(content) AS n FROM task_comments WHERE task_id=$1', [agentTaskId])).map((row) => row.n), [COMMENT]);
});

test('MCP memory_write refuses an over-limit body before content scans and accepts 500,000 characters', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const over = await memoryWrite({
    caller_employee_slug: employeeSlug,
    title: 'Too long memory',
    body: `${words(PAGE + 1)} Bearer token_value_1234567890`,
    type: 'fact',
    idempotency_key: randomUUID(),
  }, agentCtx);
  assert.equal(over.isError, true);
  assert.equal(toolText(over), PAGE_REFUSED);
  assert.deepEqual(await q("SELECT id FROM wiki_pages WHERE org_id=$1 AND title='Too long memory'", [orgId]), []);

  const exact = await memoryWrite({
    caller_employee_slug: employeeSlug,
    title: 'Exact memory',
    body: words(PAGE),
    type: 'fact',
    idempotency_key: randomUUID(),
  }, agentCtx);
  assert.notEqual(exact.isError, true, toolText(exact));
  assert.deepEqual(await q("SELECT char_length(content) AS n FROM wiki_pages WHERE org_id=$1 AND title='Exact memory'", [orgId]), [{ n: PAGE }]);
});

test('MCP memory_write lets an employee save its own over-limit page again unchanged or shorter, never longer', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const key = randomUUID();
  const write = (length: number) => memoryWrite({
    caller_employee_slug: employeeSlug, title: 'Old long memory', body: words(length), type: 'fact', idempotency_key: key,
  }, agentCtx);
  const first = await write(1_000);
  assert.notEqual(first.isError, true, toolText(first));
  const length = async () => (await q("SELECT char_length(content) AS n FROM wiki_pages WHERE org_id=$1 AND title='Old long memory'", [orgId])).map((row) => row.n);
  // As if it had been saved before there was a limit.
  await q("UPDATE wiki_pages SET content=$2 WHERE org_id=$1 AND title='Old long memory'", [orgId, words(PAGE + 100)]);

  const longer = await write(PAGE + 101);
  assert.equal(longer.isError, true);
  assert.equal(toolText(longer), PAGE_REFUSED);
  assert.deepEqual(await length(), [PAGE + 100]);

  const shorter = await write(PAGE + 99);
  assert.notEqual(shorter.isError, true, toolText(shorter));
  assert.deepEqual(await length(), [PAGE + 99]);
  const again = await write(PAGE + 99);
  assert.notEqual(again.isError, true, toolText(again));
  assert.equal(JSON.parse(toolText(again)).replayed, true);
  assert.deepEqual(await length(), [PAGE + 99]);
});

test('MCP memory_update enforces the 500,000 limit and lets an over-limit page be saved unchanged or shorter', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const normalId = randomUUID(), normalSlug = `agent-normal-${normalId}`;
  await q("INSERT INTO wiki_pages(id,org_id,scope,user_id,agent_employee_id,type,title,slug,content,created_via) VALUES($1,$2,'user',$3,$4,'fact','Agent normal',$5,'short','manual')",
    [normalId, orgId, employeeUserId, employeeId, normalSlug]);
  const normalOver = await memoryUpdate({ caller_employee_slug: employeeSlug, slug: normalSlug, patch: { body: words(PAGE + 1) } }, agentCtx);
  assert.equal(normalOver.isError, true);
  assert.equal(toolText(normalOver), PAGE_REFUSED);
  assert.deepEqual(await q('SELECT content FROM wiki_pages WHERE id=$1', [normalId]), [{ content: 'short' }]);
  const normalExact = await memoryUpdate({ caller_employee_slug: employeeSlug, slug: normalSlug, patch: { body: words(PAGE) } }, agentCtx);
  assert.notEqual(normalExact.isError, true, toolText(normalExact));
  assert.deepEqual(await q('SELECT char_length(content) AS n FROM wiki_pages WHERE id=$1', [normalId]), [{ n: PAGE }]);

  const longId = randomUUID(), longSlug = `agent-long-${longId}`;
  const original = words(PAGE + 100);
  await q("INSERT INTO wiki_pages(id,org_id,scope,user_id,agent_employee_id,type,title,slug,content,created_via) VALUES($1,$2,'user',$3,$4,'fact','Agent old long',$5,$6,'manual')",
    [longId, orgId, employeeUserId, employeeId, longSlug, original]);
  const length = async () => (await q('SELECT char_length(content) AS n FROM wiki_pages WHERE id=$1', [longId]))[0].n;

  const grow = await memoryUpdate({ caller_employee_slug: employeeSlug, slug: longSlug, patch: { body: words(PAGE + 101) } }, agentCtx);
  assert.equal(grow.isError, true);
  assert.equal(toolText(grow), PAGE_REFUSED);
  const growExec = await executeMemoryUpdate({ caller_employee_slug: employeeSlug, slug: longSlug, patch: { body: words(PAGE + 101) } }, agentCtx, { skipReceipt: true });
  assert.equal(growExec.isError, true);
  assert.equal(toolText(growExec), PAGE_REFUSED);
  assert.equal(await length(), PAGE + 100);

  const same = await memoryUpdate({ caller_employee_slug: employeeSlug, slug: longSlug, patch: { title: 'Agent renamed', body: original } }, agentCtx);
  assert.notEqual(same.isError, true, toolText(same));
  assert.equal(await length(), PAGE + 100);

  const shorter = await memoryUpdate({ caller_employee_slug: employeeSlug, slug: longSlug, patch: { body: words(PAGE + 99) } }, agentCtx);
  assert.notEqual(shorter.isError, true, toolText(shorter));
  assert.equal(await length(), PAGE + 99);
});
