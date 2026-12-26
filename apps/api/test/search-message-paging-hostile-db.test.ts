/**
 * S1 (release 168), blind hostile tests: message search pages.
 *
 *   GET /api/search?q=                       → messages (at most 10) + messages_next_cursor
 *   GET /api/search/messages?q=&cursor=&limit= → { messages, next_cursor }
 *
 * Written without reading the author's tests. Each test seeds its own rows,
 * marked by a token in the text, so tests don't see each other's rows. The
 * expected set is built from what was seeded and who may read which room; the
 * expected order (newest first, ties by id) is read back from Postgres, so it
 * follows the database's own collation for ids.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api test test/search-message-paging-hostile-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { searchRoutes } from '../src/routes/search.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let client: pg.Client | undefined;
let seeded = false;

const run = randomUUID().slice(0, 8);
const orgA = randomUUID();
const orgB = randomUUID();

// Made-up people. Omar belongs to both workspaces.
const people = {
  asha: randomUUID(), // member of A
  ben: randomUUID(),  // member of A, in every room of A
  gita: randomUUID(), // guest of A
  omar: randomUUID(), // member of A and of B
  chen: randomUUID(), // member of B
};
const names: Record<string, string> = {
  [people.asha]: 'Asha Rao', [people.ben]: 'Ben Ortiz', [people.gita]: 'Gita Lund',
  [people.omar]: 'Omar Haddad', [people.chen]: 'Chen Wu',
};

const rooms = {
  pubJoined: randomUUID(),   // A, public: Asha, Ben, Gita
  pubUnjoined: randomUUID(), // A, public: Ben only
  priv: randomUUID(),        // A, private: Ben only
  privLeft: randomUUID(),    // A, private: Ben; Asha wrote here, then left (no member row)
  archivedPub: randomUUID(), // A, public and archived: Ben only
  dm: randomUUID(),          // A, dm: Ben and Omar
  privGuest: randomUUID(),   // A, private: Ben and Gita
  pubB: randomUUID(),        // B, public: Omar, Chen
  privB: randomUUID(),       // B, private: Chen
};
const roomOrg: Record<string, string> = {
  [rooms.pubJoined]: orgA, [rooms.pubUnjoined]: orgA, [rooms.priv]: orgA, [rooms.privLeft]: orgA,
  [rooms.archivedPub]: orgA, [rooms.dm]: orgA, [rooms.privGuest]: orgA, [rooms.pubB]: orgB, [rooms.privB]: orgB,
};

type Viewer = { label: string; id: string; org_id: string; role: string; reads: Set<string> };
const viewers = {
  asha: { label: 'asha', id: people.asha, org_id: orgA, role: 'member', reads: new Set([rooms.pubJoined, rooms.pubUnjoined]) },
  ben: {
    label: 'ben', id: people.ben, org_id: orgA, role: 'member',
    reads: new Set([rooms.pubJoined, rooms.pubUnjoined, rooms.priv, rooms.privLeft, rooms.archivedPub, rooms.dm, rooms.privGuest]),
  },
  gita: { label: 'gita', id: people.gita, org_id: orgA, role: 'guest', reads: new Set([rooms.pubJoined, rooms.privGuest]) },
  omarA: { label: 'omar-in-A', id: people.omar, org_id: orgA, role: 'member', reads: new Set([rooms.pubJoined, rooms.pubUnjoined, rooms.dm]) },
  omarB: { label: 'omar-in-B', id: people.omar, org_id: orgB, role: 'member', reads: new Set([rooms.pubB]) },
  chen: { label: 'chen', id: people.chen, org_id: orgB, role: 'member', reads: new Set([rooms.pubB, rooms.privB]) },
} satisfies Record<string, Viewer>;

/** Every message this file seeds: its room, its text, whether it is deleted. */
const seededRows = new Map<string, { space: string; org: string; content: string; deleted: boolean; author: string }>();

const BASE = Date.UTC(2031, 2, 15, 12, 0, 0);
/** A created_at `sec` seconds before the base (bigger = older), with `us` microseconds. */
function at(sec: number, us = 0): string {
  return `${new Date(BASE - sec * 1000).toISOString().slice(0, 19)}.${String(us).padStart(6, '0')}`;
}

type Seed = { space: string; author?: string; sec: number; us?: number; deleted?: boolean; id?: string; text?: string };
async function seed(token: string, rows: Seed[]): Promise<string[]> {
  const ids: string[] = [];
  for (const [i, row] of rows.entries()) {
    const id = row.id ?? `${token}-${String(i).padStart(4, '0')}`;
    const author = row.author ?? people.ben;
    const content = `${row.text ?? 'note'} ${token} #${i}`;
    const org = roomOrg[row.space]!;
    await client!.query(
      `INSERT INTO messages(id,org_id,space_id,user_id,content,is_deleted,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7::timestamp,$7::timestamp)`,
      [id, org, row.space, author, content, row.deleted ?? false, at(row.sec, row.us ?? 0)],
    );
    seededRows.set(id, { space: row.space, org, content, deleted: row.deleted ?? false, author });
    ids.push(id);
  }
  return ids;
}

async function softDelete(id: string): Promise<void> {
  await client!.query('UPDATE messages SET is_deleted = true WHERE id = $1', [id]);
  seededRows.get(id)!.deleted = true;
}

