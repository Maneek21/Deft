/**
 * Release 164, speed item S1 (SPEED-001): the Inbox back-fill
 * (ensureAttentionBackfillForUser) keeps the same window, the 250 newest
 * unread notifications, but projects only the rows not yet projected, found
 * with one lookup, instead of running the single-row sync (3-4 queries) for
 * every row on every Inbox load.
 *
 * Run alone against a disposable database:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/attention-backfill-164-s1-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const orgId = randomUUID();
const users = { fresh: randomUUID(), legacy: randomUUID(), window: randomUUID(), retry: randomUUID() };
const projectId = randomUUID();
const taskId = randomUUID();
const assignedTaskId = randomUUID();
const windowTaskId = randomUUID();
const prefix = `S${orgId.replace(/-/g, '').slice(0, 5).toUpperCase().replace(/[^A-Z0-9]/g, 'X')}`;
const FILLERS = 20;
let client: pg.Client | undefined;
let seeded = false;
let attention: typeof import('../src/lib/attention.js');

const q = (sql: string, values: unknown[] = []) => client!.query(sql, values);

type Row = { id: string; type: string; title: string; body: string | null; link: string | null; metadata: unknown; created_at: Date };

/** The same notifications for `userId`, newest first: index i is created i seconds before `base`. */
async function seedNotifications(userId: string, base: number) {
  const rows: Array<Omit<Row, 'id' | 'created_at'>> = [
    // ABC-12 style task link, no task id in metadata: resolved through the legacy link lookup.
    { type: 'task_updated', title: 'Task moved', body: 'Moved to review', link: `/tasks?task=${prefix}-12`, metadata: {} },
    // Native mention delivery.
    { type: 'mention', title: 'Mentioned you', body: 'native mention', link: '/chat', metadata: { native_mention_delivery_id: `nmd-${userId}` } },
    // A message notification.
    { type: 'message', title: 'New message', body: 'hello', link: null, metadata: { message_id: `msg-${userId}`, space_id: 'space-x' } },
    // Already projected before the back-fill runs (see below).
    { type: 'task_assigned', title: 'Assigned to you', body: 'please', link: null, metadata: { task_id: assignedTaskId } },
    ...Array.from({ length: FILLERS }, (_, i) => ({ type: 'system', title: `System ${i}`, body: `filler ${i}`, link: null, metadata: {} })),
    // Two updates to the linked task must keep the single-row order and version.
    ...['First update', 'Second update'].map((title) => ({
      type: 'task_updated', title, body: null, link: null, metadata: { task_id: taskId },
    })),
  ];
  const ids: string[] = [];
  for (const [i, row] of rows.entries()) {
    const id = randomUUID();
    ids.push(id);
    await q(`INSERT INTO notifications(id,org_id,user_id,type,title,body,link,metadata,is_read,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,false,$9)`,
    [id, orgId, userId, row.type, row.title, row.body, row.link, JSON.stringify(row.metadata), new Date(base - i * 1000).toISOString()]);
  }
  return ids;
}

async function notificationRow(id: string) {
  const { db } = await import('../src/lib/db.js');
  const { notifications } = await import('@deft/db/schema');
  const { eq } = await import('drizzle-orm');
  const [row] = await db.select().from(notifications).where(eq(notifications.id, id));
  return row!;
}

/** The pre-164 back-fill loop, for the equivalence check. */
async function legacyBackfill(userId: string) {
  const { rows } = await q(`SELECT id FROM notifications WHERE org_id=$1 AND user_id=$2 AND is_read=false
    ORDER BY created_at DESC LIMIT 250`, [orgId, userId]);
  for (const { id } of rows) await attention.syncNotificationToAttention(await notificationRow(id), { deliver: false });
}

async function items(userId: string) {
  return (await q(`SELECT kind,lane,priority,state,dedupe_key,source_type,source_id,source_event_id,title,body,link,
      event_count,version,seen_at,resolved_at
    FROM attention_items WHERE org_id=$1 AND user_id=$2 ORDER BY title`, [orgId, userId])).rows;
}

