// A new Knowledge page is made once however often its request is sent. The list
// of changes names who made each one and tells when a decision was taken back,
// which leaves the decision's confidence as it was. An entry of a room that has
// a text cannot be emptied.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test, { after, before } from 'node:test';
import { serve, type ServerType } from '@hono/node-server';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { retrieveContext } from '../src/lib/retrieve-context.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set matching DATABASE_URL and DEFT_TEST_DATABASE_URL to a disposable test database';
const orgId = randomUUID();
const otherOrg = randomUUID();
const room = randomUUID();
const ana = randomUUID();
const ben = randomUUID();
/** A guest who shares the room with Ana and nothing with Ben. */
const gus = randomUUID();
let client: pg.Client;
let server: ServerType;
let base = '';
/** The next answers to POST /api/wiki that are lost on their way, after the page is stored. */
let lose = 0;
const q = (text: string, values: unknown[] = []) => client.query(text, values);

async function call(user: string, method: string, path: string, body?: unknown, key?: string) {
  const response = await fetch(`${base}${path}`, {
    method, headers: { 'x-user': user, 'content-type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as any };
}
const count = async (table: string, where: string, values: unknown[]) =>
  (await q(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, values)).rows[0].n as number;

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  for (const id of [orgId, otherOrg]) await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [id, 'Knowledge once', `knowledge-once-${id}`]);
  for (const [id, name, role] of [[ana, 'Ana Reyes', 'member'], [ben, 'Ben Okafor', 'member'], [gus, 'Gus Lind', 'guest']]) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, name]);
    await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)', [randomUUID(), orgId, id, role]);
  }
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), otherOrg, ana]);
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Office room','private',$3)", [room, orgId, ana]);
  for (const id of [ana, gus]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, id]);

  const { wikiRoutes } = await import('../src/routes/wiki.js');
  const { decisionRoutes } = await import('../src/routes/decisions.js');
  const { knowledgeRoutes } = await import('../src/routes/knowledge.js');
  const app = new Hono();
  app.use('*', async (c, next) => {
    const id = c.req.header('x-user')!;
    c.set('user', { id, org_id: c.req.header('x-org') ?? orgId, role: id === gus ? 'guest' : 'member', email: `${id}@example.test` } as any);
    await next();
    if (lose > 0 && c.req.method === 'POST' && c.req.path === '/api/wiki') {
      lose -= 1;
      assert.equal(c.res.status, 201, 'the page is stored before the answer is lost');
      (c.env as any).incoming.socket.destroy();
    }
  });
  app.route('/api/wiki', wikiRoutes);
  app.route('/api/decisions', decisionRoutes);
  app.route('/api/spaces', knowledgeRoutes);
  await new Promise<void>((ready) => { server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => ready()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (client) {
    server?.close();
    for (const id of [orgId, otherOrg]) {
      await q('DELETE FROM job_queue WHERE org_id=$1', [id]);
      for (const table of ['notifications', 'native_create_requests', 'wiki_ops_log', 'wiki_links', 'wiki_citations']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [id]);
      await q('DELETE FROM wiki_pages WHERE org_id=$1', [id]);
      await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [id]);
      await q('DELETE FROM spaces WHERE org_id=$1', [id]);
      await q('DELETE FROM org_members WHERE org_id=$1', [id]);
      await q('DELETE FROM orgs WHERE id=$1', [id]);
    }
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [[ana, ben, gus]]);
    await client.end();
  }
  await closeDb();
});

const text = (title: string, content = 'The desk opens at nine.') => ({ title, content, type: 'fact', scope: 'org', confidence: 1, tags: [] });

test('a page whose answer was lost is not made again by the same request, five times of five', { skip }, async () => {
  const linked = await call(ana, 'POST', '/api/wiki', text('Linked page'));
  for (let round = 1; round <= 5; round += 1) {
    const title = `Desk hours ${round}`;
    const key = randomUUID();
    const body = { ...text(title), related_slugs: [linked.body.slug] };
    lose = 1;
    await assert.rejects(call(ana, 'POST', '/api/wiki', body, key), 'the first answer does not arrive');
    const again = await call(ana, 'POST', '/api/wiki', body, key);
    assert.equal(again.status, 201);
    assert.equal(again.body.title, title);
    assert.equal(await count('wiki_pages', 'org_id=$1 AND title=$2', [orgId, title]), 1, `round ${round}: one page`);
    assert.equal(await count('wiki_ops_log', "page_id=$1 AND operation='create'", [again.body.id]), 1, 'one entry in the list of changes');
    assert.equal(await count('wiki_links', 'source_page_id=$1', [again.body.id]), 1, 'its link is there');
    assert.equal('previous_content' in again.body, false, 'the text before a change is in the history only');
    assert.equal(await count('notifications', "user_id=$1 AND metadata->>'wiki_page_id'=$2", [ben, again.body.id]), 1, 'told once');

    // Another text is another request, with a key of its own.
    const changed = { ...body, content: 'The desk opens at ten.' };
    const conflict = await call(ana, 'POST', '/api/wiki', changed, key);
    assert.deepEqual([conflict.status, conflict.body.code], [409, 'IDEMPOTENCY_CONFLICT']);
    const nextKey = randomUUID();
    lose = 1;
    await assert.rejects(call(ana, 'POST', '/api/wiki', changed, nextKey));
    assert.equal((await call(ana, 'POST', '/api/wiki', changed, nextKey)).status, 201);
    assert.equal(await count('wiki_pages', 'org_id=$1 AND title=$2', [orgId, title]), 2, `round ${round}: one page for each text`);
  }
});