/** Ids in the order the route must list them: newest first, ties by id (descending), as Postgres orders them. */
async function inDbOrder(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const { rows } = await client!.query('SELECT id FROM messages WHERE id = ANY($1::text[]) ORDER BY created_at DESC, id DESC', [ids]);
  return rows.map((row: { id: string }) => row.id);
}

/** What `viewer` must find for `q` (matched case-insensitively against seeded text), in order. */
async function expected(viewer: Viewer, q: string, keep: (id: string) => boolean = () => true): Promise<string[]> {
  const needle = q.toLowerCase();
  const ids = [...seededRows.entries()]
    .filter(([, row]) => !row.deleted && row.org === viewer.org_id && viewer.reads.has(row.space) && row.content.toLowerCase().includes(needle))
    .map(([id]) => id)
    .filter(keep);
  return inDbOrder(ids);
}

async function get(viewer: Viewer, pathAndQuery: string): Promise<{ status: number; body: any; text: string }> {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: viewer.id, org_id: viewer.org_id, email: `${viewer.label}-${run}@example.test`, role: viewer.role } as any);
    await next();
  });
  app.route('/api/search', searchRoutes);
  const res = await app.request(pathAndQuery);
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body, text };
}

function pagePath(q: string, opts: { cursor?: string | null; limit?: number | string; extra?: string } = {}): string {
  let path = `/api/search/messages?q=${encodeURIComponent(q)}`;
  if (opts.limit !== undefined) path += `&limit=${encodeURIComponent(String(opts.limit))}`;
  if (opts.cursor) path += `&cursor=${encodeURIComponent(opts.cursor)}`;
  if (opts.extra) path += `&${opts.extra}`;
  return path;
}

type Page = { messages: Array<{ id: string; content: string; space_id: string }>; next_cursor: string | null };

/** Walks every page; checks each page's shape on the way. */
async function walk(viewer: Viewer, q: string, limit?: number, extra?: string, startCursor?: string | null): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null | undefined = startCursor;
  const pageSize = limit ?? 20;
  for (let pageNo = 0; pageNo < 500; pageNo += 1) {
    const res = await get(viewer, pagePath(q, { cursor, limit, extra }));
    assert.equal(res.status, 200, `page ${pageNo} for ${viewer.label}: ${res.text}`);
    const body = res.body as Page;
    assert.deepEqual(Object.keys(body).sort(), ['messages', 'next_cursor'], 'a page is { messages, next_cursor }');
    assert.ok(Array.isArray(body.messages));
    assert.ok(body.messages.length <= pageSize, `page ${pageNo} holds at most ${pageSize}`);
    if ((pageNo > 0 || startCursor) && body.next_cursor === null) {
      // The last page: a cursor was only given because more rows followed.
      assert.ok(body.messages.length > 0, `page ${pageNo} is empty although the page before gave a next_cursor`);
    }
    if (body.next_cursor !== null) {
      assert.equal(typeof body.next_cursor, 'string');
      assert.equal(body.messages.length, pageSize, `page ${pageNo}: a page with a next_cursor is full`);
    }
    ids.push(...body.messages.map((message) => message.id));
    if (body.next_cursor === null) {
      assert.equal(new Set(ids).size, ids.length, `no message listed twice for ${viewer.label} (${ids.join(', ')})`);
      return ids;
    }
    assert.notEqual(body.next_cursor, cursor, 'the cursor moves on');
    cursor = body.next_cursor;
  }
  throw new Error('walk did not end in 500 pages');
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  const q = (text: string, values: unknown[]) => client!.query(text, values);
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3),($4,$5,$6)',
    [orgA, 'Paging North', `paging-north-${orgA}`, orgB, 'Paging South', `paging-south-${orgB}`]);
  for (const [key, id] of Object.entries(people)) {
    await q('INSERT INTO users(id,email,name) VALUES($1,$2,$3)', [id, `${key}-${run}@example.test`, names[id]]);
  }
  const member = (org: string, user: string, role: string) =>
    q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), org, user, role]);
  await member(orgA, people.asha, 'member');
  await member(orgA, people.ben, 'member');
  await member(orgA, people.gita, 'guest');
  await member(orgA, people.omar, 'member');
  await member(orgB, people.omar, 'member');
  await member(orgB, people.chen, 'member');
  const space = (id: string, org: string, name: string, type: string, archived = false) =>
    q('INSERT INTO spaces(id,org_id,name,type,is_archived,created_by) VALUES($1,$2,$3,$4,$5,$6)',
      [id, org, `${name}-${run}`, type, archived, org === orgA ? people.ben : people.chen]);
  await space(rooms.pubJoined, orgA, 'general', 'public');
  await space(rooms.pubUnjoined, orgA, 'design', 'public');
  await space(rooms.priv, orgA, 'leads', 'private');
  await space(rooms.privLeft, orgA, 'offsite', 'private');
  await space(rooms.archivedPub, orgA, 'old-launch', 'public', true);
  await space(rooms.dm, orgA, 'dm-ben-omar', 'dm');
  await space(rooms.privGuest, orgA, 'vendor-room', 'private');
  await space(rooms.pubB, orgB, 'south-general', 'public');
  await space(rooms.privB, orgB, 'south-leads', 'private');
  const join = (room: string, user: string) => q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, user]);
  for (const user of [people.asha, people.ben, people.gita]) await join(rooms.pubJoined, user);
  for (const room of [rooms.pubUnjoined, rooms.priv, rooms.privLeft, rooms.archivedPub, rooms.dm, rooms.privGuest]) await join(room, people.ben);
  await join(rooms.dm, people.omar);
  await join(rooms.privGuest, people.gita);
  await join(rooms.pubB, people.omar);
  await join(rooms.pubB, people.chen);
  await join(rooms.privB, people.chen);
  seeded = true;
});

