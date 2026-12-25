// A wiki page that leaves its room leaves it completely. Once a page is
// private (scope 'user') its author reads it and the room's members do not;
// once it is a workspace page it has no room. Covered for the write
// (wiki_update and the memory_update promotion clear the room and keep where
// the page came from) and for the read rule (visibleWikiPageCondition), which
// also covers pages that were moved before and still name the room.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { and, eq } from 'drizzle-orm';
import { wikiPages } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import type { ToolContext, ToolResult } from '../src/lib/mcp-tools/types.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set matching DATABASE_URL and DEFT_TEST_DATABASE_URL to a disposable test database';
const orgId = randomUUID();
const room = randomUUID();
const otherRoom = randomUUID();
const people = { author: randomUUID(), member: randomUUID(), outsider: randomUUID() };
const roomGuest = randomUUID();
const roomMessageId = randomUUID();
const scout = { employee: randomUUID(), user: randomUUID() };
let client: pg.Client | undefined;
let seeded = false;
const q = (text: string, values: unknown[] = []) => client!.query(text, values);
const ctx = (): ToolContext => ({ org_id: orgId, employee_id: scout.employee, employee_slug: `scout-${scout.employee}`, trust_level: 'autonomous' });
const text = (result: ToolResult) => result.content.map((c) => c.text).join('');

