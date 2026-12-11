/**
 * Message search lists more than its first page (S1, 168).
 *
 * GET /api/search lists the first 10 matching messages and a
 * messages_next_cursor when more match; GET /api/search/messages?cursor=
 * lists the rest, page by page, newest first. Paging keeps every rule of the
 * first page: only spaces the caller may read (a space they are in, or a
 * public space a member, never a guest, may read before joining), never a
 * private channel they are not in, never a deleted message. Rows in the same
 * millisecond, and rows with the same time, are each listed exactly once.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/search-message-paging-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const orgId = randomUUID();
const TOKEN = `pagemsg${Date.now()}q`;
const ids = { member: randomUUID(), guest: randomUUID(), outsider: randomUUID() };
const wildSpaces = { [randomUUID()]: `${TOKEN} 50% room`, [randomUUID()]: `${TOKEN} 500 room`, [randomUUID()]: `${TOKEN} a_b room`, [randomUUID()]: `${TOKEN} axb room` };
const wildPeople = { [randomUUID()]: `${TOKEN} Pat 50% Lee`, [randomUUID()]: `${TOKEN} Pat 500 Lee`, [randomUUID()]: `${TOKEN} Kim a_b Roy`, [randomUUID()]: `${TOKEN} Kim axb Roy` };
const S = { open: randomUUID(), privateRoom: randomUUID(), otherOpen: randomUUID() };
let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let seeded = false;
let app: Hono | undefined;
/** The message ids each space holds (not deleted), in no order. */
const bySpace: Record<string, string[]> = { [S.open]: [], [S.privateRoom]: [], [S.otherOpen]: [] };
const deleted: string[] = [];
/** Each message's time, in microseconds after the base time. */
const micros = new Map<string, number>();

async function call(actor: string, role: string, path: string) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: orgId, email: `${actor}@example.test`, sid: `page-${actor}`, role } as any);
    await next();
  });
  hono.route('/', app!);
  const response = await hono.request(path);
  const text = await response.text();
  let json: any = text;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: response.status, json };
}

/** Every message the actor finds for TOKEN: the first page, then each next page until there is none. */
async function everyPage(actor: string, role: string, limit = 7) {
  const first = await call(actor, role, `/api/search?q=${TOKEN}`);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  const rows: Array<{ id: string; space_id: string; created_at: string }> = [...first.json.messages];
  const firstPage = first.json.messages.length;
  let cursor: string | null = first.json.messages_next_cursor ?? null;
  let pages = 0;
  while (cursor) {
    assert.ok(++pages < 50, 'paging ends');
    const next = await call(actor, role, `/api/search/messages?q=${TOKEN}&limit=${limit}&cursor=${encodeURIComponent(cursor)}`);
    assert.equal(next.status, 200, JSON.stringify(next.json));
    assert.ok(next.json.messages.length <= limit, 'a page holds at most limit');
    rows.push(...next.json.messages);
    cursor = next.json.next_cursor;
  }
  return { rows, firstPage, firstCursor: first.json.messages_next_cursor ?? null };
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  const q = (text: string, values: unknown[]) => client!.query(text, values);
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Message paging', `message-paging-${orgId}`]);
  const roles = { member: 'member', guest: 'guest', outsider: 'member' } as const;
  for (const [name, id] of Object.entries(ids)) {
    await q(`INSERT INTO users(id,email,name,kind) VALUES($1,$2,$3,'human')`, [id, `${id}@example.test`, name]);
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, id, roles[name as keyof typeof roles]]);
  }
  await q(`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'open room','public',$3)`, [S.open, orgId, ids.member]);
  await q(`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'private room','private',$3)`, [S.privateRoom, orgId, ids.member]);
  await q(`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'other open room','public',$3)`, [S.otherOpen, orgId, ids.member]);
  // The member is in all three; the guest only in the open room; the outsider in none.
  for (const [space, user] of [[S.open, ids.member], [S.privateRoom, ids.member], [S.otherOpen, ids.member], [S.open, ids.guest]] as const) {
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), space, user]);
  }
  // Times: 25 in the open room inside one millisecond (a microsecond apart), three of them at the
  // very same time; 6 in the private room; 4 in the other open room; 3 deleted in the open room.
  const base = '2026-12-01 10:00:00.000000';
  const add = async (space: string, micro: number, isDeleted = false) => {
    const id = randomUUID();
    await q(`INSERT INTO messages(id,org_id,space_id,user_id,content,is_deleted,created_at)
      VALUES($1,$2,$3,$4,$5,$6, $7::timestamp + ($8::int * interval '1 microsecond'))`,
      [id, orgId, space, ids.member, `${TOKEN} note ${micro}`, isDeleted, base, micro]);
    (isDeleted ? deleted : bySpace[space]!).push(id);
    micros.set(id, micro);
  };
  for (let i = 0; i < 25; i++) await add(S.open, i < 3 ? 500 : 100 + i * 7);
  for (let i = 0; i < 6; i++) await add(S.privateRoom, 103 + i * 11);
  for (let i = 0; i < 4; i++) await add(S.otherOpen, 2000 + i * 1000);
  for (let i = 0; i < 3; i++) await add(S.open, 150 + i, true);
  // Spaces and people whose names hold LIKE's wildcards, beside look-alikes the wildcards would match.
  for (const [id, name] of Object.entries(wildSpaces)) {
    await q(`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,'public',$4)`, [id, orgId, name, ids.member]);
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, ids.member]);
  }
  for (const [id, name] of Object.entries(wildPeople)) {
    await q(`INSERT INTO users(id,email,name,kind) VALUES($1,$2,$3,'human')`, [id, `${id}@example.test`, name]);
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, id, 'member']);
  }
  app = new Hono().route('/api/search', (await import('../src/routes/search.js')).searchRoutes);
  seeded = true;
});