test('two requests with one key at the same time make one page; a key belongs to its person and workspace', { skip }, async () => {
  const key = randomUUID();
  const body = text('Parking');
  const both = await Promise.all([call(ana, 'POST', '/api/wiki', body, key), call(ana, 'POST', '/api/wiki', body, key)]);
  assert.deepEqual(both.map((one) => one.status), [201, 201]);
  assert.equal(both[0]!.body.id, both[1]!.body.id);
  const bens = await call(ben, 'POST', '/api/wiki', body, key);
  assert.equal(bens.status, 201);
  assert.notEqual(bens.body.id, both[0]!.body.id);
  const elsewhere = await fetch(`${base}/api/wiki`, { method: 'POST', body: JSON.stringify(body), headers: { 'x-user': ana, 'x-org': otherOrg, 'content-type': 'application/json', 'Idempotency-Key': key } });
  assert.equal(((await elsewhere.json()) as any).org_id, otherOrg);

  assert.equal((await call(ana, 'POST', '/api/wiki', body, 'not a key')).status, 400);
  // Without a key every request makes a page, as before.
  await call(ana, 'POST', '/api/wiki', text('Bikes'));
  await call(ana, 'POST', '/api/wiki', text('Bikes'));
  assert.equal(await count('wiki_pages', "org_id=$1 AND title='Bikes'", [orgId]), 2);
  // A page deleted meanwhile does not come back, and no second one is made.
  await call(ana, 'DELETE', `/api/wiki/${both[0]!.body.slug}`);
  assert.equal((await call(ana, 'POST', '/api/wiki', body, key)).status, 404);
  assert.equal(await count('wiki_pages', "org_id=$1 AND title='Parking' AND is_deleted=false", [orgId]), 1);
});

test('the list of changes names who made each one, and has decisions taken back and made active again', { skip }, async () => {
  const made = await call(ana, 'POST', '/api/wiki', { ...text('We ship on Tuesdays'), type: 'decision' });
  await call(ben, 'PATCH', `/api/decisions/${made.body.id}`, { is_reversed: true });
  await call(ben, 'PATCH', `/api/decisions/${made.body.id}`, { is_reversed: true });
  await call(ana, 'PATCH', `/api/decisions/${made.body.id}`, { is_reversed: false });
  await call(ana, 'PATCH', `/api/decisions/${made.body.id}`, { tags: ['release'] });
  await q("INSERT INTO wiki_ops_log(id,org_id,operation,page_id,performed_by,created_at) VALUES($1,$2,'lint',$3,'system',now() - interval '1 day')", [randomUUID(), orgId, made.body.id]);
  const entries = async (user: string) => (await call(user, 'GET', '/api/wiki/log?limit=100')).body.entries
    .filter((entry: any) => entry.page_id === made.body.id)
    .map((entry: any) => [entry.operation, entry.performed_by_name]);
  assert.deepEqual(await entries(ana), [
    ['reactivate', 'Ana Reyes'], ['reverse', 'Ben Okafor'], ['create', 'Ana Reyes'], ['lint', null],
  ]);

  // A guest reads the name of someone they share a room with, and no other.
  await q('UPDATE wiki_pages SET origin_space_id=$2 WHERE id=$1', [made.body.id, room]);
  const guest = await entries(gus);
  assert.deepEqual(guest.filter(([, name]: [string, string | null]) => name === 'Ben Okafor'), []);
  assert.deepEqual(guest.find(([operation]: [string]) => operation === 'reverse'), ['reverse', null]);
  assert.deepEqual(guest.find(([operation]: [string]) => operation === 'create'), ['create', 'Ana Reyes']);
});

