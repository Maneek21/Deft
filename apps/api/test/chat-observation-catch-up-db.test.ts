/**
 * The catch-up for chat messages without an observation: the frequent pass reads recent messages only, through an
 * index, and a full pass finds what the earlier statement found.
 *
 * Run: pnpm --filter @deft/api test test/chat-observation-catch-up-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { enqueueMissingChatObservations, RECENT_OBSERVATION_HOURS } from '../src/lib/chat-observation.js';
import { MESSAGE_NOTICES } from '../src/lib/message-notice.js';
import { closeDb } from '../src/lib/db.js';
import { backfillWorkspaceObservations } from '../src/workers/handlers/chat-observation-backfill.js';

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().slice(0, 8);
const org = `observe-${run}`, otherOrg = `observe-other-${run}`, user = `observer-${run}`, room = `observe-room-${run}`;
let client: pg.Client;

const seen: Array<{ text: string; values: unknown[] }> = [];
const realQuery = pg.Client.prototype.query as (...args: any[]) => any;
pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
  const text = args[0]?.text ?? args[0];
  if (typeof text === 'string' && /FROM messages m\s/.test(text) && this !== client) seen.push({ text, values: args[0]?.values ?? args[1] ?? [] });
  return realQuery.apply(this, args);
} as typeof pg.Client.prototype.query;

/** What the statement before found, in its order. */
const missingBefore = async (limit: number) => (await client.query(`SELECT m.id FROM messages m
  LEFT JOIN message_observations mo ON mo.message_id = m.id AND mo.observation_version = 1
  WHERE m.org_id = $1 AND m.is_deleted = false AND mo.id IS NULL
    AND (m.metadata->>'notice' IS NULL OR m.metadata->>'notice' <> ALL($3::text[]))
    AND jsonb_typeof(m.metadata -> 'channel_hook') IS DISTINCT FROM 'object'
  ORDER BY m.created_at ASC LIMIT $2`, [org, limit, [...MESSAGE_NOTICES]])).rows.map((row) => row.id as string);

const observed = async () => (await client.query(`SELECT mo.message_id FROM message_observations mo JOIN messages m ON m.id = mo.message_id
  WHERE mo.org_id = $1 AND mo.status = 'queued' AND mo.observation_version = 1 ORDER BY m.created_at`, [org])).rows.map((row) => row.message_id as string);