after(async () => {
  if (seeded && client) {
    await client.query('DELETE FROM messages WHERE org_id = ANY($1::text[])', [[orgA, orgB]]);
    await client.query('DELETE FROM space_members WHERE space_id = ANY($1::text[])', [Object.values(rooms)]);
    await client.query('DELETE FROM spaces WHERE org_id = ANY($1::text[])', [[orgA, orgB]]);
    await client.query('DELETE FROM org_members WHERE org_id = ANY($1::text[])', [[orgA, orgB]]);
    await client.query('DELETE FROM orgs WHERE id = ANY($1::text[])', [[orgA, orgB]]);
    await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [Object.values(people)]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

const VALIDATION = 'VALIDATION_ERROR';
function assertValidation400(res: { status: number; body: any; text: string }, what: string): void {
  assert.equal(res.status, 400, `${what}: ${res.status} ${res.text}`);
  assert.ok(res.body && typeof res.body.error === 'string' && res.body.error.length > 0, `${what}: an error message`);
  assert.equal(res.body.code, VALIDATION, what);
  assert.deepEqual(Object.keys(res.body).sort(), ['code', 'error'], `${what}: only { error, code }`);
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
const b64raw = (text: string) => Buffer.from(text, 'utf8').toString('base64url');
const GOOD_AT = '2031-03-15T11:00:00.000000';

// ─── first page ──────────────────────────────────────────────────────────────

test('first page: at most 10; messages_next_cursor is null at exactly 10, a cursor at 11 that leads to the 11th only', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const ten = `fp10${run}`;
  await seed(ten, Array.from({ length: 10 }, (_, i) => ({ space: rooms.pubJoined, sec: 100 + i })));
  const r10 = await get(viewers.asha, `/api/search?q=${ten}`);
  assert.equal(r10.status, 200, r10.text);
  assert.deepEqual(r10.body.messages.map((m: { id: string }) => m.id), await expected(viewers.asha, ten));
  assert.ok('messages_next_cursor' in r10.body, 'the key is there');
  assert.equal(r10.body.messages_next_cursor, null, 'exactly 10 matches: every match is listed');

  const eleven = `fp11${run}`;
  await seed(eleven, Array.from({ length: 11 }, (_, i) => ({ space: rooms.pubJoined, sec: 200 + i })));
  const all = await expected(viewers.asha, eleven);
  const r11 = await get(viewers.asha, `/api/search?q=${eleven}`);
  assert.equal(r11.status, 200, r11.text);
  assert.deepEqual(r11.body.messages.map((m: { id: string }) => m.id), all.slice(0, 10));
  assert.equal(typeof r11.body.messages_next_cursor, 'string');
  const rest = await get(viewers.asha, pagePath(eleven, { cursor: r11.body.messages_next_cursor }));
  assert.equal(rest.status, 200, rest.text);
  assert.deepEqual(rest.body.messages.map((m: { id: string }) => m.id), all.slice(10));
  assert.equal(rest.body.next_cursor, null);

  const none = await get(viewers.asha, `/api/search?q=nothing-matches-${run}`);
  assert.equal(none.status, 200);
  assert.deepEqual(none.body.messages, []);
  assert.equal(none.body.messages_next_cursor, null);

  // Each message carries what it carried before and its sender's kind (170), and nothing about the cursor.
  const [first] = r11.body.messages;
  assert.deepEqual(Object.keys(first).sort(), ['content', 'created_at', 'id', 'space_id', 'space_label', 'space_name', 'space_type', 'user_kind', 'user_name']);
  assert.ok(!Number.isNaN(Date.parse(first.created_at)));
  assert.equal(first.user_name, 'Ben Ortiz');
  assert.equal(first.user_kind, 'human');
});

test('first page and /messages?limit=10 agree: the same ten and the same next cursor; a limit=1 walk from it ends where a full walk ends', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const token = `agree${run}`;
  await seed(token, Array.from({ length: 27 }, (_, i) => ({ space: i % 2 ? rooms.pubJoined : rooms.pubUnjoined, sec: 300 + i })));
  const all = await expected(viewers.asha, token);
  assert.equal(all.length, 27);
  const first = await get(viewers.asha, `/api/search?q=${token}`);
  const paged = await get(viewers.asha, pagePath(token, { limit: 10 }));
  assert.deepEqual(first.body.messages.map((m: { id: string }) => m.id), paged.body.messages.map((m: { id: string }) => m.id));
  assert.equal(first.body.messages_next_cursor, paged.body.next_cursor);
  const restByOne = await walk(viewers.asha, token, 1, undefined, first.body.messages_next_cursor);
  assert.deepEqual([...first.body.messages.map((m: { id: string }) => m.id), ...restByOne], all);
});

// ─── walking pages ───────────────────────────────────────────────────────────

test('walks with every limit list each readable match once, newest first; default page is 20', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const token = `walk${run}`;
  const rows: Seed[] = [];
  for (let i = 0; i < 45; i += 1) {
    rows.push({ space: [rooms.pubJoined, rooms.pubUnjoined, rooms.priv, rooms.dm][i % 4]!, sec: 1000 + i, deleted: i % 9 === 4 });
  }
  await seed(token, rows);
  const all = await expected(viewers.asha, token);
  for (const limit of [1, 2, 3, 7, 20, 50, undefined]) {
    assert.deepEqual(await walk(viewers.asha, token, limit), all, `limit=${limit ?? 'default'}`);
  }
  const firstDefault = await get(viewers.asha, pagePath(token));
  assert.equal(firstDefault.body.messages.length, Math.min(20, all.length), 'default limit is 20');
  // The text is matched case-insensitively, the same rows either way.
  assert.deepEqual(await walk(viewers.asha, token.toUpperCase(), 4), all);
});

test('many rows with the same created_at, ids that sort awkwardly, and rows a microsecond apart: limit=1, 4 and 7 walks list each once', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const token = `ties${run}`;
  const rows: Seed[] = [];
  // 24 rows in the very same microsecond.
  for (let i = 0; i < 24; i += 1) rows.push({ space: rooms.pubJoined, sec: 2000, us: 123456, id: `${token}-same-${String(i).padStart(3, '0')}` });
  // Ids that differ only in case, punctuation, accents or quotes, also in that microsecond.
  for (const odd of ['Tie-a', 'tie-A', 'tie_a', 'tie.a', 'tieA', 'tie a', 'tië', "q'uote", 'dq"uote', 'back\\slash', 'pct%', 'zz', 'AA', '0']) {
    rows.push({ space: rooms.pubUnjoined, sec: 2000, us: 123456, id: `${token}-${odd}` });
  }
  // Rows one microsecond apart in the same millisecond (a millisecond cursor would skip or repeat them).
  for (let us = 0; us < 6; us += 1) rows.push({ space: rooms.pubJoined, sec: 2001, us: 500000 + us, id: `${token}-us-${us}` });
  // The same microsecond as one of those, a different id.
  rows.push({ space: rooms.pubJoined, sec: 2001, us: 500003, id: `${token}-us-3b` });
  // A deleted row in the middle of the tie.
  rows.push({ space: rooms.pubJoined, sec: 2000, us: 123456, id: `${token}-same-gone`, deleted: true });
  await seed(token, rows);
  const all = await expected(viewers.asha, token);
  assert.equal(all.length, rows.length - 1);
  for (const limit of [1, 4, 7]) assert.deepEqual(await walk(viewers.asha, token, limit), all, `limit=${limit}`);
});

