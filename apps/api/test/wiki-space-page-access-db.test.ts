// A space page belongs to its space: its author reads, edits and deletes it
// while they are in the space, like any member, and not after they leave it.
// The author keeps their own pages (scope 'user'), and a space page with no
// space, which has no members to be judged by. Org pages are for everyone.
// Covered in both helpers: visibleWikiPageCondition (lib/wiki-visibility.ts;
// the wiki routes, search and assistant context) and nativeSourceAccessSql
// (lib/native-mention-visibility.ts; mentions of a page).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { and, eq, sql } from 'drizzle-orm';
import { wikiPages } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set matching DATABASE_URL and DEFT_TEST_DATABASE_URL to a disposable test database';
const orgId = randomUUID();
const room = randomUUID();
const people = { author: randomUUID(), member: randomUUID(), outsider: randomUUID() };
const guest = randomUUID();
// An agent employee (Scout) and the user it acts as.
const scout = { employee: randomUUID(), user: randomUUID() };
const roles: Record<string, string> = { [people.author]: 'member', [people.member]: 'member', [people.outsider]: 'member', [guest]: 'guest' };
let client: pg.Client | undefined;
let seeded = false;
let routes: Hono;
const q = (text: string, values: unknown[] = []) => client!.query(text, values);

async function call(user: string, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: user, org_id: orgId, role: roles[user], email: `${user}@example.test` } as any);
    await next();
  });
  app.route('/', routes);
  return app.request(path, { method, ...(body === undefined ? {} : {
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }) });
}

/** A page with a word of its own, so search and context can look for it alone. */
async function page(scope: 'space' | 'user' | 'org', spaceId: string | null, workspace = orgId) {
  const id = randomUUID();
  const word = `quillmarker${id.replace(/-/g, '').slice(0, 10)}`;
  const slug = `space-access-${id}`;
  await q(`INSERT INTO wiki_pages(id,org_id,scope,space_id,user_id,type,title,slug,content,created_via)
    VALUES($1,$2,$3,$4,$5,'fact',$6,$7,$8,'manual')`,
  [id, workspace, scope, spaceId, people.author, `Harbour notes ${word}`, slug, `Harbour notes about ${word} for the team.`]);
  return { id, slug, word };
}

async function join(user: string) {
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, user]);
}
async function leave(user: string) {
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room, user]);
}

/** Both helpers' answers for one reader and one page. */
async function helpers(user: string, pageId: string) {
  const { visibleWikiPageCondition } = await import('../src/lib/wiki-visibility.js');
  const { nativeSourceAccessSql } = await import('../src/lib/native-mention-visibility.js');
  const visible = await db.select({ id: wikiPages.id }).from(wikiPages)
    .where(and(eq(wikiPages.id, pageId), visibleWikiPageCondition(user)));
  const visibleInOrg = await db.select({ id: wikiPages.id }).from(wikiPages)
    .where(and(eq(wikiPages.id, pageId), visibleWikiPageCondition(user, orgId)));
  const mention = await db.execute(sql`SELECT 1 AS ok WHERE
    ${nativeSourceAccessSql(user, sql`'wiki_page'`, sql`${pageId}`, sql`${orgId}`)}`);
  return { wiki: visible.length === 1, wikiInOrg: visibleInOrg.length === 1, mention: (mention.rows ?? []).length === 1 };
}

async function searchFinds(user: string, word: string) {
  const response = await call(user, 'GET', `/api/wiki?q=${word}`);
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json() as any;
  const pages = (body.pages ?? body.data ?? body.results ?? body) as Array<{ slug?: string; title?: string }>;
  assert.ok(Array.isArray(pages), `search answered a list: ${JSON.stringify(body).slice(0, 200)}`);
  return pages.some((p) => (p.title ?? '').includes(word));
}

