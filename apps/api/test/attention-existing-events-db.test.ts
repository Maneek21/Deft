/**
 * New notices become Inbox items once each (syncNotificationsToAttention,
 * lib/attention.ts). An event is one person's in one workspace: the same event
 * id held by somebody else, or by the same person in another workspace, says
 * nothing about it.
 *
 * Run alone against a disposable database:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/attention-existing-events-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { syncNotificationsToAttention } from '../src/lib/attention.js';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const run = randomUUID().slice(0, 8);
const orgs = [`aee-org-a-${run}`, `aee-org-b-${run}`] as const;
const [orgA, orgB] = orgs;
const ann = `aee-ann-${run}`, bob = `aee-bob-${run}`;
let client: pg.Client;

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  for (const id of orgs) await client.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [id]);
  for (const id of [ann, bob]) {
    await client.query('INSERT INTO users(id,email,name) VALUES($1,$2,$1)', [id, `${id}@test.local`]);
    for (const org of orgs) {
      await client.query("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), org, id]);
    }
  }
});

after(async () => {
  if (client) {
    await client.query('DELETE FROM attention_events WHERE org_id = ANY($1::text[])', [orgs]);
    await client.query('DELETE FROM attention_items WHERE org_id = ANY($1::text[])', [orgs]);
    await client.query('DELETE FROM org_members WHERE org_id = ANY($1::text[])', [orgs]);
    await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [[ann, bob]]);
    await client.query('DELETE FROM orgs WHERE id = ANY($1::text[])', [orgs]);
    await client.end();
  }
  await closeDb();
});

type Notice = Parameters<typeof syncNotificationsToAttention>[0][number];
const notice = (org_id: string, user_id: string, id: string) => ({
  id, org_id, user_id, type: 'system', title: 'A notice', body: null, link: null, is_read: false, metadata: {}, created_at: new Date(),
}) as Notice;
const sync = (...notices: Notice[]) => syncNotificationsToAttention(notices, { deliver: false });
const itemsOf = async (id: string) => (await client.query(
  `SELECT i.org_id, i.user_id, i.event_count, (SELECT count(*)::int FROM attention_events e
     WHERE e.attention_item_id = i.id AND e.event_type = 'source_event') AS events
   FROM attention_items i WHERE i.org_id = ANY($1::text[]) AND i.dedupe_key = $2 ORDER BY i.org_id, i.user_id`, [orgs, `notification:${id}`],
)).rows.map((row) => [row.org_id, row.user_id, row.event_count, row.events]);

test('an event id one person holds does not hide the same id for another person or workspace', { skip: unavailable }, async () => {
  const id = `shared-${run}`;
  assert.equal((await sync(notice(orgA, ann, id))).length, 1);
  assert.deepEqual(await itemsOf(id), [[orgA, ann, 1, 1]]);
  const made = await sync(notice(orgA, ann, id), notice(orgA, bob, id), notice(orgB, ann, id));
  assert.deepEqual(made.map((item) => [item.org_id, item.user_id]).sort(), [[orgA, bob], [orgB, ann]]);
  assert.deepEqual(await itemsOf(id), [[orgA, ann, 1, 1], [orgA, bob, 1, 1], [orgB, ann, 1, 1]]);
});

test('notices that are items already, also given twice, change nothing', { skip: unavailable }, async () => {
  const [first, second] = [`first-${run}`, `second-${run}`];
  await sync(notice(orgA, ann, first), notice(orgA, bob, first));
  assert.deepEqual(await sync(notice(orgA, ann, first), notice(orgA, bob, first), notice(orgA, ann, first)), []);
  assert.equal((await sync(notice(orgA, ann, first), notice(orgA, bob, second))).length, 1);
  assert.deepEqual(await itemsOf(first), [[orgA, ann, 1, 1], [orgA, bob, 1, 1]]);
  assert.deepEqual(await itemsOf(second), [[orgA, bob, 1, 1]]);
});

test('an event of another kind with the same id is not the notice', { skip: unavailable }, async () => {
  const [seen, id] = [`seen-${run}`, `kind-${run}`];
  await sync(notice(orgA, ann, seen));
  await client.query(`INSERT INTO attention_events(id,org_id,user_id,attention_item_id,source_event_id,event_type)
    SELECT $1, org_id, user_id, id, $2, 'feedback' FROM attention_items WHERE org_id = $3 AND user_id = $4 AND dedupe_key = $5`,
  [randomUUID(), id, orgA, ann, `notification:${seen}`]);
  assert.equal((await sync(notice(orgA, ann, id))).length, 1);
});