/** Count every statement sent to Postgres (all pools share pg.Client) while `run` runs. */
async function countQueries(run: () => Promise<unknown>) {
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = proto.query;
  let count = 0;
  proto.query = function (this: unknown, ...args: unknown[]) {
    if (this !== client) count += 1;
    return original.apply(this, args);
  };
  try { await run(); } finally { proto.query = original; }
  return count;
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'S1 backfill', `s1-${orgId}`]);
  for (const [name, id] of Object.entries(users)) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, `S1 ${name}`]);
    await q("INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,'member')", [randomUUID(), orgId, id]);
  }
  await q("INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,'S1 project',$3)", [projectId, orgId, prefix]);
  await q(`INSERT INTO tasks(id,org_id,project_id,number,title,status,priority,created_by) VALUES
    ($1,$4,$5,12,'S1 linked task','todo','p2',$6),($2,$4,$5,13,'S1 assigned task','todo','p2',$6),($3,$4,$5,14,'S1 window task','todo','p2',$6)`,
  [taskId, assignedTaskId, windowTaskId, orgId, projectId, users.fresh]);
  attention = await import('../src/lib/attention.js');
  seeded = true;
});

after(async () => {
  if (seeded && client) {
    await q('DELETE FROM attention_events WHERE org_id=$1', [orgId]);
    await q('DELETE FROM attention_items WHERE org_id=$1', [orgId]);
    await q('DELETE FROM notifications WHERE org_id=$1', [orgId]);
    await q('DELETE FROM tasks WHERE org_id=$1', [orgId]);
    await q('DELETE FROM projects WHERE org_id=$1', [orgId]);
    await q('DELETE FROM org_members WHERE org_id=$1', [orgId]);
    await q('DELETE FROM orgs WHERE id=$1', [orgId]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(users)]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

test('S1: the back-fill projects exactly what the per-row loop did (projected, unprojected, task-link and native-mention rows)', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const base = Date.now();
  const freshIds = await seedNotifications(users.fresh, base);
  const legacyIds = await seedNotifications(users.legacy, base);
  // The task_assigned row is already projected for both users before the back-fill.
  await attention.syncNotificationToAttention(await notificationRow(freshIds[3]!), { deliver: false });
  await attention.syncNotificationToAttention(await notificationRow(legacyIds[3]!), { deliver: false });

  await attention.ensureAttentionBackfillForUser({ orgId, userId: users.fresh, role: 'member' });
  await legacyBackfill(users.legacy);

  const normalize = (rows: Record<string, unknown>[], userId: string, ids: string[]) => JSON.parse(ids.reduce(
    (text, id, index) => text.replaceAll(id, `N${index}`),
    JSON.stringify(rows.map((row) => ({ ...row, seen_at: row.seen_at === null, resolved_at: row.resolved_at === null }))).replaceAll(userId, 'USER'),
  ));
  const fresh = normalize(await items(users.fresh), users.fresh, freshIds);
  const legacy = normalize(await items(users.legacy), users.legacy, legacyIds);
  assert.equal(fresh.length, FILLERS + 4);
  assert.deepEqual(fresh, legacy);

  const linked = fresh.find((row: { title: string }) => row.title === 'Second update');
  assert.equal(linked.event_count, 3);
  assert.equal(linked.source_id, taskId, 'the ABC-12 link resolves to the task');
  assert.equal(linked.dedupe_key, `task-update:${taskId}`);
  const mention = fresh.find((row: { title: string }) => row.title === 'Mentioned you');
  assert.equal(mention.source_type, 'native_mention');
  assert.equal(mention.dedupe_key, 'native-mention:nmd-USER');
  const assigned = fresh.find((row: { title: string }) => row.title === 'Assigned to you');
  assert.equal(assigned.event_count, 1, 'an already projected row is not projected again');
  assert.equal(assigned.version, legacy.find((row: { title: string }) => row.title === 'Assigned to you').version);
});

test('a deadlock while recording a batch retries the rolled-back projection once', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const userId = users.retry;
  await q(`INSERT INTO notifications(id,org_id,user_id,type,title)
    SELECT gen_random_uuid()::text,$1,$2,'system','Notice ' || n FROM generate_series(1,2) n`, [orgId, userId]);
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = proto.query;
  let attempts = 0;
  proto.query = function (this: unknown, ...args: unknown[]) {
    const first = args[0] as string | { text: string };
    const text = typeof first === 'string' ? first : first.text;
    if (this !== client && /insert into "attention_events"/i.test(text) && ++attempts === 1) {
      throw Object.assign(new Error('deadlock'), { code: '40P01' });
    }
    return original.apply(this, args);
  };
  try {
    await attention.ensureAttentionBackfillForUser({ orgId, userId, role: 'member' });
  } finally {
    proto.query = original;
  }
  assert.equal(attempts, 2);
  assert.deepEqual((await items(userId)).map(row => row.event_count), [1, 1]);
});

test('S1: a repeat back-fill sends at most 6 queries and changes nothing, seen and resolved items included', async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The previous test projected everything for this user; finish two items.
  await q(`UPDATE attention_items SET state='open_seen', seen_at=now() WHERE org_id=$1 AND user_id=$2 AND title='New message'`, [orgId, users.fresh]);
  await q(`UPDATE attention_items SET state='resolved', resolved_at=now(), resolution='done' WHERE org_id=$1 AND user_id=$2 AND title='Second update'`, [orgId, users.fresh]);
  const before = await items(users.fresh);
  const queries = await countQueries(() => attention.ensureAttentionBackfillForUser({ orgId, userId: users.fresh, role: 'member' }));
  assert.ok(queries <= 6, `a repeat back-fill sent ${queries} queries`);
  assert.deepEqual(await items(users.fresh), before, 'nothing changed: no state, version or count moved');
  const states = Object.fromEntries((await items(users.fresh)).map((row) => [row.title, row.state]));
  assert.equal(states['New message'], 'open_seen');
  assert.equal(states['Second update'], 'resolved');
});