test('a guest reads the name of an agent of their room in the list of changes only while it works', { skip }, async () => {
  const page = await call(ana, 'POST', '/api/wiki', text('Who watered the plants'));
  await q('UPDATE wiki_pages SET origin_space_id=$2 WHERE id=$1', [page.body.id, room]);
  const agents = [['Working Bot', true, false], ['Paused Bot', false, false], ['Deleted Bot', false, true]].map(([name, active, deleted]) => ({ id: randomUUID(), name, active, deleted }));
  try {
    for (const agent of agents) {
      await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'agent',true)", [agent.id, `${agent.id}@example.test`, agent.name]);
      await q(`INSERT INTO agent_employees(id,org_id,user_id,slug,name,system_prompt,is_byoa,trust_level,runtime_kind,role,is_active,is_deleted,created_by)
        VALUES($1,$2,$3,$4,$5,'test',true,'standard','custom_mcp','custom',$6,$7,$8)`, [randomUUID(), orgId, agent.id, `log-${agent.id.slice(0, 8)}`, agent.name, agent.active, agent.deleted, ana]);
      await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, agent.id]);
      await q("INSERT INTO wiki_ops_log(id,org_id,operation,page_id,performed_by) VALUES($1,$2,'update',$3,$4)", [randomUUID(), orgId, page.body.id, agent.id]);
    }
    const names = async (user: string) => (await call(user, 'GET', '/api/wiki/log?limit=100')).body.entries
      .filter((entry: any) => entry.page_id === page.body.id && entry.operation === 'update')
      .map((entry: any) => `${entry.performed_by_name} (${entry.performed_by_kind})`).sort();
    assert.deepEqual(await names(ana), ['Deleted Bot (agent)', 'Paused Bot (agent)', 'Working Bot (agent)']);
    assert.deepEqual(await names(gus), ['Working Bot (agent)', 'null (agent)', 'null (agent)']);
  } finally {
    const ids = agents.map((agent) => agent.id);
    await q('DELETE FROM wiki_ops_log WHERE performed_by=ANY($1)', [ids]);
    await q('DELETE FROM space_members WHERE user_id=ANY($1)', [ids]);
    await q('DELETE FROM agent_employees WHERE user_id=ANY($1)', [ids]);
    await q('DELETE FROM users WHERE id=ANY($1)', [ids]);
  }
});