async function contextFinds(user: string, pageId: string, word: string) {
  const { retrieveContext } = await import('../src/lib/retrieve-context.js');
  const results = await retrieveContext({
    query: word, org_id: orgId, user_id: user, space_id: room, types: ['wiki'], hybrid: false, limit: 20,
  });
  return results.some((r) => r.source_id === pageId);
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Space page access', `space-page-access-${orgId}`]);
  seeded = true;
  for (const [name, id] of Object.entries({ ...people, guest })) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, name]);
    await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)', [randomUUID(), orgId, id, roles[id]]);
  }
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Harbour room','private',$3)", [room, orgId, people.author]);
  await q("INSERT INTO users(id,email,name,kind,is_agent,agent_employee_id) VALUES($1,$2,'Scout','agent',true,$3)", [scout.user, `${scout.user}@example.test`, scout.employee]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, scout.user]);
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by)
    VALUES($1,$2,$3,'Scout',$4,'custom','Made-up agent.','conservative',true,true,'custom_mcp',$5)`, [scout.employee, orgId, scout.user, `scout-${scout.employee}`, people.author]);
  routes = new Hono();
  routes.route('/api/wiki', (await import('../src/routes/wiki.js')).wikiRoutes);
});

after(async () => {
  if (seeded) {
    await q('DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id=$1)', [orgId]);
    await q('DELETE FROM space_members WHERE space_id=$1', [room]);
    for (const table of ['attention_deliveries', 'attention_events', 'attention_items', 'wiki_links', 'wiki_ops_log', 'wiki_pages', 'notifications', 'spaces', 'org_members']) {
      await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    }
    await q('DELETE FROM agent_employees WHERE org_id=$1', [orgId]);
    await q('DELETE FROM orgs WHERE id=$1', [orgId]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [[...Object.values(people), guest, scout.user]]);
    assert.equal((await q('SELECT id FROM wiki_pages WHERE org_id=$1', [orgId])).rowCount, 0, 'wiki fixtures cleaned');
  }
  await client?.end();
  await closeDb();
});

test('a page id gives a member and a guest in its room just the slug', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const target = await page('space', room);
  for (const user of [people.member, guest]) {
    await join(user);
    try {
      assert.equal((await call(user, 'GET', `/api/wiki/${target.slug}`)).status, 200);
      const response = await call(user, 'GET', `/api/wiki/by-id/${target.id}`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { slug: target.slug });
    } finally {
      await leave(user);
    }
  }
});

test('unreadable, deleted, unknown and missing page ids answer like an unknown slug', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const missing = await call(people.member, 'GET', `/api/wiki/${randomUUID()}`);
  assert.equal(missing.status, 404);
  const body = await missing.text();
  const inRoom = await page('space', room);
  const company = await page('org', null);
  const deleted = await page('org', null);
  await db.update(wikiPages).set({ is_deleted: true }).where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.id, deleted.id)));
  for (const [user, id] of [
    [people.outsider, inRoom.id], [guest, company.id], [people.member, deleted.id],
    [people.member, randomUUID()], [people.member, ''],
  ] as const) {
    const response = await call(user, 'GET', `/api/wiki/by-id/${id}`);
    assert.equal(response.status, 404);
    assert.equal(await response.text(), body);
  }
});

test('a page id from another workspace answers like an unknown slug even for its author', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const other = randomUUID();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [other, 'Other workspace', `other-${other}`]);
  try {
    const target = await page('user', null, other);
    const missing = await call(people.author, 'GET', `/api/wiki/${target.slug}`);
    const response = await call(people.author, 'GET', `/api/wiki/by-id/${target.id}`);
    assert.equal(response.status, 404);
    assert.equal(await response.text(), await missing.text());
  } finally {
    await db.delete(wikiPages).where(eq(wikiPages.org_id, other));
    await q('DELETE FROM orgs WHERE id=$1', [other]);
  }
});

test('a page with the slug by-id still has its history', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const target = await page('org', null);
  await db.update(wikiPages).set({ slug: 'by-id' }).where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.id, target.id)));
  const history = await call(people.member, 'GET', '/api/wiki/by-id/history');
  assert.equal(history.status, 200);
  assert.deepEqual(await history.json(), { versions: [] });
});

test('an author in the space reads, edits and deletes their space page like any member', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await join(people.author);
  await join(people.member);
  try {
    const kept = await page('space', room);
    const removed = await page('space', room);
    assert.deepEqual(await helpers(people.author, kept.id), { wiki: true, wikiInOrg: true, mention: true });
    assert.equal((await call(people.author, 'GET', `/api/wiki/${kept.slug}`)).status, 200);
    assert.equal((await call(people.author, 'PATCH', `/api/wiki/${kept.slug}`, { content: `Edited while in the room: ${kept.word}.` })).status, 200);
    assert.equal(await searchFinds(people.author, kept.word), true);
    assert.equal(await contextFinds(people.author, kept.id, kept.word), true);
    assert.equal((await call(people.author, 'DELETE', `/api/wiki/${removed.slug}`)).status, 200);
    assert.equal((await q('SELECT is_deleted FROM wiki_pages WHERE id=$1', [removed.id])).rows[0].is_deleted, true);
  } finally {
    await leave(people.author);
    await leave(people.member);
  }
});

test('an author removed from the space can no longer read, edit, delete, find or be given their space page', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await join(people.author);
  await join(people.member);
  try {
    const target = await page('space', room);
    assert.equal((await call(people.author, 'PATCH', `/api/wiki/${target.slug}`, { content: `Ana's edit before leaving: ${target.word}.` })).status, 200);
    await leave(people.author);

    assert.deepEqual(await helpers(people.author, target.id), { wiki: false, wikiInOrg: false, mention: false });
    assert.equal((await call(people.author, 'GET', `/api/wiki/${target.slug}`)).status, 404);
    assert.equal((await call(people.author, 'PATCH', `/api/wiki/${target.slug}`, { content: 'An edit after leaving.' })).status, 404);
    assert.equal((await call(people.author, 'DELETE', `/api/wiki/${target.slug}`)).status, 404);
    assert.equal(await searchFinds(people.author, target.word), false, 'search');
    assert.equal(await contextFinds(people.author, target.id, target.word), false, 'assistant context');
    const row = (await q('SELECT content, is_deleted FROM wiki_pages WHERE id=$1', [target.id])).rows[0];
    assert.equal(row.is_deleted, false, 'not deleted');
    assert.equal(row.content, `Ana's edit before leaving: ${target.word}.`, 'not changed');

    // A current member still has it, through the space, with the author's earlier edit.
    assert.deepEqual(await helpers(people.member, target.id), { wiki: true, wikiInOrg: true, mention: true });
    const read = await call(people.member, 'GET', `/api/wiki/${target.slug}`);
    assert.equal(read.status, 200);
    assert.match(JSON.stringify(await read.json()), new RegExp(`Ana's edit before leaving: ${target.word}`));
    assert.equal(await searchFinds(people.member, target.word), true);
    assert.equal(await contextFinds(people.member, target.id, target.word), true);

    // Back in the space, the author has it again.
    await join(people.author);
    assert.deepEqual(await helpers(people.author, target.id), { wiki: true, wikiInOrg: true, mention: true });
    assert.equal((await call(people.author, 'GET', `/api/wiki/${target.slug}`)).status, 200);
  } finally {
    await leave(people.author);
    await leave(people.member);
  }
});

