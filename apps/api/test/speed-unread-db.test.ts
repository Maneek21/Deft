/**
 * The unread chats of GET /api/dashboard and the badges of GET /api/spaces/unread read each joined room through
 * message_counted_org_space_created_idx, after its read marker only. The answers are compared with the statements
 * the two routes ran before, on random rooms: ties in time, markers on the microsecond, no marker, replies, deleted
 * messages, notes and the reader's own messages.
 *
 * Run: pnpm --filter @deft/api test test/speed-unread-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().slice(0, 8);
const org = `unread-${run}`, otherOrg = `unread-other-${run}`;
const people = ['ann', 'bo', 'cy', 'di'].map((name) => `${name}-${run}`);
const ROOMS = 30;
const INDEX = 'message_counted_org_space_created_idx';
let client: pg.Client;

const seen: Array<{ text: string; values: unknown[] }> = [];
let recording = false;
const realQuery = pg.Client.prototype.query as (...args: any[]) => any;
// The app's own statements only: not this test's connection, nor the setting a new connection of the pool is given.
pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
  const text: string = args[0]?.text ?? args[0];
  if (recording && this !== client && !text.startsWith('SET jit')) seen.push({ text, values: args[0]?.values ?? (Array.isArray(args[1]) ? args[1] : []) });
  return realQuery.apply(this, args);
} as typeof pg.Client.prototype.query;

const { closeDb, db } = await import('../src/lib/db.js');
const { dashboardRoutes } = await import('../src/routes/dashboard.js');
const { spaceRoutes } = await import('../src/routes/spaces.js');

async function get(userId: string, path: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, { id: userId, org_id: org, role: 'member', email: `${userId}@example.test`, sid: randomUUID() } as never);
    await next();
  });
  app.route('/api/dashboard', dashboardRoutes);
  app.route('/api/spaces', spaceRoutes);
  seen.length = 0;
  recording = true;
  try {
    const response = await app.request(path);
    assert.equal(response.status, 200);
    return await response.json() as any;
  } finally {
    recording = false;
  }
}

/** Home's rows as its earlier statement gave them: every message of every joined room, grouped. */
const HOME_BEFORE = `with counted as (
    select m.space_id, (count(*) filter (where m.created_at > coalesce((select sm.last_read_at from space_members sm
        where sm.space_id = m.space_id and sm.user_id = $1), 'epoch'::timestamp) and m.user_id != $1))::int as unread_count,
      max(m.created_at) as last_at
    from messages m where m.space_id = any($2::text[]) and m.is_deleted = false and m.parent_id is null
      and m.metadata->>'kind' is distinct from 'system_note' group by m.space_id)
  select counted.space_id, counted.unread_count, latest.content, latest.name,
    to_char(date_trunc('milliseconds', latest.created_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as last_at
  from counted inner join lateral (select m.content, u.name, m.created_at from messages m join users u on u.id = m.user_id
    where m.space_id = counted.space_id and m.created_at = counted.last_at and m.is_deleted = false and m.parent_id is null
      and m.metadata->>'kind' is distinct from 'system_note'
    order by m.created_at desc, m.id desc limit 1) latest on true
  where counted.unread_count > 0`;