/** Runs `work` while another connection holds the row; `held` is called once it waits, and then the row is let go. */
async function whileHeld<T>(lock: string, id: string, work: () => Promise<T>, held: () => Promise<void> = async () => {}): Promise<T> {
  const other = new pg.Client({ connectionString: url });
  await other.connect();
  try {
    await other.query('BEGIN');
    await other.query(lock, [id]);
    const { rows: [{ pid }] } = await other.query('SELECT pg_backend_pid() AS pid');
    const done = work();
    done.catch(() => {});
    for (let i = 0; i < 100 && !(await q('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid])).rowCount; i += 1) await new Promise((tick) => setTimeout(tick, 50));
    await held();
    await other.query('COMMIT');
    return await done;
  } finally {
    await other.end();
  }
}

test('a decision changed twice at the same time: one entry in the list of changes, and every tag stays', { skip }, async () => {
  const made = await call(ana, 'POST', '/api/wiki', { ...text('We rent the hall'), type: 'decision', tags: ['hall'] });
  const path = `/api/decisions/${made.body.id}`;
  const answers = await whileHeld('SELECT id FROM wiki_pages WHERE id=$1 FOR UPDATE', made.body.id, () => Promise.all([
    call(ben, 'PATCH', path, { is_reversed: true }), call(ana, 'PATCH', path, { is_reversed: true }), call(ana, 'PATCH', path, { tags: ['summer'] }),
  ]));
  assert.deepEqual(answers.map((answer) => answer.status), [200, 200, 200]);
  assert.equal(await count('wiki_ops_log', "page_id=$1 AND operation='reverse'", [made.body.id]), 1);
  const { rows: [{ tags }] } = await q('SELECT tags FROM wiki_pages WHERE id=$1', [made.body.id]);
  assert.deepEqual([...tags].sort(), ['hall', 'reversed', 'summer']);
});

test('a new page is stored together with the notices about it', { skip }, async () => {
  const body = text('Keys of the cellar');
  const stored = () => count('wiki_pages', 'org_id=$1 AND title=$2', [orgId, body.title]);
  const key = randomUUID();
  // While Ben's notice cannot be written yet, the page is not there without it.
  const made = await whileHeld('SELECT id FROM users WHERE id=$1 FOR UPDATE', ben, () => call(ana, 'POST', '/api/wiki', body, key),
    async () => assert.equal(await stored(), 0));
  assert.equal(made.status, 201);
  const again = await call(ana, 'POST', '/api/wiki', body, key);
  assert.equal(again.body.id, made.body.id);
  assert.deepEqual(Object.keys(again.body).sort(), Object.keys(made.body).sort(), 'both answers have the same fields');
  const { rows: notices } = await q("SELECT id, title FROM notifications WHERE user_id=$1 AND metadata->>'wiki_page_id'=$2", [ben, made.body.id]);
  assert.deepEqual(notices.map((notice) => notice.title), ['New wiki page: Keys of the cellar'], 'told once');
  assert.equal(await count('job_queue', "org_id=$1 AND name='notification-attention-sync' AND data->'notificationIds' ? $2", [orgId, notices[0]!.id]), 1, 'and it goes to his Inbox');
});

test('a decision taken back keeps its confidence, and does not come before what holds now', { skip }, async () => {
  const old = await call(ana, 'POST', '/api/wiki', { ...text('Release train leaves Monday', 'The release train leaves on Monday.'), type: 'decision', confidence: 1 });
  const current = await call(ana, 'POST', '/api/wiki', { ...text('Release train leaves Thursday', 'The release train leaves on Thursday.'), type: 'decision', confidence: 0.6 });
  assert.equal((await call(ana, 'PATCH', `/api/decisions/${old.body.id}`, { is_reversed: true })).body.confidence, 1);

  const listed = (await call(ana, 'GET', '/api/wiki?type=decision&limit=100')).body.pages.map((page: any) => page.id);
  assert.ok(listed.indexOf(current.body.id) < listed.indexOf(old.body.id), 'the list has what holds now first');
  const found = (await retrieveContext({ query: 'release train leaves', org_id: orgId, user_id: ana, types: ['decisions'], limit: 10, hybrid: false }))
    .filter((hit) => [old.body.id, current.body.id].includes(hit.source_id));
  assert.deepEqual(found.map((hit) => hit.source_id), [current.body.id, old.body.id], 'and so has what an answer is made from');
  assert.ok((found[1]!.confidence ?? 1) < 0.5, 'an answer does not lean on it');
  const { executeToolCall } = await import('../src/lib/agent-context.js');
  for (const [page, reversed] of [[old, true], [current, false]] as const) {
    const read = await executeToolCall('wiki_read', { slug: page.body.slug }, orgId, ana);
    assert.equal((read.result as any).is_reversed, reversed, 'an agent that opens it is told');
  }

  assert.equal((await call(ana, 'PATCH', `/api/decisions/${old.body.id}`, { is_reversed: false })).body.confidence, 1);
});

test('an entry of a room with a text cannot be emptied; one that never had a text can still be changed', { skip }, async () => {
  const path = `/api/spaces/${room}/knowledge`;
  const entry = await call(ana, 'POST', path, { type: 'fact', title: 'Door code', content: 'Ask at the desk.' });
  for (const content of [null, '', '  \n ']) {
    const refused = await call(ana, 'PATCH', `${path}/${entry.body.id}`, { title: 'Door', content });
    assert.deepEqual([refused.status, refused.body.code], [400, 'TEXT_REQUIRED'], JSON.stringify(content));
  }
  assert.equal((await call(ana, 'PATCH', `${path}/${entry.body.id}`, { content: 5 })).body.code, 'VALIDATION_ERROR');
  const { rows: [kept] } = await q('SELECT title, content, version FROM wiki_pages WHERE id=$1', [entry.body.id]);
  assert.deepEqual(kept, { title: 'Door code', content: 'Ask at the desk.', version: 1 }, 'nothing was written');

  const bare = await call(ana, 'POST', path, { type: 'fact', title: 'Lift', content: null });
  const renamed = await call(ana, 'PATCH', `${path}/${bare.body.id}`, { title: 'Lift key', content: null });
  assert.deepEqual([renamed.status, renamed.body.title, renamed.body.content], [200, 'Lift key', '']);
  // A page a guest may read here and not change answers alike, whatever the text is.
  await q("UPDATE wiki_pages SET scope='org', origin_space_id=space_id WHERE id=$1", [entry.body.id]);
  assert.equal((await call(gus, 'GET', path)).body.entries.some((one: any) => one.id === entry.body.id), true, 'he reads it');
  for (const content of [null, 'At the gate.', 'long '.repeat(400_000)]) {
    const refused = await call(gus, 'PATCH', `${path}/${entry.body.id}`, { content });
    assert.deepEqual([refused.status, refused.body.code], [404, 'NOT_FOUND'], String(content).slice(0, 12));
  }
  await q("UPDATE wiki_pages SET scope='space' WHERE id=$1", [entry.body.id]);
  // Someone outside the room learns nothing about the entry.
  assert.equal((await call(ben, 'PATCH', `${path}/${entry.body.id}`, { content: null })).status, 403);
  assert.equal((await call(ana, 'PATCH', `${path}/${randomUUID()}`, { content: null })).status, 404);
});