test('an author keeps their own pages, in no space at all', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const own = await page('user', null);
  assert.deepEqual(await helpers(people.author, own.id), { wiki: true, wikiInOrg: true, mention: true });
  assert.deepEqual(await helpers(people.member, own.id), { wiki: false, wikiInOrg: false, mention: false });
  assert.equal((await call(people.author, 'GET', `/api/wiki/${own.slug}`)).status, 200);
  assert.equal((await call(people.author, 'PATCH', `/api/wiki/${own.slug}`, { content: `My own notes: ${own.word}.` })).status, 200);
  assert.equal(await searchFinds(people.author, own.word), true);
  assert.equal((await call(people.member, 'GET', `/api/wiki/${own.slug}`)).status, 404);
});

test('a space page with no space stays its author\'s alone', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const loose = await page('space', null);
  assert.deepEqual(await helpers(people.author, loose.id), { wiki: true, wikiInOrg: true, mention: true });
  assert.deepEqual(await helpers(people.member, loose.id), { wiki: false, wikiInOrg: false, mention: false });
  assert.equal((await call(people.author, 'GET', `/api/wiki/${loose.slug}`)).status, 200);
  assert.equal((await call(people.author, 'PATCH', `/api/wiki/${loose.slug}`, { content: `Loose notes: ${loose.word}.` })).status, 200);
  assert.equal((await call(people.member, 'GET', `/api/wiki/${loose.slug}`)).status, 404);
});