async function message(name: string, hoursAgo: number, extra: { deleted?: boolean; metadata?: unknown; org?: string } = {}) {
  await client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,is_deleted,metadata,created_at)
    VALUES($1,$2,$3,$4,'hello',$5,$6::jsonb,now() - $7::float8 * interval '1 hour')`,
  [`${name}-${run}`, extra.org ?? org, extra.org ? `${room}-other` : room, user, extra.deleted ?? false, extra.metadata ? JSON.stringify(extra.metadata) : null, hoursAgo]);
  return `${name}-${run}`;
}

async function clear() {
  await client.query("DELETE FROM job_queue WHERE data->>'orgId' = ANY($1::text[])", [[org, otherOrg]]);
  await client.query('DELETE FROM message_observations WHERE org_id = ANY($1::text[])', [[org, otherOrg]]);
  await client.query('DELETE FROM messages WHERE org_id = ANY($1::text[])', [[org, otherOrg]]);
}

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url! });
  await client.connect();
  await client.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1),($2,$2,$2)', [org, otherOrg]);
  await client.query("INSERT INTO users(id,email,name) VALUES($1::text,$1::text||'@example.test',$1::text)", [user]);
  await client.query("INSERT INTO spaces(id,org_id,name,type) VALUES($1,$2,'a','public'),($1||'-other',$3,'b','public')", [room, org, otherOrg]);
});

beforeEach(async () => { if (!skip) await clear(); });

after(async () => {
  if (skip) return;
  try {
    await clear();
    await client.query('DELETE FROM spaces WHERE org_id = ANY($1::text[])', [[org, otherOrg]]);
    await client.query('DELETE FROM users WHERE id = $1', [user]);
    await client.query('DELETE FROM orgs WHERE id = ANY($1::text[])', [[org, otherOrg]]);
  } finally {
    await client.end();
    await closeDb();
  }
});

/** Messages of every kind the catch-up tells apart, recent and old. */
async function mixture() {
  for (const [age, hours] of [['old', RECENT_OBSERVATION_HOURS + 100], ['recent', 1]] as const) {
    await message(`${age}-missing`, hours);
    await message(`${age}-first`, hours + 5, { metadata: { kind: 'anything' } });
    await message(`${age}-deleted`, hours, { deleted: true });
    await message(`${age}-notice`, hours, { metadata: { notice: MESSAGE_NOTICES[0] } });
    await message(`${age}-other-notice`, hours + 1, { metadata: { notice: 'unknown' } });
    await message(`${age}-hook`, hours, { metadata: { channel_hook: { hook_id: 'h' } } });
    await message(`${age}-elsewhere`, hours, { org: otherOrg });
    const done = await message(`${age}-done`, hours);
    await client.query("INSERT INTO message_observations(id,org_id,message_id,status) VALUES(gen_random_uuid()::text,$1,$2,'captured')", [org, done]);
    const olderVersion = await message(`${age}-version`, hours + 2);
    await client.query("INSERT INTO message_observations(id,org_id,message_id,status,observation_version) VALUES(gen_random_uuid()::text,$1,$2,'captured',0)", [org, olderVersion]);
  }
}

test('the full pass queues what the earlier statement found, oldest first', { skip }, async () => {
  await mixture();
  const expected = await missingBefore(100);
  assert.equal(expected.length, 8);
  assert.deepEqual(await enqueueMissingChatObservations({ orgId: org, limit: 3 }), { queued: 3, more: true });
  assert.deepEqual(await observed(), expected.slice(0, 3));
  assert.deepEqual(await enqueueMissingChatObservations({ orgId: org, limit: 100 }), { queued: 5, more: false });
  assert.deepEqual(await observed(), expected);
  assert.deepEqual(await missingBefore(100), []);
});

test('the frequent pass queues the recent ones of those, oldest first', { skip }, async () => {
  await mixture();
  const recent = (await missingBefore(100)).filter((id) => id.startsWith('recent'));
  assert.equal(recent.length, 4);
  assert.deepEqual(await enqueueMissingChatObservations({ orgId: org, limit: 2, recentOnly: true }), { queued: 2, more: true });
  assert.deepEqual(await observed(), recent.slice(0, 2));
  assert.deepEqual(await enqueueMissingChatObservations({ orgId: org, limit: 100, recentOnly: true }), { queued: 2, more: false });
  assert.deepEqual(await observed(), recent);
  assert.ok((await missingBefore(100)).every((id) => id.startsWith('old')));
});

test('the frequent pass enters messages by time and looks observations up by message', { skip }, async () => {
  await client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,created_at)
    SELECT 'bulk-'||n||$1::text, $2, $3, $4, 'hello', now() - n * interval '1 hour' FROM generate_series(1,30000) n`, [run, org, room, user]);
  await client.query("INSERT INTO message_observations(id,org_id,message_id,status) SELECT gen_random_uuid()::text, org_id, id, 'captured' FROM messages WHERE org_id=$1", [org]);
  await client.query('ANALYZE messages');
  await client.query('ANALYZE message_observations');
  seen.length = 0;
  assert.deepEqual(await enqueueMissingChatObservations({ orgId: org, limit: 200, recentOnly: true }), { queued: 0, more: false });
  assert.equal(seen.length, 1);
  const plan = (await client.query(`EXPLAIN ${seen[0]!.text}`, seen[0]!.values)).rows.map((row) => row['QUERY PLAN']).join('\n');
  assert.match(plan, /message_created_idx/);
  assert.match(plan, /message_observation_message(?:_version_unique|_idx)/);
  assert.doesNotMatch(plan, /Seq Scan/);
});

test('the job makes a full pass at first, until nothing is left, and once a day; the runs between are recent only', { skip }, async (t) => {
  // More than one run queues.
  await client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,created_at)
    SELECT 'backlog-'||n||$1::text, $2, $3, $4, 'hello', now() - interval '30 days' + n * interval '1 minute' FROM generate_series(1,250) n`, [run, org, room, user]);
  const clock = { now: Date.now() };
  t.mock.method(Date, 'now', () => clock.now);
  const job = async () => {
    seen.length = 0;
    await backfillWorkspaceObservations(org);
    return seen.map(({ text }) => /make_interval/.test(text));
  };
  assert.deepEqual(await job(), [false]);
  assert.equal((await observed()).length, 200);
  assert.deepEqual(await job(), [false], 'a backlog is worked off by full passes');
  assert.equal((await observed()).length, 250);
  assert.deepEqual(await job(), [true]);
  // An old message left without an observation waits for the next full pass.
  await message('late', 24 * 20);
  clock.now += 23 * 60 * 60 * 1000;
  assert.deepEqual(await job(), [true]);
  assert.equal((await observed()).length, 250);
  clock.now += 60 * 60 * 1000;
  assert.deepEqual(await job(), [false]);
  assert.equal((await observed()).length, 251);
  assert.deepEqual(await job(), [true]);
});

test('a clock that steps back does not put off the full pass', { skip }, async (t) => {
  const clock = { now: Date.now() + 40 * 24 * 60 * 60 * 1000 };
  t.mock.method(Date, 'now', () => clock.now);
  const recentOnly = async () => {
    seen.length = 0;
    await backfillWorkspaceObservations(org);
    return seen.map(({ text }) => /make_interval/.test(text));
  };
  assert.deepEqual(await recentOnly(), [false]);
  assert.deepEqual(await recentOnly(), [true]);
  // The clock was ahead, and is set right: the pass is made now, and its time is the right one.
  clock.now -= 30 * 24 * 60 * 60 * 1000;
  await message('late', 24 * 20);
  assert.deepEqual(await recentOnly(), [false]);
  assert.equal((await observed()).length, 1);
  assert.deepEqual(await recentOnly(), [true]);
  clock.now += 24 * 60 * 60 * 1000;
  assert.deepEqual(await recentOnly(), [false]);
});
