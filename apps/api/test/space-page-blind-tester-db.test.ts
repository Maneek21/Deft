import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { before, after } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { wikiPages, orgMembers } from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { visibleWikiPageCondition } from '../src/lib/wiki-visibility.js';
import { nativeSourceAccessSql } from '../src/lib/native-mention-visibility.js';
import { nativeMentionRef } from '@deft/shared';

const org = randomUUID(), otherOrg = randomUUID();
const author = randomUUID(), member = randomUUID(), guest = randomUUID(), shadow = randomUUID(), foreign = randomUUID();
const employee = randomUUID(), canonical = randomUUID();
const room = randomUUID(), second = randomUUID(), foreignRoom = randomUUID();
let client: pg.Client, routes: Hono;
const q = (query: string, values: unknown[] = []) => client.query(query, values);
const roles: Record<string, string> = { [author]: 'member', [member]: 'member', [guest]: 'guest', [shadow]: 'member', [foreign]: 'member' };
async function call(user: string, path: string, method = 'GET', body?: unknown, orgId = org) {
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('user', { id: user, org_id: orgId, role: roles[user], email: `${user}@example.test` } as any); await next(); });
  app.route('/', routes);
  return app.request(path, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
}
async function join(user: string, space = room) { await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [randomUUID(), space, user]); }
async function leave(user: string, space = room) { await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [space, user]); }
// Models the real Space Knowledge panel writer, including attribution retained on space pages.
async function page(owner: string | null = author, scope: 'space' | 'user' | 'org' = 'space', space: string | null = room, via = 'space_knowledge_panel') {
  const id = randomUUID(), word = `blind${id.replaceAll('-', '')}`, slug = `blind-${id}`;
  await q('INSERT INTO wiki_pages(id,org_id,user_id,scope,space_id,origin_space_id,type,title,slug,content,summary,created_via,confidence) VALUES($1,$2,$3,$4,$5,$5,\'fact\',$6,$7,$6,$6,$8,0.4)', [id, org, owner, scope, space, word, slug, via]);
  return { id, word, slug };
}
type Page = Awaited<ReturnType<typeof page>>;
async function answers(user: string, p: Page, orgId = org) {
  const condition = (withOrg: boolean) => db.select({ id: wikiPages.id }).from(wikiPages).where(and(eq(wikiPages.id, p.id), eq(wikiPages.org_id, orgId), visibleWikiPageCondition(user, withOrg ? orgId : undefined)));
  const plain = await condition(false), scoped = await condition(true);
  const mention = await db.execute(sql`SELECT 1 WHERE ${nativeSourceAccessSql(user, sql`'wiki_page'`, sql`${p.id}`, sql`${orgId}`)}`);
  return [plain.length > 0, scoped.length > 0, mention.rows.length > 0];
}
async function contextHas(user: string, p: Page, space = room) {
  const { retrieveContext } = await import('../src/lib/retrieve-context.js');
  return (await retrieveContext({ query: p.word, org_id: org, user_id: user, space_id: space, types: ['wiki'], hybrid: false, limit: 20 })).some(r => r.source_id === p.id);
}
async function absent(user: string, p: Page) {
  for (const path of [`/api/wiki/${p.slug}`, `/api/wiki/${p.slug}/history`, `/api/wiki/${p.slug}/history/1`]) {
    const r = await call(user, path); assert.equal(r.status, 404, path + ' ' + await r.text());
  }
  for (const path of ['/api/wiki', `/api/wiki?q=${p.word}`, '/api/wiki/graph', '/api/wiki/log', '/api/wiki/stats', '/api/wiki/export', '/api/wiki/doctor', '/api/knowledge']) {
    const r = await call(user, path); assert.equal(r.status, 200, path + ' ' + await r.clone().text());
    assert.ok(!(await r.text()).includes(p.word), `${path} leaked ${p.word}`);
  }
  assert.equal(await contextHas(user, p), false, 'assistant context');
  const { searchNativeMentions, resolveNativeMentions } = await import('../src/lib/native-mentions.js');
  assert.deepEqual(await searchNativeMentions({ orgId: org, userId: user }, p.word), []);
  const result = await resolveNativeMentions({ orgId: org, userId: user }, [nativeMentionRef('wiki_page', p.id)]);
  assert.equal(result[0].state, 'unavailable');
}
before(async () => {
  const url = safeTestDatabaseUrl(); assert.ok(url, 'safe explicit disposable database required');
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 }); await client.connect();
  for (const id of [org, otherOrg]) await q('INSERT INTO orgs(id,name,slug,ai_config) VALUES($1,\'blind tester\',$2,\'{"embed":{"provider":"off"}}\')', [id, `blind-${id}`]);
  for (const id of [author, member, guest, shadow, foreign]) {
    await q('INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,$4,$5)', [id, `${id}@example.test`, `blind-${id}`, id === shadow ? 'agent' : 'human', id === shadow]);
    await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)', [randomUUID(), id === foreign ? otherOrg : org, id, roles[id]]);
  }
  for (const [id, slug, runtime, byoa] of [[employee, `blind-${employee}`, 'custom_mcp', true], [canonical, 'defty-system', 'defty_system', false]]) {
    await q("INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,runtime_kind,is_byoa,created_by) VALUES($1,$2,$3,'blind employee',$4,'custom','test',$5,$6,$3)", [id, org, shadow, slug, runtime, byoa]);
  }
  for (const id of [room, second, foreignRoom]) await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,\'blind room\',\'public\',$3)', [id, id === foreignRoom ? otherOrg : org, id === foreignRoom ? foreign : author]);
  await join(member); await join(author, second);
  routes = new Hono();
  routes.route('/api/wiki', (await import('../src/routes/wiki.js')).wikiRoutes);
  const knowledge = await import('../src/routes/knowledge.js');
  routes.route('/api/spaces', knowledge.knowledgeRoutes); routes.route('/api/knowledge', knowledge.knowledgeAggRoutes);
});
after(async () => {
  if (client) {
    await q('DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id=$1)', [org]);
    for (const table of ['attention_deliveries', 'attention_events', 'attention_items', 'wiki_citations', 'wiki_links', 'wiki_ops_log', 'notifications', 'wiki_pages']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
    await q('DELETE FROM agent_employees WHERE org_id=$1', [org]);
    await q('DELETE FROM space_members WHERE space_id=ANY($1::text[])', [[room, second, foreignRoom]]);
    await q('DELETE FROM spaces WHERE org_id=ANY($1::text[])', [[org, otherOrg]]);
    await q('DELETE FROM org_members WHERE org_id=ANY($1::text[])', [[org, otherOrg]]);
    await q('DELETE FROM orgs WHERE id=ANY($1::text[])', [[org, otherOrg]]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [[author, member, guest, shadow, foreign]]);
    assert.equal((await q('SELECT id FROM wiki_pages WHERE org_id=$1', [org])).rowCount, 0);
    await client.end();
  }
  await closeDb();
});

test('S1 never-joined attributed author: all read surfaces, both helpers, PATCH and DELETE deny', async () => {
  const p = await page(); await absent(author, p); assert.deepEqual(await answers(author, p), [false, false, false]);
  assert.equal((await call(author, `/api/wiki/${p.slug}`, 'PATCH', { content: 'stolen', related_slugs: [] })).status, 404);
  assert.equal((await call(author, `/api/wiki/${p.slug}`, 'DELETE')).status, 404);
  const row = (await q('SELECT content,is_deleted FROM wiki_pages WHERE id=$1', [p.id])).rows[0];
  assert.deepEqual(row, { content: p.word, is_deleted: false });
  const listing = await call(author, `/api/spaces/${room}/knowledge`); assert.equal(listing.status, 200); assert.ok(!(await listing.text()).includes(p.word));
});
test('S1/S2 edit as member, leave, deny historic/current content, rejoin and recover edits', async () => {
  const p = await page(); await join(author);
  assert.equal((await call(author, `/api/wiki/${p.slug}`, 'PATCH', { content: `${p.word} revised` })).status, 200);
  await leave(author); await absent(author, p);
  assert.equal((await call(member, `/api/wiki/${p.slug}/history/1`)).status, 200);
  const current = await call(member, `/api/wiki/${p.slug}`); assert.equal(current.status, 200); assert.ok((await current.text()).includes('revised'));
  await join(author); assert.deepEqual(await answers(author, p), [true, true, true]);
  assert.equal((await call(author, `/api/wiki/${p.slug}`)).status, 200); await leave(author);
});
test('S1/S7 SQL column reader follows space membership rather than attribution', async () => {
  const p = await page();
  const readers = await db.select({ id: orgMembers.user_id }).from(orgMembers).innerJoin(wikiPages, eq(wikiPages.id, p.id)).where(and(eq(orgMembers.org_id, org), visibleWikiPageCondition(orgMembers.user_id)));
  assert.deepEqual(readers.map(r => r.id), [member]);
});
test('S2 member retains read, context, edit and delete of another author page', async () => {
  const p = await page(); assert.deepEqual(await answers(member, p), [true, true, true]); assert.equal(await contextHas(member, p), true);
  assert.equal((await call(member, `/api/wiki/${p.slug}`, 'PATCH', { content: 'member edit' })).status, 200);
  assert.equal((await call(member, `/api/wiki/${p.slug}`, 'DELETE')).status, 200);
});
for (const scope of ['user', 'space'] as const) test(`S3/S4 ${scope} page with NULL space remains author-only`, async () => {
  const p = await page(author, scope, null, 'manual'); assert.deepEqual(await answers(author, p), [true, true, true]);
  for (const user of [member, guest, shadow]) { assert.deepEqual(await answers(user, p), [false, false, false]); await absent(user, p); }
  assert.equal((await call(author, `/api/wiki/${p.slug}`)).status, 200);
});
test('S5 org page remains visible to active ordinary members and helper-consistent', async () => {
  const p = await page(null, 'org', null, 'manual');
  for (const user of [author, member, guest, shadow]) { assert.deepEqual(await answers(user, p), [true, true, true]); assert.equal((await call(user, `/api/wiki/${p.slug}`)).status, 200); }
});
test('S6/S7 space page with NULL author still requires membership', async () => {
  const p = await page(null); assert.deepEqual(await answers(author, p), [false, false, false]); assert.deepEqual(await answers(member, p), [true, true, true]);
});
test('S1/S6 guest author loses access on leaving', async () => {
  const p = await page(guest); await join(guest); assert.deepEqual(await answers(guest, p), [true, true, true]); await leave(guest); await absent(guest, p);
});
test('S1/S6 agent shadow-user attribution grants no author bypass', async () => {
  const p = await page(shadow, 'space', room, 'mcp_wiki_create'); await join(shadow); assert.deepEqual(await answers(shadow, p), [true, true, true]); await leave(shadow); assert.deepEqual(await answers(shadow, p), [false, false, false]); await absent(shadow, p);
});
test('S6 other workspace cannot read/list/find page by known identifier', async () => {
  const p = await page(); assert.deepEqual(await answers(foreign, p, otherOrg), [false, false, false]);
  for (const path of [`/api/wiki/${p.slug}`, `/api/wiki/${p.slug}/history`]) assert.equal((await call(foreign, path, 'GET', undefined, otherOrg)).status, 404);
});
test('S1/S7 archived ordinary space still follows existing membership rule', async () => {
  const p = await page(); await q('UPDATE spaces SET is_archived=true WHERE id=$1', [room]);
  try { assert.deepEqual(await answers(author, p), [false, false, false]); assert.deepEqual(await answers(member, p), [true, true, true]); } finally { await q('UPDATE spaces SET is_archived=false WHERE id=$1', [room]); }
});
test('S1 related_slugs cannot link to a removed-author page', async () => {
  const hidden = await page(), own = await page(author, 'user', null, 'manual');
  assert.equal((await call(author, `/api/wiki/${own.slug}`, 'PATCH', { related_slugs: [hidden.slug] })).status, 200);
  assert.equal((await q('SELECT id FROM wiki_links WHERE source_page_id=$1 AND target_page_id=$2', [own.id, hidden.id])).rowCount, 0);
});
test('S1/S3 destination changes immediately change authority', async () => {
  const p = await page();
  await q('UPDATE wiki_pages SET space_id=$1 WHERE id=$2', [second, p.id]);
  assert.deepEqual(await answers(author, p), [true, true, true]);
  assert.deepEqual(await answers(member, p), [false, false, false]);
  await q("UPDATE wiki_pages SET scope='user',space_id=NULL WHERE id=$1", [p.id]);
  assert.deepEqual(await answers(author, p), [true, true, true]);
  assert.deepEqual(await answers(member, p), [false, false, false]);
  await q("UPDATE wiki_pages SET scope='space',space_id=$1 WHERE id=$2", [room, p.id]);
  assert.deepEqual(await answers(author, p), [false, false, false]);
});
test('S7 mention helper denies inactive workspace member even with lingering space membership', async () => {
  const p = await page(); await q('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [org, member]);
  try { assert.equal((await answers(member, p))[2], false); } finally { await q('UPDATE org_members SET is_active=true WHERE org_id=$1 AND user_id=$2', [org, member]); }
});
test('Out of scope (ruled): archived routed page still exposes mention label', async () => {
  const p = await page(author, 'space', room, 'app_integration_capture');
  await q('UPDATE spaces SET is_archived=true WHERE id=$1', [room]);
  try {
    assert.equal((await call(member, `/api/wiki/${p.slug}`)).status, 404);
    const { searchNativeMentions, resolveNativeMentions } = await import('../src/lib/native-mentions.js');
    const projections = await searchNativeMentions({ orgId: org, userId: member }, p.word);
    const resolved = await resolveNativeMentions({ orgId: org, userId: member }, [nativeMentionRef('wiki_page', p.id)]);
    assert.deepEqual({ search: projections.map(p => p.label), resolved: resolved[0].state }, { search: [p.word], resolved: 'available' });
  } finally { await q('UPDATE spaces SET is_archived=false WHERE id=$1', [room]); }
});
for (const via of ['email_knowledge_auto', 'app_integration_capture', 'app_integration_transfer']) {
  test(`S1/S7 routed ${via}: removed author denied consistently`, async () => {
    const p = await page(author, 'space', room, via); assert.deepEqual(await answers(author, p), [false, false, false]); await absent(author, p);
  });
  test(`Out of scope (ruled): ${via} archived helper discrepancy`, async () => {
    const p = await page(author, 'space', room, via); await q('UPDATE spaces SET is_archived=true WHERE id=$1', [room]);
    try {
      assert.deepEqual(await answers(member, p), [false, false, true], 'known pre-existing routed-origin mention mismatch');
    } finally { await q('UPDATE spaces SET is_archived=false WHERE id=$1', [room]); }
  });
}

async function employeePage(employeeId = employee, owner: string | null = shadow,
  scope: 'user' | 'space' | 'org' = 'space', space: string | null = room) {
  const p = await page(owner, scope, space, 'wiki_create');
  await q('UPDATE wiki_pages SET agent_employee_id=$1 WHERE id=$2', [employeeId, p.id]);
  return p;
}
async function reader(employeeId = employee, userId = author, orgId = org) {
  const { resolveNativeWikiReader } = await import('../src/lib/native-wiki-owner.js');
  const r = await resolveNativeWikiReader({ orgId, userId, agentEmployeeId: employeeId });
  assert.ok(r); return r;
}
async function nativeAccess(r: Awaited<ReturnType<typeof reader>>, p: Page, allowed: boolean) {
  const { readNativeWiki, searchNativeWiki } = await import('../src/lib/native-wiki-owner.js');
  assert.equal(Boolean(await readNativeWiki(r, p.slug)), allowed, 'native read');
  assert.equal((await searchNativeWiki(r, { query: p.word })).some(hit => hit.id === p.id), allowed, 'native search');
}
test('S8 employee author never joined: caller membership cannot substitute for shadow membership', async () => {
  const p = await employeePage();
  const r = await reader(employee, member);
  assert.equal(r.subjectUserId, shadow);
  await nativeAccess(r, p, false);
});
test('S8 employee removal, rejoin, another author, NULL attribution and two-space move', async () => {
  const r = await reader();
  const own = await employeePage(), other = await employeePage(employee, author), unattributed = await employeePage(employee, null);
  try {
    await join(shadow);
    for (const p of [own, other, unattributed]) await nativeAccess(r, p, true);
    await leave(shadow);
    for (const p of [own, other, unattributed]) await nativeAccess(r, p, false);
    await join(shadow);
    await nativeAccess(r, own, true);
    await q('UPDATE wiki_pages SET space_id=$1 WHERE id=$2', [second, own.id]);
    await nativeAccess(r, own, false);
  } finally { await leave(shadow); }
});
test('S8 personal memory and no-space employee pages stay readable; peer employee cannot inherit them', async () => {
  const { readNativeWiki, searchNativeWiki } = await import('../src/lib/native-wiki-owner.js');
  const r = await reader();
  for (const scope of ['user', 'space'] as const) {
    const attributed = await employeePage(employee, shadow, scope, null);
    await nativeAccess(r, attributed, true);
    const nullOwner = await employeePage(employee, null, scope, null);
    assert.ok(await readNativeWiki(r, nullOwner.slug), 'employee keeps NULL-user memory and loose page');
    // Ruled out of scope: NULL-user employee memories are absent from existing search candidates.
    assert.equal((await searchNativeWiki(r, { query: nullOwner.word })).length, 0);
    assert.equal(await readNativeWiki(await reader(canonical, author), nullOwner.slug), null);
    await absent(member, attributed);
  }
});
test('S8 canonical Defty uses the requesting human and has no authorship bypass', async () => {
  const p = await employeePage(canonical);
  const removedReader = await reader(canonical, author), memberReader = await reader(canonical, member);
  assert.equal(removedReader.subjectUserId, author);
  await nativeAccess(removedReader, p, false);
  await nativeAccess(memberReader, p, true);
  try {
    await join(author); await nativeAccess(removedReader, p, true);
    await leave(author); await nativeAccess(removedReader, p, false);
    await join(shadow); await nativeAccess(removedReader, p, false);
  } finally { await leave(author); await leave(shadow); }
});
test('S8 employee search rechecks membership after candidates and after enrichment', async () => {
  const { searchNativeWiki } = await import('../src/lib/native-wiki-owner.js');
  const p = await employeePage(), r = await reader();
  for (const phase of ['afterCandidates', 'afterEnrichment'] as const) {
    try {
      await join(shadow);
      assert.equal((await searchNativeWiki(r, { query: p.word })).length, 1);
      assert.deepEqual(await searchNativeWiki(r, { query: p.word }, { [phase]: () => leave(shadow) }), []);
    } finally { await leave(shadow); }
  }
});
test('S8 active employee, active workspace membership and organization are required for native reader', async () => {
  const { resolveNativeWikiReader } = await import('../src/lib/native-wiki-owner.js');
  assert.equal(await resolveNativeWikiReader({ orgId: otherOrg, userId: foreign, agentEmployeeId: employee }), null);
  for (const field of ['is_active', 'is_deleted']) {
    const denied = field === 'is_deleted';
    await q(`UPDATE agent_employees SET ${field}=$1 WHERE id=$2`, [denied, employee]);
    try { assert.equal(await resolveNativeWikiReader({ orgId: org, userId: member, agentEmployeeId: employee }), null); }
    finally { await q(`UPDATE agent_employees SET ${field}=$1 WHERE id=$2`, [!denied, employee]); }
  }
  await q('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [org, shadow]);
  try { assert.equal(await resolveNativeWikiReader({ orgId: org, userId: member, agentEmployeeId: employee }), null); }
  finally { await q('UPDATE org_members SET is_active=true WHERE org_id=$1 AND user_id=$2', [org, shadow]); }
});
test('S8 visible native parent never leaks hidden links or backlinks after employee leaves their space', async () => {
  const { readNativeWiki, searchNativeWiki } = await import('../src/lib/native-wiki-owner.js');
  const parent = await employeePage(employee, shadow, 'user', null), hidden = await employeePage();
  for (const [from, to] of [[parent.id, hidden.id], [hidden.id, parent.id]]) {
    await q('INSERT INTO wiki_links(id,org_id,source_page_id,target_page_id) VALUES($1,$2,$3,$4)', [randomUUID(), org, from, to]);
  }
  const r = await reader(), result = await readNativeWiki(r, parent.slug);
  assert.ok(result); assert.deepEqual(result.linked_pages, []); assert.deepEqual(result.backlinks, []);
  const hits = await searchNativeWiki(r, { query: parent.word });
  assert.equal(hits.length, 1); assert.deepEqual(hits[0].linked_pages, []);
});

test('S8 employee can read and search a current space member page written by a human', async () => {
  const { createNativeKnowledge } = await import('../src/lib/native-context-create.js');
  const word = `blind${randomUUID().replaceAll('-', '')}`;
  const row = await createNativeKnowledge(db, { id: member, org_id: org }, { space_id: room, type: 'fact', title: word, content: word, metadata: null });
  const p = { id: row.id, slug: row.slug, word };
  const r = await reader();
  try { await join(shadow); await nativeAccess(r, p, true); }
  finally { await leave(shadow); }
});
test('S6 NULL-author private and loose pages do not become workspace-wide', async () => {
  for (const scope of ['space', 'user'] as const) {
    const p = await page(null, scope, null, 'manual');
    for (const user of [author, member, guest, shadow]) {
      assert.deepEqual(await answers(user, p), [false, false, false]);
      assert.equal((await call(user, `/api/wiki/${p.slug}`)).status, 404);
    }
  }
});

test('S1 removed author cannot mutate or delete; S2 current member still sees prior edit', async () => {
  const p = await page();
  await join(author);
  assert.equal((await call(author, `/api/wiki/${p.slug}`, 'PATCH', { content: `${p.word} retained` })).status, 200);
  await leave(author);
  assert.equal((await call(author, `/api/wiki/${p.slug}`, 'PATCH', { title: 'unauthorized' })).status, 404);
  assert.equal((await call(author, `/api/wiki/${p.slug}`, 'DELETE')).status, 404);
  const row = (await q('SELECT title,content,is_deleted FROM wiki_pages WHERE id=$1', [p.id])).rows[0];
  assert.deepEqual(row, { title: p.word, content: `${p.word} retained`, is_deleted: false });
  assert.equal((await call(member, `/api/wiki/${p.slug}`)).status, 200);
});
test('S7 column-valued mention reader agrees with column-valued wiki visibility', async () => {
  const p = await page();
  const result = await db.execute(sql`SELECT om.user_id,
    ${nativeSourceAccessSql(sql`om.user_id`, sql`'wiki_page'`, sql`${p.id}`, sql`${org}`)} AS allowed
    FROM org_members om WHERE om.org_id=${org}`);
  assert.deepEqual(result.rows.filter(r => r.allowed).map(r => r.user_id), [member]);
});


test('S8 canonical Defty search includes ordinary Knowledge written by a space member', async () => {
  const { createNativeKnowledge } = await import('../src/lib/native-context-create.js');
  const word = `blind${randomUUID().replaceAll('-', '')}`;
  const row = await createNativeKnowledge(db, { id: member, org_id: org }, { space_id: room, type: 'fact', title: word, content: word, metadata: null });
  const p = { id: row.id, slug: row.slug, word };
  await nativeAccess(await reader(canonical, member), p, true);
});