test('deleted messages at page edges are never listed, and no empty page follows a cursor', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const token = `edge${run}`;
  // 0 is the newest; 0, 2, 3, 5 and 11 (the oldest) are deleted.
  const gone = new Set([0, 2, 3, 5, 11]);
  await seed(token, Array.from({ length: 12 }, (_, i) => ({ space: rooms.pubJoined, sec: 3000 + i, deleted: gone.has(i) })));
  const all = await expected(viewers.asha, token);
  assert.equal(all.length, 7);
  for (const limit of [1, 2, 3, 4, 5, 6, 7, 8]) assert.deepEqual(await walk(viewers.asha, token, limit), all, `limit=${limit}`);
  // Only deleted rows match: nothing, and no cursor.
  const ghost = `ghost${run}`;
  await seed(ghost, Array.from({ length: 3 }, (_, i) => ({ space: rooms.pubJoined, sec: 3100 + i, deleted: true })));
  assert.deepEqual((await get(viewers.asha, pagePath(ghost, { limit: 1 }))).body, { messages: [], next_cursor: null });
  const first = await get(viewers.asha, `/api/search?q=${ghost}`);
  assert.deepEqual(first.body.messages, []);
  assert.equal(first.body.messages_next_cursor, null);
});

test('rows changing between pages: the row a cursor points at is deleted, a newer row arrives, an older one arrives', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const token = `shift${run}`;
  const ids = await seed(token, Array.from({ length: 9 }, (_, i) => ({ space: rooms.pubJoined, sec: 4000 + i })));
  const page1 = await get(viewers.asha, pagePath(token, { limit: 3 }));
  const listed = page1.body.messages.map((m: { id: string }) => m.id);
  assert.deepEqual(listed, ids.slice(0, 3));
  // The cursor's own row and the next one are deleted; a row newer than all and one older than all appear.
  await softDelete(ids[2]!);
  await softDelete(ids[3]!);
  const [newer] = await seed(`${token}`, [{ space: rooms.pubJoined, sec: 3990, id: `${token}-newer`, text: 'late' }]);
  const [older] = await seed(`${token}`, [{ space: rooms.pubJoined, sec: 4100, id: `${token}-older`, text: 'late' }]);
  const rest = await walk(viewers.asha, token, 3, undefined, page1.body.next_cursor);
  assert.deepEqual(rest, [...ids.slice(4), older], 'continues after the deleted cursor row, skips deleted rows, picks up the older row');
  assert.ok(!rest.includes(newer!), 'a row newer than the cursor is not on a later page');
  for (const id of listed) assert.ok(!rest.includes(id), `${id} is not listed again`);
});

// ─── who reads what ──────────────────────────────────────────────────────────