/** The badges as their earlier statement gave them. */
const BADGES_BEFORE = `select sm.space_id, count(*)::int as unread from space_members sm
  join spaces s on s.id = sm.space_id join messages m on m.space_id = s.id
  where sm.user_id = $1 and s.org_id = $2 and s.is_archived = false
    and m.created_at > coalesce(sm.last_read_at, 'epoch'::timestamp) and m.is_deleted = false
    and m.metadata->>'kind' is distinct from 'system_note' and m.user_id != $1 and m.parent_id is null
  group by sm.space_id`;

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url! });
  await client.connect();
  await client.query("SELECT setseed(0.31)");
  await client.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1),($2,$2,$2)', [org, otherOrg]);
  for (const id of people) {
    await client.query("INSERT INTO users(id,email,name,kind) VALUES($1::text,$1::text||'@example.test',$1::text,'human')", [id]);
    await client.query("INSERT INTO org_members(id,org_id,user_id,role) VALUES(gen_random_uuid()::text,$1,$2,'member')", [org, id]);
  }
  // The last two rooms: one archived, one of another workspace.
  await client.query(`INSERT INTO spaces(id,org_id,name,type,is_archived)
    SELECT $1::text||'-'||n, CASE WHEN n = $2::int THEN $3::text ELSE $1::text END, 'room '||n,
      'private', n = $2::int - 1 FROM generate_series(1,$2::int) n`, [org, ROOMS, otherOrg]);
  // 40 moments a room, so that many messages share one; a microsecond apart in every third room.
  await client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,is_deleted,metadata,created_at)
    SELECT gen_random_uuid()::text, s.org_id, s.id, ($1::text[])[1+floor(random()*4)::int], 'message '||n,
      CASE WHEN random()<0.1 THEN 'a-root' END, random()<0.1,
      CASE WHEN random()<0.1 THEN '{"kind":"system_note"}'::jsonb WHEN random()<0.1 THEN '{"kind":"other"}'::jsonb END,
      timestamp '2026-03-01 10:00:00.123456' + floor(random()*40) * CASE WHEN length(s.name)%3=0 THEN interval '1 microsecond' ELSE interval '1 minute' END
    FROM spaces s CROSS JOIN generate_series(1,200) n WHERE s.org_id = ANY($2::text[]) AND s.name <> 'room 1'`, [people, [org, otherOrg]]);
  // Markers: none, exactly a message's time, or a microsecond to either side of one; two people read all of most rooms.
  for (const [at, id] of people.entries()) {
    await client.query(`INSERT INTO space_members(id,space_id,user_id,last_read_at)
      SELECT gen_random_uuid()::text, s.id, $1, CASE WHEN random()<0.15 THEN NULL WHEN random()<$3 THEN timestamp '2027-01-01'
        ELSE (SELECT m.created_at FROM messages m WHERE m.space_id = s.id ORDER BY md5(m.id||$1) LIMIT 1)
          + (floor(random()*3)-1) * interval '1 microsecond' END
      FROM spaces s WHERE s.org_id = ANY($2::text[]) AND random() < 0.85`, [id, [org, otherOrg], at < 2 ? 0.8 : 0.1]);
  }
  await client.query('ANALYZE messages');
  await client.query('ANALYZE space_members');
});

after(async () => {
  if (skip) return;
  try {
    const orgs = [[org, otherOrg]];
    await client.query('DELETE FROM messages WHERE org_id = ANY($1::text[])', orgs);
    await client.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ANY($1::text[]))', orgs);
    await client.query('DELETE FROM spaces WHERE org_id = ANY($1::text[])', orgs);
    await client.query('DELETE FROM org_members WHERE org_id = ANY($1::text[])', orgs);
    await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [people]);
    await client.query('DELETE FROM orgs WHERE id = ANY($1::text[])', orgs);
  } finally {
    await client.end();
    await closeDb();
  }
});

/** The conditions the plan gives the index, one per use of it. */
async function indexConditions(statement: { text: string; values: unknown[] }): Promise<string[]> {
  const { rows } = await client.query(`EXPLAIN (FORMAT JSON) ${statement.text}`, statement.values);
  const found: string[] = [];
  const walk = (node: any) => {
    if (node['Index Name'] === INDEX) found.push(node['Index Cond']);
    for (const child of node.Plans ?? []) walk(child);
  };
  walk(rows[0]['QUERY PLAN'][0].Plan);
  return found;
}

test('Home lists the same unread chats, counts and last messages as before', { skip }, async () => {
  let listed = 0;
  for (const id of people) {
    const joined = (await client.query(`SELECT sm.space_id FROM space_members sm JOIN spaces s ON s.id = sm.space_id
      WHERE sm.user_id = $1 AND s.org_id = $2 AND s.is_archived = false`, [id, org])).rows.map((row) => row.space_id);
    const expected = (await client.query(HOME_BEFORE, [id, joined])).rows;
    await get(id, '/api/dashboard?tz=UTC');
    const statement = seen.filter(({ text }) => /inner join lateral/.test(text));
    assert.equal(statement.length, 1);
    assert.doesNotMatch(statement[0]!.text, /group by/, 'no room is counted from its first message');
    // The card shows eight; the statement gives them all.
    const { rows } = await client.query({ text: statement[0]!.text, values: statement[0]!.values, rowMode: 'array' });
    const plain = (time: Date) => time.toISOString();
    const utc = (time: Date) => plain(new Date(time.getTime() - time.getTimezoneOffset() * 60_000));
    const order = (a: unknown[], b: unknown[]) => String(a[0]).localeCompare(String(b[0]));
    assert.deepEqual(rows.map((row: any[]) => [...row.slice(0, 4), utc(row[4])]).sort(order),
      expected.map((row) => [row.space_id, row.unread_count, row.content, row.name, row.last_at]).sort(order));
    listed += rows.length;
  }
  assert.ok(listed > ROOMS, `${listed} unread chats compared`);
});

test('the badges are the same as before', { skip }, async () => {
  const order = (a: any, b: any) => a.space_id.localeCompare(b.space_id);
  let rooms = 0;
  for (const id of people) {
    const expected = (await client.query(BADGES_BEFORE, [id, org])).rows.sort(order);
    assert.deepEqual((await get(id, '/api/spaces/unread')).sort(order), expected);
    assert.equal(seen.length, 1);
    rooms += expected.length;
  }
  assert.ok(rooms > ROOMS, `${rooms} badges compared`);
});

test('a new connection of the pool and this test\'s own statements are not counted', { skip }, async () => {
  // Every connection the pool has is in use, so the read below opens one.
  const pool = db.$client;
  const idle = await Promise.all(Array.from({ length: pool.idleCount }, () => pool.connect()));
  try {
    const open = pool.totalCount;
    const reading = get(people[0]!, '/api/spaces/unread');
    await client.query('SELECT 1');
    await reading;
    assert.equal(pool.totalCount, open + 1);
    assert.equal(seen.length, 1, seen.map(({ text }) => text).join('\n'));
    assert.match(seen[0]!.text, /inner join lateral/);
  } finally {
    for (const connection of idle) connection.release();
  }
});

test('both reads enter the index at the read marker', { skip }, async () => {
  // Rooms with a history: in rooms of a few messages, reading all of them costs the planner no more.
  await client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,created_at)
    SELECT gen_random_uuid()::text, s.org_id, s.id, $1, 'earlier', timestamp '2026-01-01' + n * interval '1 minute'
    FROM spaces s CROSS JOIN generate_series(1,1500) n WHERE s.org_id = $2`, [people[3], org]);
  // Rows of other tests, long gone, leave the index many times its size, and the planner then thinks it dear.
  await client.query(`REINDEX INDEX ${INDEX}`);
  await client.query('ANALYZE messages');
  await get(people[0]!, '/api/dashboard?tz=UTC');
  const home = await indexConditions(seen.find(({ text }) => /inner join lateral/.test(text))!);
  assert.equal(home.length, 2, 'the count and the last message');
  assert.equal(home.filter((condition) => /created_at > COALESCE\(space_members\.last_read_at/.test(condition)).length, 1);
  await get(people[0]!, '/api/spaces/unread');
  const badges = await indexConditions(seen[0]!);
  assert.equal(badges.length, 1);
  assert.match(badges[0]!, /org_id = .*space_id = .*created_at > COALESCE\(space_members\.last_read_at/);
});