type PageInput = {
  scope: 'space' | 'user' | 'org';
  spaceId: string | null;
  author: string | null;
  employee?: string | null;
  originSpaceId?: string | null;
  originMessageId?: string | null;
};
async function page(input: PageInput) {
  const id = randomUUID();
  const slug = `leaves-room-${id}`;
  await q(`INSERT INTO wiki_pages(id,org_id,scope,space_id,origin_space_id,origin_message_id,user_id,agent_employee_id,type,title,slug,content,created_via)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'fact',$9,$10,$11,'manual')`,
  [
    id,
    orgId,
    input.scope,
    input.spaceId,
    input.originSpaceId ?? null,
    input.originMessageId ?? null,
    input.author,
    input.employee ?? null,
    `Tide table ${id.slice(0, 8)}`,
    slug,
    `Tide table ${id}.`,
  ]);
  return { id, slug };
}
async function row(id: string) {
  return (await q('SELECT scope, space_id, origin_space_id, version FROM wiki_pages WHERE id=$1', [id])).rows[0] as
    { scope: string; space_id: string | null; origin_space_id: string | null; version: number };
}
async function originMessageId(id: string) {
  return ((await q('SELECT origin_message_id FROM wiki_pages WHERE id=$1', [id])).rows[0]?.origin_message_id ?? null) as string | null;
}
async function canUserRead(pageId: string, userId: string) {
  const { visibleWikiPageCondition } = await import('../src/lib/wiki-visibility.js');
  const plain = await db.select({ id: wikiPages.id }).from(wikiPages).where(and(eq(wikiPages.id, pageId), visibleWikiPageCondition(userId)));
  const inOrg = await db.select({ id: wikiPages.id }).from(wikiPages).where(and(eq(wikiPages.id, pageId), visibleWikiPageCondition(userId, orgId)));
  assert.equal(plain.length, inOrg.length, `${userId}: both forms of the rule agree`);
  return plain.length === 1;
}
/** Who of the three can read the page; both forms of the rule must agree. */
async function readers(pageId: string) {
  const { visibleWikiPageCondition } = await import('../src/lib/wiki-visibility.js');
  const found: string[] = [];
  for (const [name, id] of Object.entries(people)) {
    const plain = await db.select({ id: wikiPages.id }).from(wikiPages).where(and(eq(wikiPages.id, pageId), visibleWikiPageCondition(id)));
    const inOrg = await db.select({ id: wikiPages.id }).from(wikiPages).where(and(eq(wikiPages.id, pageId), visibleWikiPageCondition(id, orgId)));
    assert.equal(plain.length, inOrg.length, `${name}: both forms of the rule agree`);
    if (plain.length === 1) found.push(name);
  }
  return found;
}
async function update(slug: string, patch: Record<string, unknown>) {
  const { wikiUpdate } = await import('../src/lib/mcp-tools/wiki-create.js');
  return wikiUpdate({ caller_employee_slug: ctx().employee_slug, slug, patch } as never, ctx());
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Page leaves room', `page-leaves-room-${orgId}`]);
  seeded = true;
  for (const [name, id] of Object.entries(people)) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, `Rhea ${name}`]);
    await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, id]);
  }
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Tide room','private',$3)", [room, orgId, people.author]);
  await q("INSERT INTO users(id,email,name,kind,is_agent,agent_employee_id) VALUES($1,$2,'Scout','agent',true,$3)", [scout.user, `${scout.user}@example.test`, scout.employee]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, scout.user]);
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by)
    VALUES($1,$2,$3,'Scout',$4,'custom','Made-up agent.','autonomous',true,true,'custom_mcp',$5)`,
  [scout.employee, orgId, scout.user, `scout-${scout.employee}`, people.author]);
  for (const id of [people.author, people.member, scout.user]) {
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, id]);
  }
  await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Rhea guest','human',false)", [roomGuest, `${roomGuest}@example.test`]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'guest',true)", [randomUUID(), orgId, roomGuest]);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, roomGuest]);
  await q('INSERT INTO messages(id,org_id,space_id,user_id,content,created_at,updated_at) VALUES($1,$2,$3,$4,$5,NOW(),NOW())',
    [roomMessageId, orgId, room, people.author, 'Room A source note']);
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Harbour room','private',$3)", [otherRoom, orgId, people.author]);
  for (const id of [people.author, scout.user]) {
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), otherRoom, id]);
  }
});

after(async () => {
  if (seeded) {
    await q('DELETE FROM action_receipts WHERE org_id=$1', [orgId]);
    for (const table of ['wiki_ops_log', 'wiki_page_versions']) {
      await q(`DELETE FROM ${table} WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id=$1)`, [orgId]);
    }
    await q('DELETE FROM agent_actions WHERE org_id=$1', [orgId]);
    await q('DELETE FROM space_members WHERE space_id=ANY($1::text[])', [[room, otherRoom]]);
    for (const table of ['wiki_pages', 'messages', 'spaces', 'org_members']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    await q('DELETE FROM agent_employees WHERE org_id=$1', [orgId]);
    await q('DELETE FROM orgs WHERE id=$1', [orgId]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [[...Object.values(people), roomGuest, scout.user]]);
  }
  await client?.end();
  await closeDb();
});

test('a room page made private leaves the room: its author reads it, the room\'s other members do not', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const target = await page({ scope: 'space', spaceId: room, author: people.author });
  assert.deepEqual(await readers(target.id), ['author', 'member'], 'control: the room reads it');
  const result = await update(target.slug, { scope: 'user' });
  assert.ok(!result.isError, text(result));
  assert.deepEqual(await row(target.id), { scope: 'user', space_id: null, origin_space_id: room, version: 2 });
  assert.deepEqual(await readers(target.id), ['author']);
});

test('a room page made from a message of its own room keeps that message when it is opened', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { memoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  const made = { scope: 'space', spaceId: room, originSpaceId: room, originMessageId: roomMessageId } as const;
  const byUpdate = await page({ ...made, author: people.author });
  const updated = await update(byUpdate.slug, { scope: 'org' });
  assert.ok(!updated.isError, text(updated));
  const byPromotion = await page({ ...made, author: scout.user, employee: scout.employee });
  const promoted = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: byPromotion.slug, patch: { scope: 'org' } }, ctx());
  assert.ok(!promoted.isError, text(promoted));
  for (const target of [byUpdate, byPromotion]) {
    assert.deepEqual(await row(target.id), { scope: 'org', space_id: null, origin_space_id: room, version: 2 });
    assert.equal(await originMessageId(target.id), roomMessageId);
    assert.equal(await canUserRead(target.id, roomGuest), true, 'its room\'s guest still reads it');
  }
});

test('a room page opened to the workspace has no room any more, and keeps where it came from', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { memoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  const byUpdate = await page({ scope: 'space', spaceId: room, author: people.author });
  const updated = await update(byUpdate.slug, { scope: 'org' });
  assert.ok(!updated.isError, text(updated));
  const byPromotion = await page({ scope: 'space', spaceId: room, author: scout.user, employee: scout.employee });
  const promoted = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: byPromotion.slug, patch: { scope: 'org' } }, ctx());
  assert.ok(!promoted.isError, text(promoted));
  for (const target of [byUpdate, byPromotion]) {
    assert.deepEqual(await row(target.id), { scope: 'org', space_id: null, origin_space_id: room, version: 2 });
    assert.deepEqual(await readers(target.id), ['author', 'member', 'outsider']);
  }
});

test('a page made in a room from a message of another room is that room\'s when it is opened', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { memoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  const made = { scope: 'space', spaceId: otherRoom, originSpaceId: room, originMessageId: roomMessageId } as const;
  const byUpdate = await page({ ...made, author: people.author });
  assert.equal(await canUserRead(byUpdate.id, roomGuest), false, 'control: in the other room, the first room\'s guest does not read it');
  const updated = await update(byUpdate.slug, { scope: 'org' });
  assert.ok(!updated.isError, text(updated));
  const byPromotion = await page({ ...made, author: scout.user, employee: scout.employee });
  const promoted = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: byPromotion.slug, patch: { scope: 'org' } }, ctx());
  assert.ok(!promoted.isError, text(promoted));
  const throughPrivate = await page({ ...made, author: scout.user, employee: scout.employee });
  // As version 170 logged a page made in the other room and saved there again, each time from a message of the first.
  const earlier = randomUUID();
  await q('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [earlier, orgId, room, people.author, 'Room A earlier note']);
  const saves = async (id: string) => {
    for (const [operation, message] of [['human_mcp_upsert_create', earlier], ['human_mcp_upsert_update', roomMessageId]]) {
      await q('INSERT INTO wiki_ops_log(id,org_id,operation,page_id,details) VALUES($1,$2,$3,$4,$5)', [randomUUID(), orgId, operation, id, { scope: 'space', source_message_id: message }]);
    }
  };
  const logged = { byUpdate: await page({ ...made, author: people.author }), byPromotion: await page({ ...made, author: scout.user, employee: scout.employee }) };
  for (const target of Object.values(logged)) await saves(target.id);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), otherRoom, roomGuest]);
  const inBothRooms = async () => [await canUserRead(logged.byUpdate.id, roomGuest), await canUserRead(logged.byPromotion.id, roomGuest)];
  assert.deepEqual(await inBothRooms(), [true, true], 'a guest of both rooms reads them in the other room');
  const loggedUpdate = await update(logged.byUpdate.slug, { scope: 'org' });
  assert.ok(!loggedUpdate.isError, text(loggedUpdate));
  const loggedPromotion = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: logged.byPromotion.slug, patch: { scope: 'org' } }, ctx());
  assert.ok(!loggedPromotion.isError, text(loggedPromotion));
  assert.deepEqual(await inBothRooms(), [true, true], 'and still does when they are opened');
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room, roomGuest]);
  assert.deepEqual(await inBothRooms(), [false, false], 'a guest of the other room alone: the messages are of the first');
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [otherRoom, roomGuest]);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, roomGuest]);
  for (const scope of ['user', 'org']) {
    const step = await update(throughPrivate.slug, { scope });
    assert.ok(!step.isError, text(step));
  }
  for (const [target, version] of [[byUpdate, 2], [byPromotion, 2], [throughPrivate, 3], [logged.byUpdate, 2], [logged.byPromotion, 2]] as const) {
    assert.deepEqual(await row(target.id), { scope: 'org', space_id: null, origin_space_id: otherRoom, version });
    assert.equal(await originMessageId(target.id), null, 'a message of another room is not its origin');
    assert.deepEqual(await readers(target.id), ['author', 'member', 'outsider']);
    assert.equal(await canUserRead(target.id, roomGuest), false);
  }
});

test('a room given with a private or workspace page does not attach it to that room', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const target = await page({ scope: 'space', spaceId: room, author: people.author });
  const result = await update(target.slug, { scope: 'user', space_id: room });
  assert.ok(!result.isError, text(result));
  assert.equal((await row(target.id)).space_id, null);
  assert.deepEqual(await readers(target.id), ['author']);
});

test('a page still moves into a room: with scope space its members read it', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const target = await page({ scope: 'org', spaceId: null, author: null });
  const result = await update(target.slug, { scope: 'space', space_id: room });
  assert.ok(!result.isError, text(result));
  assert.equal((await row(target.id)).space_id, room);
  assert.deepEqual(await readers(target.id), ['author', 'member']);
});

test('a room page moved to another room keeps no origin, so it can still leave the new room for it later', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const realistic = await page({
    scope: 'space',
    spaceId: room,
    originSpaceId: room,
    originMessageId: roomMessageId,
    author: people.author,
  });
  assert.equal(await canUserRead(realistic.id, roomGuest), true, 'control: guest in original room reads it');
  const movedRealistic = await update(realistic.slug, { space_id: otherRoom });
  assert.ok(!movedRealistic.isError, text(movedRealistic));
  assert.deepEqual(await row(realistic.id), { scope: 'space', space_id: otherRoom, origin_space_id: null, version: 2 });
  assert.equal(await originMessageId(realistic.id), null);
  assert.deepEqual(await readers(realistic.id), ['author']);
  assert.equal(await canUserRead(realistic.id, roomGuest), false);
  const promotedRealistic = await update(realistic.slug, { scope: 'org' });
  assert.ok(!promotedRealistic.isError, text(promotedRealistic));
  assert.deepEqual(await row(realistic.id), { scope: 'org', space_id: null, origin_space_id: otherRoom, version: 3 });
  assert.equal(await originMessageId(realistic.id), null);
  assert.deepEqual(await readers(realistic.id), ['author', 'member', 'outsider']);
  assert.equal(await canUserRead(realistic.id, roomGuest), false);

  const nullOrigin = await page({ scope: 'space', spaceId: room, originSpaceId: null, author: people.author });
  const movedNull = await update(nullOrigin.slug, { space_id: otherRoom });
  assert.ok(!movedNull.isError, text(movedNull));
  assert.deepEqual(await row(nullOrigin.id), { scope: 'space', space_id: otherRoom, origin_space_id: null, version: 2 });
  assert.deepEqual(await readers(nullOrigin.id), ['author']);
  const leftNull = await update(nullOrigin.slug, { scope: 'org' });
  assert.ok(!leftNull.isError, text(leftNull));
  assert.deepEqual(await row(nullOrigin.id), { scope: 'org', space_id: null, origin_space_id: otherRoom, version: 3 });

  const orgWithPriorOrigin = await page({
    scope: 'org',
    spaceId: null,
    originSpaceId: room,
    originMessageId: roomMessageId,
    author: people.author,
  });
  assert.equal(await canUserRead(orgWithPriorOrigin.id, roomGuest), true, 'control: guest in prior origin room reads org page');
  const movedIntoOther = await update(orgWithPriorOrigin.slug, { scope: 'space', space_id: otherRoom });
  assert.ok(!movedIntoOther.isError, text(movedIntoOther));
  assert.deepEqual(await row(orgWithPriorOrigin.id), { scope: 'space', space_id: otherRoom, origin_space_id: null, version: 2 });
  assert.equal(await originMessageId(orgWithPriorOrigin.id), null);
  assert.equal(await canUserRead(orgWithPriorOrigin.id, roomGuest), false);
  const backToOrg = await update(orgWithPriorOrigin.slug, { scope: 'org' });
  assert.ok(!backToOrg.isError, text(backToOrg));
  assert.deepEqual(await row(orgWithPriorOrigin.id), { scope: 'org', space_id: null, origin_space_id: otherRoom, version: 3 });
  assert.equal(await originMessageId(orgWithPriorOrigin.id), null);
  assert.equal(await canUserRead(orgWithPriorOrigin.id, roomGuest), false);
});

test('a page made private earlier that still names its room is read by its author alone', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const target = await page({ scope: 'user', spaceId: room, author: people.author });
  assert.deepEqual(await readers(target.id), ['author']);
});

test('a page with no author cannot be made private, as nobody could open it; one moved earlier stays with its room', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const target = await page({ scope: 'space', spaceId: room, author: null });
  for (const patch of [{ scope: 'user' }, { space_id: null }]) {
    const refused = await update(target.slug, patch);
    assert.equal(refused.isError, true, text(refused));
    assert.match(text(refused), /no author/);
  }
  assert.deepEqual(await row(target.id), { scope: 'space', space_id: room, origin_space_id: null, version: 1 });
  assert.deepEqual(await readers(target.id), ['author', 'member']);
  const earlier = await page({ scope: 'user', spaceId: room, author: null });
  assert.deepEqual(await readers(earlier.id), ['author', 'member']);
});

test('an employee\'s own memory that names a room is not read by the room', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const memory = await page({ scope: 'user', spaceId: room, author: null, employee: scout.employee });
  assert.deepEqual(await readers(memory.id), []);
});