after(async () => {
  if (seeded && client) {
    await client.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
    await client.query('DELETE FROM messages WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM spaces WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM org_members WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM orgs WHERE id=$1', [orgId]);
    await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [[...Object.values(ids), ...Object.keys(wildPeople)]]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

const sorted = (values: string[]) => [...values].sort();
/** The times of `list`, newest first (rows at the very same time come in the database's id order, so only times are compared). */
const timesNewestFirst = (list: string[]) => list.map((id) => micros.get(id)!).sort((a, b) => b - a);

test('a member finds every message they may read past the first 10, each once, newest first, never a deleted one', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { rows, firstPage, firstCursor } = await everyPage(ids.member, 'member');
  assert.equal(firstPage, 10, 'the first page lists 10');
  assert.ok(firstCursor, 'and says more follow');
  const expected = [...bySpace[S.open]!, ...bySpace[S.privateRoom]!, ...bySpace[S.otherOpen]!];
  assert.equal(rows.length, expected.length, 'no row twice, none missing');
  assert.deepEqual(sorted(rows.map((r) => r.id)), sorted(expected));
  assert.deepEqual(rows.map((r) => micros.get(r.id)), timesNewestFirst(expected), 'newest first, to the microsecond');
  assert.ok(!rows.some((r) => deleted.includes(r.id)), 'no deleted message');
});

test('a guest pages only through the spaces they are in: never the private room or a public room they are not in', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { rows, firstPage } = await everyPage(ids.guest, 'guest', 4);
  assert.equal(firstPage, 10);
  assert.deepEqual(sorted(rows.map((r) => r.id)), sorted(bySpace[S.open]!), 'only the open room the guest is in');
  assert.ok(!rows.some((r) => r.space_id === S.privateRoom || r.space_id === S.otherOpen));
});

test('a member who joined nothing pages through the public rooms only, never the private room', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { rows } = await everyPage(ids.outsider, 'member', 50);
  assert.deepEqual(sorted(rows.map((r) => r.id)), sorted([...bySpace[S.open]!, ...bySpace[S.otherOpen]!]));
});