test('read rules: member, guest, a room left, archived public rooms, dms, and two workspaces; every page, every limit', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const token = `rules${run}`;
  const canaries: Record<string, string> = {};
  const rows: Seed[] = [
    { space: rooms.pubJoined, sec: 5000, text: 'joined-public' },
    { space: rooms.pubUnjoined, sec: 5001, text: 'unjoined-public' },
    { space: rooms.priv, sec: 5002, text: 'private-room' },
    { space: rooms.privLeft, sec: 5003, author: people.asha, text: 'room-asha-left' },
    { space: rooms.archivedPub, sec: 5004, text: 'archived-public' },
    { space: rooms.dm, sec: 5005, text: 'direct-message' },
    { space: rooms.privGuest, sec: 5006, text: 'guest-private-room' },
    { space: rooms.pubJoined, sec: 5007, text: 'deleted-one', deleted: true },
    { space: rooms.pubB, sec: 5008, author: people.omar, text: 'south-public' },
    { space: rooms.privB, sec: 5009, author: people.chen, text: 'south-private' },
    // The same token in many more rows, so pages are many.
    ...Array.from({ length: 14 }, (_, i): Seed => ({ space: [rooms.priv, rooms.pubB, rooms.dm, rooms.pubJoined, rooms.archivedPub, rooms.privGuest, rooms.privB][i % 7]!, sec: 5010 + i, author: [rooms.pubB, rooms.privB].includes([rooms.priv, rooms.pubB, rooms.dm, rooms.pubJoined, rooms.archivedPub, rooms.privGuest, rooms.privB][i % 7]!) ? people.chen : people.ben })),
  ];
  const ids = await seed(token, rows);
  rows.forEach((row, i) => { if (row.text) canaries[row.text] = ids[i]!; });

  for (const viewer of Object.values(viewers)) {
    const want = await expected(viewer, token);
    for (const limit of [1, 2, 50]) assert.deepEqual(await walk(viewer, token, limit), want, `${viewer.label}, limit=${limit}`);
    const first = await get(viewer, `/api/search?q=${token}`);
    assert.equal(first.status, 200, first.text);
    assert.deepEqual(first.body.messages.map((m: { id: string }) => m.id), want.slice(0, 10), `${viewer.label}: first page`);
    // Nothing unreadable leaks through any field of either route.
    const seen = JSON.stringify(first.body) + JSON.stringify((await get(viewer, pagePath(token, { limit: 50 }))).body);
    for (const [text, id] of Object.entries(canaries)) {
      const row = seededRows.get(id)!;
      const readable = !row.deleted && row.org === viewer.org_id && viewer.reads.has(row.space);
      // The whole stored text, which ends in its own "#i": "private-room <token>" alone is also part of a readable
      // "guest-private-room <token>" (and "joined-public" of "unjoined-public").
      if (!readable) assert.ok(!seen.includes(row.content) && !seen.includes(id), `${viewer.label} never sees "${text}"`);
    }
  }
  // Spot checks of the rules, stated plainly.
  const asha = await walk(viewers.asha, token, 50);
  assert.ok(!asha.includes(canaries['room-asha-left']!), 'a private room Asha left: not even her own message');
  assert.ok(!asha.includes(canaries['archived-public']!), 'an archived public room she never joined');
  assert.ok(asha.includes(canaries['unjoined-public']!), 'a public room she never joined');
  const gita = await walk(viewers.gita, token, 50);
  assert.ok(!gita.includes(canaries['unjoined-public']!), 'a guest never reads a public room she is not in');
  assert.ok(gita.includes(canaries['guest-private-room']!), 'a guest reads the private room she is in');
  const ben = await walk(viewers.ben, token, 50);
  assert.ok(ben.includes(canaries['archived-public']!), 'a member of an archived room still reads it');
  const omarB = await walk(viewers.omarB, token, 50);
  assert.deepEqual(omarB.filter((id) => seededRows.get(id)!.org !== orgB), [], 'Omar in B sees nothing of A, though he is in A\'s dm');
});

test('filters never widen what is readable, and they carry across pages', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const token = `filt${run}`;
  await seed(token, Array.from({ length: 16 }, (_, i): Seed => ({
    space: [rooms.pubJoined, rooms.priv, rooms.pubUnjoined, rooms.pubB][i % 4]!,
    author: i % 4 === 3 ? people.omar : (i % 2 ? people.asha : people.ben),
    sec: 6000 + i * 60,
  })));
  // A room filter pointing at an unreadable room, or at another workspace's room, finds nothing.
  for (const room of [rooms.priv, rooms.pubB, rooms.privB]) {
    const res = await get(viewers.asha, pagePath(token, { extra: `space_id=${room}` }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { messages: [], next_cursor: null }, `space_id=${room}`);
    const first = await get(viewers.asha, `/api/search?q=${token}&space_id=${room}`);
    assert.deepEqual(first.body.messages, []);
  }
  // An author filter for someone of another workspace: nothing from there.
  const byOmar = await walk(viewers.asha, token, 1, `author_id=${people.omar}`);
  assert.deepEqual(byOmar.filter((id) => seededRows.get(id)!.org !== orgA), []);
  // Room and author filters across limit=1 pages.
  assert.deepEqual(await walk(viewers.asha, token, 1, `space_id=${rooms.pubJoined}`),
    await expected(viewers.asha, token, (id) => seededRows.get(id)!.space === rooms.pubJoined));
  assert.deepEqual(await walk(viewers.asha, token, 1, `author_id=${people.ben}`),
    await expected(viewers.asha, token, (id) => seededRows.get(id)!.author === people.ben));
  // A date window across limit=2 pages (rows are a minute apart; the window holds rows 4..11).
  const iso = (sec: number) => new Date(BASE - sec * 1000).toISOString();
  const from = iso(6000 + 11 * 60);
  const to = iso(6000 + 4 * 60);
  const inWindow = await expected(viewers.asha, token, (id) => {
    const i = Number(id.split('-').pop());
    return i >= 4 && i <= 11;
  });
  assert.deepEqual(await walk(viewers.asha, token, 2, `date_from=${encodeURIComponent(from)}&date_to=${encodeURIComponent(to)}`), inWindow);
  // Bad dates are the caller's error on the page route too.
  assertValidation400(await get(viewers.asha, pagePath(token, { extra: 'date_from=not-a-date' })), 'date_from=not-a-date');
  assertValidation400(await get(viewers.asha, pagePath(token, { extra: 'date_to=31%2F02%2Fnever' })), 'date_to=31/02/never');
});

