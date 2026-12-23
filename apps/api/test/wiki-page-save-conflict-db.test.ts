// Two people edit one Knowledge page. A save that names the version it was
// started from is refused when the text or the title changed since, and writes
// nothing. A save that replaces a text keeps that text in the history, also
// when two saves land together. A change that leaves the text and the title as
// they were (tags, confidence) is no conflict.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set matching DATABASE_URL and DEFT_TEST_DATABASE_URL to a disposable test database';
const orgId = randomUUID();
const room = randomUUID();
const ana = randomUUID();
const ben = randomUUID();
/** In the workspace, not in the room. */
const cleo = randomUUID();
const otherRoom = randomUUID();
const scout = { employee: randomUUID(), user: randomUUID(), slug: `scout-${randomUUID()}` };
let client: pg.Client;
let seeded = false;
let routes: Hono;
const q = (text: string, values: unknown[] = []) => client.query(text, values);

async function call(user: string, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: user, org_id: orgId, role: 'member', email: `${user}@example.test` } as any);
    await next();
  });
  app.route('/', routes);
  const response = await app.request(path, { method, ...(body === undefined ? {} : {
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }) });
  return { status: response.status, body: await response.json() as any };
}

async function page(type = 'fact', scope: 'org' | 'space' = 'org') {
  const id = randomUUID();
  const slug = `save-conflict-${id}`;
  await q(`INSERT INTO wiki_pages(id,org_id,scope,space_id,user_id,type,title,slug,content,tags,created_via)
    VALUES($1,$2,$3,$4,$5,$6,'Office hours',$7,'First text.',ARRAY['office'],'manual')`,
  [id, orgId, scope, scope === 'space' ? room : null, ana, type, slug]);
  return { id, slug, path: `/api/wiki/${slug}` };
}
const stored = async (id: string) =>
  (await q('SELECT title, content, version, previous_content, tags FROM wiki_pages WHERE id=$1', [id])).rows[0];
const history = async (id: string) =>
  (await q('SELECT version, title, content FROM wiki_page_versions WHERE page_id=$1 ORDER BY version', [id])).rows;