test('org pages are unchanged: everyone in the workspace has them, in a space or not', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const shared = await page('org', null);
  for (const user of Object.values(people)) {
    assert.deepEqual(await helpers(user, shared.id), { wiki: true, wikiInOrg: true, mention: true }, user);
    assert.equal((await call(user, 'GET', `/api/wiki/${shared.slug}`)).status, 200, user);
  }
  assert.equal(await searchFinds(people.outsider, shared.word), true);
});

test('an agent employee reads its own space page through the space too, and keeps its own memory', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { resolveNativeWikiReader, readNativeWiki, searchNativeWiki } = await import('../src/lib/native-wiki-owner.js');
  const reader = await resolveNativeWikiReader({ orgId, userId: scout.user, agentEmployeeId: scout.employee });
  assert.ok(reader, 'Scout resolves as a reader');
  const employeePage = async (scope: 'space' | 'user', spaceId: string | null, userId: string | null) => {
    const id = randomUUID(), slug = `scout-page-${id}`;
    const word = `scoutmarker${id.replace(/-/g, '').slice(0, 10)}`;
    await q(`INSERT INTO wiki_pages(id,org_id,scope,space_id,user_id,agent_employee_id,type,title,slug,content,created_via)
      VALUES($1,$2,$3,$4,$5,$6,'fact',$7,$8,$9,'manual')`,
    [id, orgId, scope, spaceId, userId, scout.employee, `Scout notes ${word}`, slug, `Scout notes about ${word} for the team.`]);
    return { slug, word };
  };
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, scout.user]);
  try {
    // As MCP wiki_create writes it: the space, the user it acts as, and the employee.
    const inRoom = await employeePage('space', room, scout.user);
    const memory = await employeePage('user', null, null);
    const loose = await employeePage('space', null, scout.user);
    const finds = async (page: { slug: string; word: string }) =>
      (await searchNativeWiki(reader!, { query: page.word })).some((hit: any) => hit.slug === page.slug);
    assert.equal((await readNativeWiki(reader!, inRoom.slug))?.page.slug, inRoom.slug, 'a member reads it');
    assert.equal(await finds(inRoom), true, 'a member finds it');

    await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room, scout.user]);
    assert.equal(await readNativeWiki(reader!, inRoom.slug), null, 'removed from the space: not found');
    assert.equal(await finds(inRoom), false, 'removed from the space: not in search');
    assert.equal((await readNativeWiki(reader!, memory.slug))?.page.slug, memory.slug, 'its own memory stays');
    assert.equal((await readNativeWiki(reader!, loose.slug))?.page.slug, loose.slug, 'a space page with no space stays');
  } finally {
    await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room, scout.user]);
  }
});

test('a page routed into a space follows the same rule in both helpers, also once the space is archived', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await join(people.member);
  try {
    for (const origin of ['email_knowledge_auto', 'app_integration_capture', 'app_integration_transfer']) {
      const id = randomUUID();
      await q(`INSERT INTO wiki_pages(id,org_id,scope,space_id,user_id,type,title,slug,content,created_via)
        VALUES($1,$2,'space',$3,$4,'fact','Routed notes',$5,'Routed notes for the room.',$6)`,
      [id, orgId, room, people.author, `routed-${id}`, origin]);
      assert.deepEqual(await helpers(people.member, id), { wiki: true, wikiInOrg: true, mention: true }, `${origin}: member, open space`);
      assert.deepEqual(await helpers(people.author, id), { wiki: false, wikiInOrg: false, mention: false }, `${origin}: author outside the space`);
      await q('UPDATE spaces SET is_archived=true WHERE id=$1', [room]);
      try {
        assert.deepEqual(await helpers(people.member, id), { wiki: false, wikiInOrg: false, mention: false }, `${origin}: member, archived space`);
      } finally {
        await q('UPDATE spaces SET is_archived=false WHERE id=$1', [room]);
      }
    }
  } finally {
    await leave(people.member);
  }
});