// ─── cursors moved between people, workspaces and queries ────────────────────

test('a cursor made in one workspace and replayed in another never shows the first workspace\'s messages', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const token = `xorg${run}`;
  await seed(token, [
    ...Array.from({ length: 6 }, (_, i): Seed => ({ space: rooms.pubJoined, sec: 7000 + i * 2 })),
    ...Array.from({ length: 6 }, (_, i): Seed => ({ space: rooms.pubB, author: people.chen, sec: 7001 + i * 2 })),
  ]);
  const minted = await get(viewers.asha, pagePath(token, { limit: 2 }));
  assert.equal(typeof minted.body.next_cursor, 'string');
  for (const viewer of [viewers.omarB, viewers.chen]) {
    const res = await get(viewer, pagePath(token, { cursor: minted.body.next_cursor, limit: 50 }));
    if (res.status === 400) { assertValidation400(res, 'a foreign cursor'); continue; }
    assert.equal(res.status, 200, res.text);
    for (const message of res.body.messages as Page['messages']) {
      assert.equal(seededRows.get(message.id)?.org, orgB, `${viewer.label} sees only B (${message.id})`);
      assert.ok(viewer.reads.has(message.space_id));
    }
    // A cursor is a place in the list, not a permission: B's rows older than the place, newest first.
    // Asha's second row is 7002 s old; B's rows (#6..#11) are 7001, 7003, ... 7011 s old.
    const placeSec = 7002;
    const secOf = (id: string) => 7001 + (Number(id.split('-').pop()) - 6) * 2;
    assert.deepEqual(res.body.messages.map((m: { id: string }) => m.id),
      await expected(viewer, token, (id) => seededRows.get(id)!.org === orgB && secOf(id) > placeSec));
  }
  // A cursor from someone who reads more (Ben) gives Asha nothing beyond her own rules.
  const benCursor = await get(viewers.ben, pagePath(token, { limit: 1 }));
  const ashaRest = await walk(viewers.asha, token, 50, undefined, benCursor.body.next_cursor);
  for (const id of ashaRest) assert.ok(viewers.asha.reads.has(seededRows.get(id)!.space));
});

test('a cursor replayed with another q is a place in the list: only rows of the new q, strictly older (or a 400)', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const qa = `alpha${run}`;
  const qb = `bravo${run}`;
  // Interleaved in time: row k is k seconds older; even rows say alpha, odd rows bravo.
  for (let k = 0; k < 8; k += 1) {
    await seed(k % 2 ? qb : qa, [{ space: rooms.pubJoined, sec: 8000 + k, id: `${run}-mix-${k}` }]);
  }
  const page = await get(viewers.asha, pagePath(qa, { limit: 2 }));
  assert.deepEqual(page.body.messages.map((m: { id: string }) => m.id), [`${run}-mix-0`, `${run}-mix-2`]);
  const res = await get(viewers.asha, pagePath(qb, { cursor: page.body.next_cursor, limit: 50 }));
  if (res.status === 400) { assertValidation400(res, 'a cursor from another q'); return; }
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body.messages.map((m: { id: string }) => m.id), [`${run}-mix-3`, `${run}-mix-5`, `${run}-mix-7`]);
  assert.equal(res.body.next_cursor, null);
});

// ─── limits and cursors that aren't ──────────────────────────────────────────

test('limit: 1 and 50 are fine; anything else is a 400 VALIDATION_ERROR', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const token = `lim${run}`;
  await seed(token, Array.from({ length: 3 }, (_, i) => ({ space: rooms.pubJoined, sec: 9000 + i })));
  assert.equal((await get(viewers.asha, pagePath(token, { limit: 1 }))).body.messages.length, 1);
  assert.equal((await get(viewers.asha, pagePath(token, { limit: 50 }))).body.messages.length, 3);
  for (const bad of ['0', '51', '-1', '1.5', '1e1', 'abc', '', ' 5', '5 ', '999', '1000', '0x10', '\u0000', 'Infinity', 'NaN', '٣', '50000000000000000000']) {
    assertValidation400(await get(viewers.asha, pagePath(token, { limit: bad })), `limit=${JSON.stringify(bad)}`);
  }
});