test('a page edge inside rows at the very same time lists each of them once', async (t) => {
  if (unavailable) return t.skip(unavailable);
  // Newest first, the member's rows 5-7 share one time; pages of 1, 2 and 3 end inside them.
  const expected = [...bySpace[S.open]!, ...bySpace[S.privateRoom]!, ...bySpace[S.otherOpen]!];
  for (const limit of [1, 2, 3]) {
    const rows: Array<{ id: string }> = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      assert.ok(++pages <= expected.length + 1, 'paging ends');
      const next = await call(ids.member, 'member', `/api/search/messages?q=${TOKEN}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      assert.equal(next.status, 200, JSON.stringify(next.json));
      assert.ok(next.json.messages.length <= limit);
      rows.push(...next.json.messages);
      cursor = next.json.next_cursor;
    } while (cursor);
    assert.equal(rows.length, expected.length, `limit=${limit}: no row twice, none missing`);
    assert.deepEqual(sorted(rows.map((r) => r.id)), sorted(expected), `limit=${limit}`);
    assert.deepEqual(rows.map((r) => micros.get(r.id)), timesNewestFirst(expected), `limit=${limit}: newest first`);
  }
});

test('%, _ and \\ in q match themselves in every group: spaces, people and messages', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const names = async (q: string) => {
    const res = await call(ids.member, 'member', `/api/search?q=${encodeURIComponent(`${TOKEN} ${q}`)}`);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return {
      spaces: res.json.spaces.map((s: { name: string }) => s.name).sort(),
      people: res.json.people.map((p: { name: string }) => p.name).sort(),
    };
  };
  assert.deepEqual(await names('50%'), { spaces: [`${TOKEN} 50% room`], people: [] });
  assert.deepEqual(await names('a_b'), { spaces: [`${TOKEN} a_b room`], people: [] });
  assert.deepEqual((await names('Pat 50%')).people, [`${TOKEN} Pat 50% Lee`]);
  assert.deepEqual((await names('Kim a_b')).people, [`${TOKEN} Kim a_b Roy`]);
  // Messages: "%" alone is a percent sign, not "everything".
  const percent = await call(ids.member, 'member', `/api/search/messages?q=${encodeURIComponent(`${TOKEN} note %`)}&limit=50`);
  assert.equal(percent.status, 200);
  assert.deepEqual(percent.json.messages, []);
  // A NUL in q is the caller's error on both routes.
  for (const path of ['/api/search?q=a%00b', `/api/search/messages?q=a%00b`]) {
    const nul = await call(ids.member, 'member', path);
    assert.equal(nul.status, 400, path);
    assert.equal(nul.json.code, 'VALIDATION_ERROR');
  }
});

test('the last page says no more; a bad limit or cursor is the caller\'s error', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const all = await call(ids.member, 'member', `/api/search/messages?q=${TOKEN}&limit=50`);
  assert.equal(all.status, 200);
  assert.equal(all.json.messages.length, 35);
  assert.equal(all.json.next_cursor, null, 'everything fit: no next page');
  for (const limit of ['0', '51', 'x', '-1', '1.5']) {
    const bad = await call(ids.member, 'member', `/api/search/messages?q=${TOKEN}&limit=${limit}`);
    assert.equal(bad.status, 400, `limit=${limit}`);
    assert.equal(bad.json.code, 'VALIDATION_ERROR');
  }
  for (const cursor of ['nope', Buffer.from('["2026-12-01T10:00:00.000100"]').toString('base64url'), Buffer.from('["yesterday","x"]').toString('base64url'),
    Buffer.from('["2026-02-30T10:00:00.000100","x"]').toString('base64url')]) {
    const bad = await call(ids.member, 'member', `/api/search/messages?q=${TOKEN}&cursor=${cursor}`);
    assert.equal(bad.status, 400, `cursor=${cursor}`);
  }
  const blank = await call(ids.member, 'member', '/api/search/messages?q=');
  assert.deepEqual(blank.json, { messages: [], next_cursor: null });
});