test('S1: a notification older than the 250 newest is not projected, so a finished item it shares a key with never reopens', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const base = Date.now();
  // A read notification made the item; the user finished it.
  const readId = randomUUID();
  await q(`INSERT INTO notifications(id,org_id,user_id,type,title,body,metadata,is_read,created_at)
    VALUES($1,$2,$3,'task_assigned','Old assignment','old text',$4,true,$5)`,
  [readId, orgId, users.window, JSON.stringify({ task_id: windowTaskId }), new Date(base - 400_000).toISOString()]);
  await attention.syncNotificationToAttention(await notificationRow(readId), { deliver: false });
  await q(`UPDATE attention_items SET state='resolved', resolved_at=now(), resolution='done' WHERE org_id=$1 AND user_id=$2`, [orgId, users.window]);
  // An unread notification for the same task, older than 250 newer unread ones.
  const oldestId = randomUUID();
  await q(`INSERT INTO notifications(id,org_id,user_id,type,title,body,metadata,is_read,created_at)
    VALUES($1,$2,$3,'task_assigned','Stale assignment','stale text',$4,false,$5)`,
  [oldestId, orgId, users.window, JSON.stringify({ task_id: windowTaskId }), new Date(base - 300_000).toISOString()]);
  await q(`INSERT INTO notifications(id,org_id,user_id,type,title,body,metadata,is_read,created_at)
    SELECT gen_random_uuid()::text, $1, $2, 'system', 'Newer ' || g, 'newer', '{}'::jsonb, false, $3::timestamp + (g || ' seconds')::interval
    FROM generate_series(1, 250) g`, [orgId, users.window, new Date(base - 200_000).toISOString()]);

  const queries = await countQueries(() => attention.ensureAttentionBackfillForUser({ orgId, userId: users.window, role: 'member' }));
  assert.ok(queries <= 25, `projecting a full window of distinct notices sent ${queries} queries`);

  const finished = (await q(`SELECT state,title,resolved_at FROM attention_items WHERE org_id=$1 AND user_id=$2 AND dedupe_key=$3`,
    [orgId, users.window, `task-assigned:${windowTaskId}`])).rows;
  assert.equal(finished.length, 1);
  assert.equal(finished[0].state, 'resolved', 'the finished item stays finished');
  assert.equal(finished[0].title, 'Old assignment', 'and keeps its text');
  assert.ok(finished[0].resolved_at);
  const projectedOldest = await q(`SELECT 1 FROM attention_events WHERE org_id=$1 AND user_id=$2 AND source_event_id=$3`,
    [orgId, users.window, `notification:${oldestId}`]);
  assert.equal(projectedOldest.rows.length, 0, 'the row outside the window was not projected');
  const newer = await q(`SELECT count(*)::int AS n FROM attention_items WHERE org_id=$1 AND user_id=$2 AND title LIKE 'Newer %'`, [orgId, users.window]);
  assert.equal(newer.rows[0].n, 250, 'the 250 newest were projected');
});