test('hostile cursors are a 400 VALIDATION_ERROR, never a 500 and never a page', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const token = `hcur${run}`;
  await seed(token, [{ space: rooms.pubJoined, sec: 9100 }]);
  const hostile: Array<[string, string]> = [
    ['huge', 'A'.repeat(5000)],
    ['huge but well formed', b64([GOOD_AT, 'x'.repeat(4000)])],
    ['not base64', '!!!!'],
    ['percent signs', '%%%%'],
    ['a space', ' '],
    ['the word null', 'null'],
    ['raw JSON array', JSON.stringify([GOOD_AT, 'abc'])],
    ['minus one', '-1'],
    ['a number', b64raw('42')],
    ['JSON null', b64raw('null')],
    ['a JSON string', b64raw('"abc"')],
    ['an empty array', b64raw('[]')],
    ['an empty object', b64raw('{}')],
    ['an object with at and id', b64({ at: GOOD_AT, id: 'abc' })],
    ['not JSON', b64raw('not json at all')],
    ['one element', b64([GOOD_AT])],
    ['three elements', b64([GOOD_AT, 'a', 'b'])],
    ['id a number', b64([GOOD_AT, 7])],
    ['id null', b64([GOOD_AT, null])],
    ['id an array', b64([GOOD_AT, ['a']])],
    ['id empty', b64([GOOD_AT, ''])],
    ['id too long', b64([GOOD_AT, 'x'.repeat(201)])],
    ['at a number', b64([1234567890, 'a'])],
    ['at null', b64([null, 'a'])],
    ['at an array', b64([[GOOD_AT], 'a'])],
    ['30 February', b64(['2026-02-30T10:00:00.000000', 'a'])],
    ['29 February, not a leap year', b64(['2027-02-29T10:00:00.000000', 'a'])],
    ['month 13', b64(['2026-13-01T00:00:00.000000', 'a'])],
    ['month 00', b64(['2026-00-10T00:00:00.000000', 'a'])],
    ['day 32', b64(['2026-12-32T00:00:00.000000', 'a'])],
    ['hour 25', b64(['2026-12-11T25:00:00.000000', 'a'])],
    ['hour 24', b64(['2026-12-11T24:00:00.000000', 'a'])],
    ['minute 60', b64(['2026-12-11T23:60:00.000000', 'a'])],
    ['second 60', b64(['2026-12-11T23:59:60.000000', 'a'])],
    ['a space for T', b64(['2026-12-11 10:00:00.000000', 'a'])],
    ['milliseconds only', b64(['2026-12-11T10:00:00.000', 'a'])],
    ['a Z', b64(['2026-12-11T10:00:00.000000Z', 'a'])],
    ['seven digits', b64(['2026-12-11T10:00:00.0000000', 'a'])],
    ['an offset', b64(['2026-12-11T10:00:00.000000+05:30', 'a'])],
    ['a signed year', b64(['+02026-12-11T10:00:00.000000', 'a'])],
    ['full-width digits', b64(['２０２６-12-11T10:00:00.000000', 'a'])],
    ['now', b64(['now', 'a'])],
    ['infinity', b64(['infinity', 'a'])],
    ['-infinity', b64(['-infinity', 'a'])],
    ['epoch', b64(['epoch', 'a'])],
    ['SQL in the date', b64(["2026-12-11T10:00:00.000000'; DROP TABLE messages; --", 'a'])],
  ];
  for (const [what, cursor] of hostile) {
    assertValidation400(await get(viewers.asha, pagePath(token, { cursor })), `cursor: ${what}`);
  }
  // The table is still there and the row is still found.
  assert.deepEqual((await walk(viewers.asha, token, 1)).length, 1);
});

test('hostile cursor: the year 0000 (no such year in Postgres) is a 400, not a 500', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const token = `yr0${run}`;
  await seed(token, [{ space: rooms.pubJoined, sec: 9200 }]);
  assertValidation400(await get(viewers.asha, pagePath(token, { cursor: b64(['0000-01-01T00:00:00.000000', 'a']) })), 'cursor in the year 0000');
});

test('hostile cursor: an id with a NUL character (Postgres text can\'t hold one) is a 400, not a 500', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const token = `nul${run}`;
  await seed(token, [{ space: rooms.pubJoined, sec: 9300 }]);
  assertValidation400(await get(viewers.asha, pagePath(token, { cursor: b64([GOOD_AT, 'abc\u0000def']) })), 'cursor id with NUL');
});

test('a well-formed cursor with SQL-ish ids and odd but real dates is only ever a place in the list', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const token = `sqlish${run}`;
  // Rows an hour apart around 11:00 on the base day; the cursor's time sits between them.
  await seed(token, Array.from({ length: 6 }, (_, i) => ({ space: rooms.pubJoined, sec: i * 1800 + 900 })));
  const all = await expected(viewers.asha, token);
  const olderThan = (stamp: string) => all.filter((id) => {
    const i = Number(id.split('-').pop());
    return at(i * 1800 + 900) < stamp;
  });
  for (const id of ["x') OR 1=1 --", "'; DROP TABLE messages; --", '"; SELECT pg_sleep(5); --', '\\', '%', '_', ')', "' OR ''='"]) {
    const res = await get(viewers.asha, pagePath(token, { cursor: b64([GOOD_AT, id]), limit: 50 }));
    if (res.status === 400) { assertValidation400(res, `id ${id}`); continue; }
    assert.equal(res.status, 200, `id ${id}: ${res.text}`);
    assert.deepEqual(res.body.messages.map((m: { id: string }) => m.id), olderThan(GOOD_AT), `id ${JSON.stringify(id)}`);
  }
  // The year 1 is real: nothing is older. The year 9999: everything is older (the first page).
  const year1 = await get(viewers.asha, pagePath(token, { cursor: b64(['0001-01-01T00:00:00.000000', 'a']) }));
  assert.equal(year1.status, 200, year1.text);
  assert.deepEqual(year1.body, { messages: [], next_cursor: null });
  const year9999 = await get(viewers.asha, pagePath(token, { cursor: b64(['9999-12-31T23:59:59.999999', 'z']), limit: 50 }));
  assert.equal(year9999.status, 200, year9999.text);
  assert.deepEqual(year9999.body.messages.map((m: { id: string }) => m.id), all);
  // 29 February in a leap year is a real date.
  const leap = await get(viewers.asha, pagePath(token, { cursor: b64(['2028-02-29T10:00:00.000000', 'a']) }));
  assert.equal(leap.status, 200, leap.text);
  // Messages are all still there.
  const { rows } = await client!.query('SELECT count(*)::int AS n FROM messages WHERE org_id = $1', [orgA]);
  assert.ok(rows[0].n > 0);
});