/** Runs the saves so that all of them have read the page before the first one writes. */
async function together<T>(id: string, saves: Array<() => Promise<T>>): Promise<T[]> {
  const holder = new pg.Client({ connectionString: url });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM wiki_pages WHERE id=$1 FOR UPDATE', [id]);
    const running = saves.map((save) => save());
    const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
    for (let i = 0; ; i++) {
      // A save behind another save waits for that one, not for the holder.
      const waiting = await q(`WITH RECURSIVE w(pid) AS (SELECT $1::int UNION
        SELECT a.pid FROM pg_stat_activity a JOIN w ON w.pid = ANY(pg_blocking_pids(a.pid)))
        SELECT count(*)::int AS n FROM w`, [pid]);
      if (waiting.rows[0].n > saves.length) break;
      assert.ok(i < 200, 'every save waits for the page');
      await new Promise((done) => setTimeout(done, 25));
    }
    await holder.query('COMMIT');
    return await Promise.all(running);
  } finally {
    await holder.end();
  }
}

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Page saves', `page-saves-${orgId}`]);
  seeded = true;
  for (const [id, name] of [[ana, 'Ana'], [ben, 'Ben'], [cleo, 'Cleo']]) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, name]);
    await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, id]);
  }
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Office room','private',$3)", [room, orgId, ana]);
  for (const id of [ana, ben]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, id]);
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Other room','private',$3)", [otherRoom, orgId, cleo]);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), otherRoom, cleo]);
  await q("INSERT INTO users(id,email,name,kind,is_agent,agent_employee_id) VALUES($1,$2,'Scout','agent',true,$3)", [scout.user, `${scout.user}@example.test`, scout.employee]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, scout.user]);
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by)
    VALUES($1,$2,$3,'Scout',$4,'custom','Made-up agent.','standard',true,true,'custom_mcp',$5)`, [scout.employee, orgId, scout.user, scout.slug, ana]);
  routes = new Hono();
  routes.route('/api/wiki', (await import('../src/routes/wiki.js')).wikiRoutes);
  routes.route('/api/decisions', (await import('../src/routes/decisions.js')).decisionRoutes);
  routes.route('/api/spaces', (await import('../src/routes/knowledge.js')).knowledgeRoutes);
});

after(async () => {
  if (seeded) {
    await q('DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id=$1)', [orgId]);
    await q('DELETE FROM space_members WHERE space_id=ANY($1::text[])', [[room, otherRoom]]);
    for (const table of ['action_receipts', 'attention_deliveries', 'attention_events', 'attention_items', 'wiki_links', 'wiki_ops_log', 'agent_actions', 'wiki_pages', 'notifications', 'spaces', 'org_members', 'agent_employees']) {
      await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    }
    await q('DELETE FROM orgs WHERE id=$1', [orgId]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [[ana, ben, cleo, scout.user]]);
  }
  await client?.end();
  await closeDb();
});

test('the second save from the same version is refused and writes nothing', { skip }, async () => {
  const p = await page();
  assert.equal((await call(ana, 'PATCH', p.path, { title: 'Office hours', content: 'Text by Ana.', base_version: 1 })).status, 200);
  const refused = await call(ben, 'PATCH', p.path, {
    title: 'Hours', content: 'Text by Ben.', tags: ['ben'], related_slugs: [], base_version: 1,
  });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, { error: 'This page was changed since you opened it', code: 'PAGE_CHANGED', current_version: 2 });
  assert.deepEqual(await stored(p.id), { title: 'Office hours', content: 'Text by Ana.', version: 2, previous_content: 'First text.', tags: ['office'] });
  assert.deepEqual(await history(p.id), [{ version: 1, title: 'Office hours', content: 'First text.' }]);
  const log = await q('SELECT 1 FROM wiki_ops_log WHERE page_id=$1', [p.id]);
  assert.equal(log.rowCount, 1, 'only the save that was made is in the activity');

  // Saved anyway, from the version the refusal named: the other text is in the history.
  assert.equal((await call(ben, 'PATCH', p.path, { content: 'Text by Ben.', base_version: refused.body.current_version })).status, 200);
  assert.equal((await stored(p.id)).content, 'Text by Ben.');
  assert.deepEqual((await history(p.id)).map((v) => v.content), ['First text.', 'Text by Ana.']);
});

test('a save without a version is not compared', { skip }, async () => {
  const p = await page();
  assert.equal((await call(ana, 'PATCH', p.path, { content: 'Text by Ana.' })).status, 200);
  assert.equal((await call(ben, 'PATCH', p.path, { content: 'Text by Ben.' })).status, 200);
  assert.deepEqual((await history(p.id)).map((v) => v.content), ['First text.', 'Text by Ana.']);
  assert.equal((await call(ben, 'PATCH', p.path, { content: 'Text by Ben.' })).body.code, 'EMPTY_UPDATE');
  assert.equal((await call(ben, 'PATCH', p.path, { content: 'x', base_version: 'one' })).status, 400);
});

test('two saves in the same instant both stay in the history', { skip }, async () => {
  const p = await page();
  const answers = await together(p.id, [
    () => call(ana, 'PATCH', p.path, { content: 'Text by Ana.' }),
    () => call(ben, 'PATCH', p.path, { content: 'Text by Ben.' }),
  ]);
  assert.deepEqual(answers.map((a) => a.status), [200, 200]);
  const now = await stored(p.id);
  const kept = await history(p.id);
  assert.equal(now.version, 3);
  assert.deepEqual(kept.map((v) => v.version), [1, 2]);
  assert.deepEqual([...kept.map((v) => v.content), now.content].sort(), ['First text.', 'Text by Ana.', 'Text by Ben.']);
  assert.equal(now.previous_content, kept[1].content);
});

test('of two saves in the same instant from one version, one is refused', { skip }, async () => {
  const p = await page();
  const answers = await together(p.id, [
    () => call(ana, 'PATCH', p.path, { content: 'Text by Ana.', base_version: 1 }),
    () => call(ben, 'PATCH', p.path, { content: 'Text by Ben.', base_version: 1 }),
  ]);
  assert.deepEqual(answers.map((a) => a.status).sort(), [200, 409]);
  assert.equal((await stored(p.id)).version, 2);
});

test('a new title is a change too, and the old one stays in the history', { skip }, async () => {
  const p = await page();
  assert.equal((await call(ana, 'PATCH', p.path, { title: 'Opening hours', content: 'First text.', base_version: 1 })).status, 200);
  const refused = await call(ben, 'PATCH', p.path, { title: 'Office hours', content: 'Text by Ben.', base_version: 1 });
  assert.equal(refused.body.code, 'PAGE_CHANGED');
  assert.equal((await stored(p.id)).title, 'Opening hours');
  assert.deepEqual(await history(p.id), [{ version: 1, title: 'Office hours', content: 'First text.' }]);
});

test('tags, confidence and the like are no conflict', { skip }, async () => {
  const { executeWikiUpdate } = await import('../src/lib/mcp-tools/wiki-create.js');
  const { executeMemoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  const ctx = { org_id: orgId, employee_id: scout.employee, employee_slug: scout.slug, trust_level: 'standard' } as any;
  const upkeep: Record<string, (p: { id: string; slug: string; path: string }) => Promise<unknown>> = {
    'a tag saved on the page': (p) => call(ana, 'PATCH', p.path, { tags: ['new'], base_version: 1 }),
    'a reversed decision': (p) => call(ana, 'PATCH', `/api/decisions/${p.id}`, { is_reversed: true }),
    'less confidence with age': (p) => q('UPDATE wiki_pages SET confidence = confidence - 0.1 WHERE id=$1', [p.id]),
    'tags by an agent': async (p) => {
      const done = await executeWikiUpdate({ caller_employee_slug: scout.slug, page_id: p.id, patch: { tags: ['agent'] } } as any, ctx, { skipReceipt: true });
      assert.equal(done.isError, false, done.content[0]?.text);
      assert.equal((await stored(p.id)).version, 2);
    },
    'confidence by an agent': async (p) => {
      const done = await executeMemoryUpdate({ slug: p.slug, patch: { confidence: 0.5 } } as any, ctx, { skipReceipt: true });
      assert.ok(!done.isError, done.content[0]?.text);
      assert.equal((await stored(p.id)).version, 2);
    },
  };
  for (const [name, change] of Object.entries(upkeep)) {
    const p = await page('decision');
    await change(p);
    const saved = await call(ben, 'PATCH', p.path, { title: 'Office hours', content: 'Text by Ben.', base_version: 1 });
    assert.equal(saved.status, 200, `${name}: ${JSON.stringify(saved.body)}`);
    assert.equal((await stored(p.id)).content, 'Text by Ben.', name);
  }
});

test('a private memory made workspace-wide does not bring its earlier text into the history', { skip }, async () => {
  const { executeMemoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  const ctx = { org_id: orgId, employee_id: scout.employee, employee_slug: scout.slug, trust_level: 'standard' } as any;
  const p = await page();
  await q("UPDATE wiki_pages SET scope='user', user_id=$2, agent_employee_id=$3 WHERE id=$1", [p.id, scout.user, scout.employee]);
  for (const patch of [{ body: 'A second private text.' }, { body: 'Text for everyone.', scope: 'org' }]) {
    const done = await executeMemoryUpdate({ slug: p.slug, patch } as any, ctx, { skipReceipt: true });
    assert.ok(!done.isError, done.content[0]?.text);
  }
  assert.equal((await stored(p.id)).content, 'Text for everyone.');
  assert.deepEqual(await history(p.id), []);
});

test('the history of a page starts where its present readers got it', { skip }, async () => {
  const { executeMemoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  const { wikiUpdate } = await import('../src/lib/mcp-tools/wiki-create.js');
  const ctx = { org_id: orgId, employee_id: scout.employee, employee_slug: scout.slug, trust_level: 'autonomous' } as any;
  const agent = (slug: string, patch: Record<string, unknown>) => wikiUpdate({ caller_employee_slug: scout.slug, slug, patch } as any, ctx);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, scout.user]);
  const versions = async (user: string, p: { path: string }) => {
    const { status, body } = await call(user, 'GET', `${p.path}/history`);
    assert.equal(status, 200);
    return body.versions.map((v: any) => [v.version, v.content]);
  };
  const log = (pageId: string, operation: string, details: object) => q(
    "INSERT INTO wiki_ops_log(id,org_id,operation,page_id,details,performed_by) VALUES($1,$2,$3,$4,$5::jsonb,'system')",
    [randomUUID(), orgId, operation, pageId, JSON.stringify(details)]);
  /** All that the activity log, the contradictions, the health check and the export tell this person. */
  const told = async (user: string) => JSON.stringify(await Promise.all(['log?limit=100', 'contradictions', 'doctor', 'export'].map(async (path) => {
    const { status, body } = await call(user, 'GET', `/api/wiki/${path}`);
    assert.equal(status, 200, path);
    return body;
  })));
  const open = await page();
  const memory = (slug: string, patch: Record<string, unknown>) => executeMemoryUpdate({ slug, patch } as any, ctx, { skipReceipt: true });
  for (const [name, change, text] of [
    ['memory_update', memory, undefined], ['memory_update with a new text', memory, 'Text for all.'],
    ['wiki_update', agent, undefined], ['wiki_update with a new text', agent, 'Text for all.'],
  ] as const) {
    const now = text ?? 'Text by Ben.';
    const p = await page('fact', 'space');
    assert.equal((await call(ana, 'PATCH', p.path, { content: 'Text by Ana.' })).status, 200);
    assert.equal((await call(ana, 'PATCH', p.path, { content: 'Text by Ben.' })).status, 200);
    assert.deepEqual(await versions(ben, p), [[2, 'Text by Ana.'], [1, 'First text.']], `${name}: control, the room has its history`);
    assert.equal((await call(cleo, 'GET', p.path)).status, 404, `${name}: control`);
    // What the log keeps of a page: a text, and what it says against another page, which it names by id or by slug.
    const words = ['Draft', 'Clash by id', 'Clash by slug'].map((word) => `${word} ${p.id}`);
    await log(p.id, 'suggest_update', { suggested_content: words[0] });
    await log(open.id, 'contradiction', { page_a: { id: open.id, slug: open.slug }, page_b: { id: p.id, slug: p.slug }, description: words[1] });
    await log(open.id, 'contradiction', { page_a: p.slug, page_b: open.slug, description: words[2] });
    const before = await told(ben);
    assert.deepEqual(words.filter((word) => !before.includes(word)), [], `${name}: control, the room reads them`);
    const done = await change(p.slug, { scope: 'org', ...(text ? { [change === memory ? 'body' : 'content']: text } : {}) });
    assert.ok(!done.isError, `${name}: ${done.content[0]?.text}`);
    for (const user of [cleo, ben]) {
      const { status, body } = await call(user, 'GET', p.path);
      assert.deepEqual([status, body.content, 'previous_content' in body], [200, now, false], name);
      const all = await told(user);
      assert.deepEqual(words.filter((word) => all.includes(word)), [], `${name}: entries from before`);
      assert.ok(!all.includes('"previous_content":'), name);
      const { entries } = (await call(user, 'GET', '/api/wiki/log?limit=100')).body;
      assert.equal(entries.filter((entry: any) => entry.page_id === p.id).length, 1, `${name}: the change itself`);
      assert.deepEqual(await versions(user, p), [], name);
      for (const version of [1, 2, 3]) assert.equal((await call(user, 'GET', `${p.path}/history/${version}`)).status, 404, `${name}: version ${version}`);
    }
    // From here on it has a history again, for everyone.
    assert.equal((await call(cleo, 'PATCH', p.path, { content: 'Text by Cleo.' })).status, 200);
    assert.deepEqual(await versions(ana, p), [[4, now]], name);
    assert.equal((await call(cleo, 'GET', `${p.path}/history/4`)).body.content, now, name);
    await log(open.id, 'contradiction', { page_a: { id: open.id, slug: open.slug }, page_b: { id: p.id, slug: p.slug }, description: `New clash ${p.id}` });
    assert.ok((await told(cleo)).includes(`New clash ${p.id}`), name);
  }
  // Another room: the same. A change that keeps the readers keeps the history.
  const p = await page('fact', 'space');
  assert.equal((await call(ana, 'PATCH', p.path, { content: 'Text by Ana.' })).status, 200);
  assert.ok(!(await agent(p.slug, { title: 'Opening hours' })).isError);
  assert.deepEqual((await versions(ben, p)).map(([version]: [number]) => version), [2, 1]);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), otherRoom, scout.user]);
  const moved = await agent(p.slug, { space_id: otherRoom });
  assert.ok(!moved.isError, moved.content[0]?.text);
  assert.deepEqual(await versions(cleo, p), []);
});

test('an edit in the channel panel is a new version with the text before it in the history', { skip }, async () => {
  for (const edit of [{ content: 'Text by Ana.' }, { title: 'Opening hours' }]) {
    const p = await page('fact', 'space');
    assert.equal((await call(ana, 'PATCH', `/api/spaces/${room}/knowledge/${p.id}`, edit)).status, 200);
    assert.equal((await stored(p.id)).version, 2);
    assert.deepEqual(await history(p.id), [{ version: 1, title: 'Office hours', content: 'First text.' }]);
    assert.equal((await call(ben, 'PATCH', p.path, { content: 'Text by Ben.', base_version: 1 })).status, 409);
  }
  const p = await page('fact', 'space');
  assert.equal((await call(ana, 'PATCH', `/api/spaces/${room}/knowledge/${p.id}`, { title: 'Office hours', content: 'First text.', metadata: { status: 'accepted' } })).status, 200);
  assert.equal((await stored(p.id)).version, 1, 'the same text is no new version');
});

test('a page replaced through a connected assistant keeps every text in the history', { skip }, async () => {
  const { humanWikiUpsert } = await import('../src/lib/mcp-tools/human/domains/knowledge.js');
  const p = await page();
  const upsert = (user: string, content: string) => () => humanWikiUpsert(
    { title: 'Office hours', slug: p.slug, content, scope: 'org', idempotency_key: randomUUID() } as any,
    { org_id: orgId, user_id: user, role: 'member', scopes: ['write:wiki'] } as any,
  );
  for (const done of await together(p.id, [upsert(ana, 'Text by Ana.'), upsert(ben, 'Text by Ben.')])) assert.ok(!done.isError, done.content[0]?.text);
  const kept = await history(p.id);
  assert.deepEqual([...kept.map((v) => v.content), (await stored(p.id)).content].sort(), ['First text.', 'Text by Ana.', 'Text by Ben.']);
});

test('a page written by the assistant is a new version with the text before it in the history', { skip }, async () => {
  const { executeToolCall } = await import('../src/lib/agent-context.js');
  for (const edit of [{ content: 'Text by the assistant.' }, { title: 'Opening hours' }]) {
    const p = await page();
    const { result } = await executeToolCall('wiki_write', { slug: p.slug, ...edit }, orgId, ana);
    assert.equal((result as any).success, true, JSON.stringify(result));
    assert.equal((await stored(p.id)).version, 2);
    assert.deepEqual(await history(p.id), [{ version: 1, title: 'Office hours', content: 'First text.' }]);
  }
});

test('an approved new title from the assistant is a new version', { skip }, async () => {
  const { executeAction } = await import('../src/lib/agent-actions.js');
  const { wikiProposalTargetValues } = await import('../src/lib/wiki-proposal-target.js');
  const p = await page();
  const params = { slug: p.slug, title: 'Opening hours' };
  const id = randomUUID();
  const { before_state } = await wikiProposalTargetValues('wiki_write', params, orgId, ana);
  await q(`INSERT INTO agent_actions(id,org_id,user_id,source,action,params,before_state,approval_tier,approval_status)
    VALUES($1,$2,$3,'native','wiki_write',$4::jsonb,$5::jsonb,'quick','approved')`, [id, orgId, ana, JSON.stringify(params), JSON.stringify(before_state)]);
  const done = await executeAction(id, 'wiki_write', params, orgId, ana);
  assert.equal(done.success, true, done.error);
  assert.equal((await stored(p.id)).version, 2);
  assert.deepEqual(await history(p.id), [{ version: 1, title: 'Office hours', content: 'First text.' }]);
});