// ─── q ───────────────────────────────────────────────────────────────────────

test('a blank or missing q: no messages and no cursor, on both routes', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const path of ['/api/search/messages', '/api/search/messages?q=', '/api/search/messages?q=&limit=5']) {
    const res = await get(viewers.asha, path);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body, { messages: [], next_cursor: null }, path);
  }
  for (const path of ['/api/search', '/api/search?q=']) {
    const res = await get(viewers.asha, path);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body.messages, []);
    // Every match (none) is listed, so if the key is there it is null.
    assert.equal(res.body.messages_next_cursor ?? null, null, path);
  }
});

test('q with %, _ and \\: whatever they match, the walk keeps to the read rules, lists each once and never 500s', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const token = `wild${run}`;
  await seed(token, [
    { space: rooms.pubJoined, sec: 9500, text: '50% off' },
    { space: rooms.pubJoined, sec: 9501, text: 'snake_case name' },
    { space: rooms.pubJoined, sec: 9502, text: 'back\\slash path' },
    { space: rooms.pubJoined, sec: 9503, text: 'plain 500 items' },
    { space: rooms.priv, sec: 9504, text: 'hidden 50% secret' },
    { space: rooms.pubB, sec: 9505, author: people.chen, text: 'south 50% offer' },
    { space: rooms.pubJoined, sec: 9506, text: 'gone 50% deleted', deleted: true },
  ]);
  for (const viewer of [viewers.asha, viewers.gita]) {
    for (const q of ['%', '_', '%%', '50%', '\\', '%\\%', '__']) {
      const ids = await walk(viewer, q, 50);
      for (const id of ids) {
        const row = seededRows.get(id);
        if (!row) {
          // A row another test file put in this workspace can't exist (the workspaces are this file's).
          assert.fail(`${viewer.label}, q=${q}: an unknown message ${id}`);
        }
        assert.equal(row.org, viewer.org_id, `${viewer.label}, q=${q}: own workspace only`);
        assert.ok(viewer.reads.has(row.space), `${viewer.label}, q=${q}: a readable room only (${id})`);
        assert.equal(row.deleted, false, `${viewer.label}, q=${q}: never a deleted message`);
      }
      const first = await get(viewer, `/api/search?q=${encodeURIComponent(q)}`);
      assert.equal(first.status, 200, `${viewer.label}, first page, q=${q}: ${first.text}`);
      assert.deepEqual(first.body.messages.map((m: { id: string }) => m.id), ids.slice(0, 10), `first page agrees with the walk, q=${q}`);
    }
  }
  for (const q of ["'", '"', "' OR 1=1 --", '[', '(?:', '\\\\', 'a\\', '%\\']) {
    const res = await get(viewers.asha, pagePath(q, { limit: 5 }));
    assert.equal(res.status, 200, `q=${JSON.stringify(q)}: ${res.text}`);
  }
  // SQL-looking text finds only text that has it.
  assert.deepEqual((await get(viewers.asha, pagePath("' OR 1=1 --"))).body, { messages: [], next_cursor: null });
});

test('q with a NUL character on the page route is not a 500', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const res = await get(viewers.asha, '/api/search/messages?q=a%00b');
  assert.notEqual(res.status, 500, res.text);
  if (res.status === 400) assert.equal(res.body.code, VALIDATION);
  else assert.deepEqual(res.body, { messages: [], next_cursor: null });
});

test('q with a NUL character on GET /api/search is a 400, as on the page route', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const res = await get(viewers.asha, '/api/search?q=a%00b');
  assert.equal(res.status, 400, res.text);
  assert.equal(res.body.code, VALIDATION);
});

test('%, _ and \\ in q match themselves, as the documents group does', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const token = `lit${run}`;
  const [pct, snake, slash] = await seed(token, [
    { space: rooms.pubJoined, sec: 9600, text: 'x50%y' },
    { space: rooms.pubJoined, sec: 9601, text: 'xsnake_casey' },
    { space: rooms.pubJoined, sec: 9602, text: 'xback\\slashy' },
    { space: rooms.pubJoined, sec: 9603, text: 'x500y' },
    { space: rooms.pubJoined, sec: 9604, text: 'xsnakeXcasey' },
    { space: rooms.pubJoined, sec: 9605, text: 'xbackslashy' },
  ]);
  const only = async (q: string) => (await walk(viewers.asha, q, 50)).filter((id) => id.startsWith(token));
  assert.deepEqual(await only('x50%y'), [pct]);
  assert.deepEqual(await only('e_c'), [snake]);
  assert.deepEqual(await only('k\\s'), [slash]);
});
